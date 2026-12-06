import { validate as isAddress } from "ox/Address";
import { size as hexSize, validate as isHex } from "ox/Hex";
import type {
	GhostcallAbiCall,
	GhostcallAbiCallInput,
	GhostcallAbiResult,
} from "./abi.ts";
import { prepareDecodedCalls } from "./abi.ts";
import { ghostcallInitcode } from "./generated/initcode.ts";

/** A 0x-prefixed string, validated at SDK wire boundaries. */
type Hex = `0x${string}`;

/** Raw calldata for one target. Encoding ignores the SDK-only failure policy. */
type GhostcallCall = {
	to: Hex;
	/** At most 65,535 bytes (the wire format stores a uint16 length). */
	data: Hex;
	/** Return failed entries from aggregateCalls instead of throwing. Default: false. */
	allowFailure?: boolean;
};

/** Raw calldata with a decoder that only receives successful return data. */
type GhostcallDecodedCall<TResult = unknown> = {
	to: Hex;
	/** At most 65,535 bytes (the wire format stores a uint16 length). */
	data: Hex;
	decodeResult: (returnData: Hex, index: number) => TResult;
	abi?: never;
	functionName?: never;
	args?: never;
	allowFailure?: never;
};

/** One subcall result. Failed calls carry their revert data in returnData. */
type GhostcallResult = { success: boolean; returnData: Hex };

/**
 * The result of a decoded call when `allowFailure` is enabled. A failure
 * carries the GhostcallSubcallError the call would otherwise throw.
 */
type GhostcallDecodedResult<TResult = unknown> =
	| { success: true; result: TResult }
	| { success: false; error: GhostcallSubcallError };

type GhostcallDecodedInput = GhostcallAbiCallInput | GhostcallDecodedCall;

// Distribute over mixed call unions while retaining each tuple position.
type ValidatedDecodedCall<TCall extends GhostcallDecodedInput> =
	TCall extends GhostcallAbiCall ? GhostcallAbiCall<TCall["abi"]> : TCall;

type ValidatedDecodedCalls<TCalls extends readonly GhostcallDecodedInput[]> = {
	[Index in keyof TCalls]: ValidatedDecodedCall<TCalls[Index]>;
};

type DecodedResult<TCall extends GhostcallDecodedInput> =
	TCall extends GhostcallAbiCall
		? GhostcallAbiResult<TCall>
		: TCall extends GhostcallDecodedCall
			? ReturnType<TCall["decodeResult"]>
			: never;

type DecodedResults<
	TCalls extends readonly GhostcallDecodedInput[],
	TAllowFailure extends boolean = false,
> = {
	-readonly [Index in keyof TCalls]: TAllowFailure extends true
		? GhostcallDecodedResult<DecodedResult<TCalls[Index]>>
		: DecodedResult<TCalls[Index]>;
};

type GhostcallEncodeOptions = {
	/** Full CREATE request ceiling, including bundled initcode. Default: 49,152 bytes. */
	maxInitcodeBytes?: number;
};

type GhostcallAggregateOptions = GhostcallEncodeOptions & {
	/** Controls the outer eth_call, shared by the entire batch. */
	ethCall?: {
		from?: Hex;
		gas?: bigint;
		/** A block number or named tag. Default: "latest". */
		blockTag?:
			| bigint
			| "latest"
			| "earliest"
			| "pending"
			| "safe"
			| "finalized";
	};
};

type GhostcallAggregateDecodedOptions = GhostcallAggregateOptions & {
	/** Return a GhostcallDecodedResult per call instead of throwing. Default: false. */
	allowFailure?: boolean;
};

/** A provider with an EIP-1193-style request method, such as a viem client or ox transport. */
type GhostcallProvider = {
	// biome-ignore lint/style/useConsistentMethodSignatures: Method variance accepts providers with narrower RPC schemas, including viem and ox.
	request(args: { method: string; params?: unknown }): Promise<unknown>;
};

/** Why a subcall failed or could not be decoded. A decoder may throw any value, even undefined. */
type GhostcallSubcallErrorDetails = {
	index: number;
	call: GhostcallCall;
	returnData: Hex;
} & ({ kind: "call" } | { kind: "decode"; cause: unknown });

/**
 * A call that failed or could not be decoded, thrown by default or returned
 * when aggregateDecodedCalls sets allowFailure: true. `kind` says why:
 * - `"call"`: the call failed (revert, out of gas, invalid opcode). `returnData` is its revert data.
 * - `"decode"`: the call succeeded, but its decoder threw on `returnData`. `cause` is the thrown value.
 */
class GhostcallSubcallError extends Error {
	/** `"call"` if the call failed; `"decode"` if it succeeded and its decoder threw. */
	readonly kind: "call" | "decode";
	/** Zero-based position of the call in the batch. */
	readonly index: number;
	/** The entry that ran. For ABI calls: the target and encoded calldata. */
	readonly call: GhostcallCall;
	/** Revert data for `"call"`; the return data the decoder rejected for `"decode"`. */
	readonly returnData: Hex;

	// `cause` is not redeclared as a field: under ESNext class-field semantics a
	// field declaration would overwrite the value that super() stores.
	constructor(details: GhostcallSubcallErrorDetails) {
		const subcall = `ghostcall subcall ${details.index} to ${details.call.to}`;
		super(
			details.kind === "decode"
				? `${subcall} succeeded, but its result could not be decoded`
				: `${subcall} failed`,
			details.kind === "decode" ? { cause: details.cause } : undefined
		);
		this.name = "GhostcallSubcallError";
		this.kind = details.kind;
		this.index = details.index;
		this.call = details.call;
		this.returnData = details.returnData;
	}
}

// Request entries: [uint16 calldata length][20-byte target][calldata].
const callHeaderSize = 22;
const calldataLengthHexChars = 4;
const maxCalldataSize = 0xff_ff;
// Result entries: [uint15 returndata length | success bit][returndata].
const resultHeaderHexChars = 4;
const successFlag = 1;
const returnDataLengthShift = 1;
// EIP-3860 initcode limit.
const defaultMaxInitcodeBytes = 0xc0_00;
const bundledInitcodeSize = hexSize(ghostcallInitcode);

/**
 * Build CREATE-style eth_call data: initcode followed by [length (2)][target (20)][data].
 * Send without a `to` address. Invalid inputs throw TypeError; size limits throw RangeError.
 * The program needs at least one call, so an empty list also throws RangeError.
 */
function encodeCalls(
	calls: readonly GhostcallCall[],
	{ maxInitcodeBytes = defaultMaxInitcodeBytes }: GhostcallEncodeOptions = {}
): Hex {
	if (calls.length === 0) {
		throw new RangeError("calls must contain at least one call");
	}
	let encodedData: Hex = ghostcallInitcode;
	let totalEncodedSize = bundledInitcodeSize;
	const sizeError = `encoded ghostcall initcode exceeds the ${maxInitcodeBytes}-byte CREATE initcode limit`;
	if (totalEncodedSize > maxInitcodeBytes) {
		throw new RangeError(sizeError);
	}

	// A plain loop keeps the string concatenation fast; see benchmark:sdk.
	let index = 0;
	for (const call of calls) {
		const to = assertAddress(call.to, `calls[${index}].to`);
		const calldata = assertHex(call.data, `calls[${index}].data`);
		const calldataSize = hexSize(calldata);
		if (calldataSize > maxCalldataSize) {
			throw new RangeError(
				`calls[${index}].data exceeds the ${maxCalldataSize}-byte calldata limit`
			);
		}
		totalEncodedSize += callHeaderSize + calldataSize;
		if (totalEncodedSize > maxInitcodeBytes) {
			throw new RangeError(sizeError);
		}
		const header = calldataSize
			.toString(16)
			.padStart(calldataLengthHexChars, "0");
		encodedData = `${encodedData}${header}${to.slice(2)}${calldata.slice(2)}`;
		index += 1;
	}
	return encodedData;
}

/**
 * Execute a raw batch in order. Failed calls throw GhostcallSubcallError (kind "call")
 * unless their entry sets allowFailure. Provider errors pass through unchanged.
 */
async function aggregateCalls(
	provider: GhostcallProvider,
	calls: readonly GhostcallCall[],
	options?: GhostcallAggregateOptions
): Promise<GhostcallResult[]> {
	const results = await executeCalls(provider, calls, options);
	let index = 0;
	for (const { success, returnData } of results) {
		const call = calls[index] as GhostcallCall;
		if (!(success || call.allowFailure)) {
			throw new GhostcallSubcallError({
				kind: "call",
				index,
				call,
				returnData,
			});
		}
		index += 1;
	}
	return results;
}

/**
 * Execute ABI-described calls or raw calls with custom decoders. Each tuple position
 * retains its result type. A call that fails or cannot be decoded produces a
 * GhostcallSubcallError, whose `kind` says which; a decoder's error becomes its `cause`.
 * Set `options.allowFailure` to `true` to return a GhostcallDecodedResult per call
 * instead of throwing on the first error. ABI resolution, encoding, and provider errors
 * pass through unchanged. ABI-decoded addresses are checksummed, including addresses
 * nested in tuples or arrays.
 */
function aggregateDecodedCalls<
	const TCalls extends readonly GhostcallDecodedInput[],
>(
	provider: GhostcallProvider,
	calls: TCalls & NoInfer<ValidatedDecodedCalls<TCalls>>,
	options?: GhostcallAggregateOptions & { allowFailure?: false }
): Promise<DecodedResults<TCalls, false>>;
function aggregateDecodedCalls<
	const TCalls extends readonly GhostcallDecodedInput[],
>(
	provider: GhostcallProvider,
	calls: TCalls & NoInfer<ValidatedDecodedCalls<TCalls>>,
	options: GhostcallAggregateOptions & { allowFailure: true }
): Promise<DecodedResults<TCalls, true>>;
function aggregateDecodedCalls<
	const TCalls extends readonly GhostcallDecodedInput[],
>(
	provider: GhostcallProvider,
	calls: TCalls & NoInfer<ValidatedDecodedCalls<TCalls>>,
	options?: GhostcallAggregateDecodedOptions
): Promise<DecodedResults<TCalls, boolean>>;
async function aggregateDecodedCalls<
	const TCalls extends readonly GhostcallDecodedInput[],
>(
	provider: GhostcallProvider,
	calls: TCalls & NoInfer<ValidatedDecodedCalls<TCalls>>,
	options?: GhostcallAggregateDecodedOptions
): Promise<DecodedResults<TCalls, boolean>> {
	const preparedCalls = prepareDecodedCalls(calls);
	const results = await executeCalls(provider, preparedCalls, options);
	const allowFailure = options?.allowFailure ?? false;
	return results.map(({ success, returnData }, index) => {
		const call = preparedCalls[index] as GhostcallDecodedCall;
		let error: GhostcallSubcallError;
		if (success) {
			try {
				const result = call.decodeResult(returnData, index);
				return allowFailure ? { success: true, result } : result;
			} catch (cause) {
				// Decoder errors such as ox's ZeroDataError do not say which call failed.
				error = new GhostcallSubcallError({
					kind: "decode",
					index,
					call,
					returnData,
					cause,
				});
			}
		} else {
			error = new GhostcallSubcallError({
				kind: "call",
				index,
				call,
				returnData,
			});
		}
		if (allowFailure) {
			return { success: false, error };
		}
		throw error;
	}) as DecodedResults<TCalls, boolean>;
}

/** Decode ordered [uint15 length | success bit][returndata] entries. Reject malformed data. */
function decodeResults(data: Hex): GhostcallResult[] {
	return decodeValidatedResults(assertHex(data, "data"));
}

/** Send one eth_call and return one result per call, without applying a failure policy. */
async function executeCalls(
	provider: GhostcallProvider,
	calls: readonly GhostcallCall[],
	options: GhostcallAggregateOptions = {}
): Promise<GhostcallResult[]> {
	// The program needs at least one entry, so an empty batch skips the RPC.
	if (calls.length === 0) {
		return [];
	}
	const { from, gas, blockTag = "latest" } = options.ethCall ?? {};
	const ethCall = {
		data: encodeCalls(calls, options),
		...(from !== undefined && {
			from: assertAddress(from, "options.ethCall.from"),
		}),
		...(gas !== undefined && { gas: toQuantity(gas) }),
	};
	const response = await provider.request({
		method: "eth_call",
		params: [
			ethCall,
			typeof blockTag === "bigint" ? toQuantity(blockTag) : blockTag,
		],
	});
	const results = decodeValidatedResults(
		assertHex(response, "eth_call result")
	);
	if (results.length !== calls.length) {
		throw new Error(
			`ghostcall returned ${results.length} result entries for ${calls.length} calls`
		);
	}
	return results;
}

/** Parse only after the public API or RPC boundary has validated the entire hex string. */
function decodeValidatedResults(data: Hex): GhostcallResult[] {
	const results: GhostcallResult[] = [];
	let cursor = 2;
	while (cursor < data.length) {
		const start = cursor + resultHeaderHexChars;
		const header = Number.parseInt(data.slice(cursor, start), 16);
		cursor = start + (header >> returnDataLengthShift) * 2;
		// A partial header also ends past the data, so one check covers both cases.
		if (cursor > data.length) {
			throw new TypeError("Truncated ghostcall response");
		}
		const success = (header & successFlag) !== 0;
		results.push({ success, returnData: `0x${data.slice(start, cursor)}` });
	}
	return results;
}

// Types cannot express a 20-byte length; call targets reach the Yul program unchecked.
function assertAddress(value: string, label: string): Hex {
	if (!isAddress(value, { strict: false })) {
		throw new TypeError(`${label} must be a 20-byte hex string`);
	}
	return value;
}

function assertHex(value: unknown, label: string): Hex {
	// ox checks prefix/digits; the wire format additionally requires whole bytes.
	if (!isHex(value, { strict: true }) || value.length % 2 !== 0) {
		throw new TypeError(
			`${label} must be an even-length 0x-prefixed hex string`
		);
	}
	return value;
}

function toQuantity(value: bigint): Hex {
	return `0x${value.toString(16)}`;
}

export type { GhostcallAbiCall } from "./abi.ts";
export { ghostcallInitcode } from "./generated/initcode.ts";
export type {
	GhostcallAggregateDecodedOptions,
	GhostcallAggregateOptions,
	GhostcallCall,
	GhostcallDecodedCall,
	GhostcallDecodedResult,
	GhostcallEncodeOptions,
	GhostcallProvider,
	GhostcallResult,
	GhostcallSubcallErrorDetails,
	Hex,
};
export {
	aggregateCalls,
	aggregateDecodedCalls,
	decodeResults,
	encodeCalls,
	GhostcallSubcallError,
};
