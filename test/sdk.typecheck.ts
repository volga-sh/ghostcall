import { Abi } from "ox";
import type {
	GhostcallAbiCall,
	GhostcallAggregateDecodedOptions,
	GhostcallAggregateOptions,
	GhostcallCall,
	GhostcallDecodedCall,
	GhostcallDecodedResult,
	GhostcallProvider,
	GhostcallSubcallErrorDetails,
	Hex,
} from "../src/sdk/index.ts";
import {
	aggregateDecodedCalls,
	GhostcallSubcallError,
} from "../src/sdk/index.ts";

const abi = Abi.from([
	"function totalSupply() view returns (uint256)",
	"function balanceOf(address owner) view returns (uint256)",
	"function decimals() view returns (uint8)",
	"function symbol() view returns (string)",
	"function pair() view returns (bool, uint256)",
	"function nothing()",
	"function positions((address owner, uint256 amount)[] items) view returns ((address owner, uint256 amount)[])",
	"function lookup(uint256 id) view returns (bool)",
	"function lookup(address owner) view returns (string)",
	"function lookup() view returns (uint256)",
	"event Transfer(address indexed from, address indexed to, uint256 amount)",
]);
const to = "0x1111111111111111111111111111111111111111";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;

/** Fails to compile unless its type argument is `true`. */
declare function assertType<_T extends true>(): void;

async function checkDecodedTypes(provider: GhostcallProvider): Promise<void> {
	const results = await aggregateDecodedCalls(provider, [
		{ to, abi, functionName: "totalSupply" },
		{ to, abi, functionName: "balanceOf", args: [to] },
		{ to, abi, functionName: "decimals", args: [] },
		{ to, abi, functionName: "symbol" },
		{ to, abi, functionName: "pair" },
		{ to, abi, functionName: "nothing" },
		{ to, abi, functionName: "positions", args: [[{ owner: to, amount: 1n }]] },
		{ to, abi, functionName: "lookup", args: [1n] },
		{ to, abi, functionName: "lookup", args: [to] },
		{ to, abi, functionName: "lookup" },
		{ to, data: "0x", decodeResult: (data, index) => data.length + index },
	]);
	assertType<
		Equal<
			typeof results,
			[
				bigint,
				bigint,
				number,
				string,
				readonly [boolean, bigint],
				undefined,
				readonly { owner: Hex; amount: bigint }[],
				boolean,
				string,
				bigint,
				number,
			]
		>
	>();

	const calls = [
		{ to, abi, functionName: "balanceOf", args: [to] },
	] as const satisfies readonly GhostcallAbiCall<typeof abi>[];
	const reused = await aggregateDecodedCalls(provider, calls);
	assertType<Equal<typeof reused, [bigint]>>();
	const rawCalls = [
		{ to, data: "0x", decodeResult: (data) => data.length },
		{ to, data: "0x", decodeResult: (data) => data.toUpperCase() },
	] as const satisfies readonly GhostcallDecodedCall[];
	const rawResults = await aggregateDecodedCalls(provider, rawCalls);
	assertType<Equal<typeof rawResults, [number, string]>>();
	const array: GhostcallDecodedCall<number>[] = [
		{ to, data: "0x", decodeResult: (data) => data.length },
	];
	const arrayResults = await aggregateDecodedCalls(provider, array);
	assertType<Equal<typeof arrayResults, number[]>>();
	const abiArray: Extract<
		GhostcallAbiCall<typeof abi>,
		{ functionName: "balanceOf" }
	>[] = [{ to, abi, functionName: "balanceOf", args: [to] }];
	const abiArrayResults = await aggregateDecodedCalls(provider, abiArray);
	assertType<Equal<typeof abiArrayResults, bigint[]>>();
	const empty = await aggregateDecodedCalls(provider, []);
	assertType<Equal<typeof empty, []>>();
	const mixedArray: (GhostcallAbiCall | GhostcallDecodedCall)[] = [
		...calls,
		...array,
	];
	const mixedResults = await aggregateDecodedCalls(provider, mixedArray);
	assertType<Equal<typeof mixedResults, unknown[]>>();

	const unknownName = { to, abi, functionName: "totalSuplpy" } as const;
	// @ts-expect-error The function name must exist in this ABI.
	aggregateDecodedCalls(provider, [unknownName]);
	const eventName = {
		to,
		abi,
		functionName: "Transfer",
		args: [to, to, 1n],
	} as const;
	// @ts-expect-error Events are not callable functions.
	aggregateDecodedCalls(provider, [eventName]);
	const missingArgs = { to, abi, functionName: "balanceOf" } as const;
	// @ts-expect-error balanceOf requires its address argument.
	aggregateDecodedCalls(provider, [missingArgs]);
	const wrongArgs = {
		to,
		abi,
		functionName: "balanceOf",
		args: [123n],
	} as const;
	// @ts-expect-error balanceOf accepts an address, not a bigint.
	aggregateDecodedCalls(provider, [wrongArgs]);
	const extraArgs = {
		to,
		abi,
		functionName: "totalSupply",
		args: [to],
	} as const;
	// @ts-expect-error totalSupply has no arguments.
	aggregateDecodedCalls(provider, [extraArgs]);
	const wrongOverload = {
		to,
		abi,
		functionName: "lookup",
		args: [true],
	} as const;
	// @ts-expect-error No lookup overload accepts a boolean.
	aggregateDecodedCalls(provider, [wrongOverload]);
	const invalidTuple = {
		to,
		abi,
		functionName: "positions",
		args: [[{ owner: to, amount: "1" }]],
	} as const;
	// @ts-expect-error Nested tuple fields retain their ABI types.
	aggregateDecodedCalls(provider, [invalidTuple]);
	const mixedFields = {
		to,
		abi,
		functionName: "totalSupply",
		data: "0x",
	} as const;
	// @ts-expect-error A call cannot specify both an ABI function and raw calldata.
	aggregateDecodedCalls(provider, [mixedFields]);
	const mixedDecoder = {
		to,
		abi,
		functionName: "totalSupply",
		decodeResult: () => 1,
	} as const;
	// @ts-expect-error The ABI determines the decoder for ABI calls.
	aggregateDecodedCalls(provider, [mixedDecoder]);
	const missingDecoder = { to, data: "0x" } as const;
	// @ts-expect-error Decoded raw calls require a decoder.
	aggregateDecodedCalls(provider, [missingDecoder]);
	const failureAllowed = {
		to,
		data: "0x",
		decodeResult: () => 1,
		allowFailure: true,
	} as const;
	// @ts-expect-error Per-call allowFailure is rejected in the decoded API.
	aggregateDecodedCalls(provider, [failureAllowed]);
	const abiFailureAllowed = {
		to,
		abi,
		functionName: "symbol",
		allowFailure: true,
	} as const;
	// @ts-expect-error Per-call allowFailure is also rejected on ABI calls.
	aggregateDecodedCalls(provider, [abiFailureAllowed]);
}

async function checkAllowFailureTypes(
	provider: GhostcallProvider,
	dynamicAbi: Abi.Abi,
	aggregateOptions: GhostcallAggregateOptions,
	decodedOptions: GhostcallAggregateDecodedOptions
): Promise<void> {
	const results = await aggregateDecodedCalls(
		provider,
		[
			{ to, abi, functionName: "balanceOf", args: [to] },
			{ to, abi, functionName: "symbol" },
			{ to, abi, functionName: "lookup", args: [1n] },
			{ to, abi, functionName: "lookup", args: [to] },
			{ to, abi, functionName: "nothing" },
			{ to, data: "0x", decodeResult: (data) => data.length },
		],
		{ allowFailure: true }
	);
	assertType<
		Equal<
			typeof results,
			[
				GhostcallDecodedResult<bigint>,
				GhostcallDecodedResult<string>,
				GhostcallDecodedResult<boolean>,
				GhostcallDecodedResult<string>,
				GhostcallDecodedResult<undefined>,
				GhostcallDecodedResult<number>,
			]
		>
	>();
	const [, symbol] = results;
	if (symbol.success) {
		assertType<Equal<typeof symbol.result, string>>();
	} else {
		assertType<Equal<typeof symbol.error, GhostcallSubcallError>>();
		// @ts-expect-error A failed entry has no decoded result.
		void symbol.result;
	}

	// Explicit false, options without allowFailure, and undefined keep bare results.
	const calls = [
		{ to, abi, functionName: "balanceOf", args: [to] },
		{ to, abi, functionName: "symbol" },
	] as const satisfies readonly GhostcallAbiCall<typeof abi>[];
	const explicitFalse = await aggregateDecodedCalls(provider, calls, {
		allowFailure: false,
	});
	assertType<Equal<typeof explicitFalse, [bigint, string]>>();
	const ethCallOnly = await aggregateDecodedCalls(provider, calls, {
		ethCall: { blockTag: 1n },
	});
	assertType<Equal<typeof ethCallOnly, [bigint, string]>>();
	const sharedOptions = await aggregateDecodedCalls(
		provider,
		calls,
		aggregateOptions
	);
	assertType<Equal<typeof sharedOptions, [bigint, string]>>();
	const explicitUndefined = await aggregateDecodedCalls(
		provider,
		calls,
		undefined
	);
	assertType<Equal<typeof explicitUndefined, [bigint, string]>>();

	// Existing typed arrays and dynamic ABIs work unchanged with allowFailure: true.
	const tokens: Hex[] = [to];
	const symbolCalls = tokens.map(
		(token) => ({ to: token, abi, functionName: "symbol" }) as const
	);
	const symbols = await aggregateDecodedCalls(provider, symbolCalls, {
		allowFailure: true,
	});
	assertType<Equal<typeof symbols, GhostcallDecodedResult<string>[]>>();
	const rawArray: GhostcallDecodedCall<number>[] = [
		{ to, data: "0x", decodeResult: (data) => data.length },
	];
	const rawResults = await aggregateDecodedCalls(provider, rawArray, {
		allowFailure: true,
	});
	assertType<Equal<typeof rawResults, GhostcallDecodedResult<number>[]>>();
	const dynamicResults = await aggregateDecodedCalls(
		provider,
		[{ to, abi: dynamicAbi, functionName: "loadedAtRuntime" }],
		{ allowFailure: true }
	);
	assertType<Equal<typeof dynamicResults, [GhostcallDecodedResult<unknown>]>>();
	const empty = await aggregateDecodedCalls(provider, [], {
		allowFailure: true,
	});
	assertType<Equal<typeof empty, []>>();

	// A policy chosen at runtime types each position as either shape.
	const allowFailure = tokens.length > 1;
	const runtimePolicy = await aggregateDecodedCalls(provider, calls, {
		allowFailure,
	});
	assertType<
		Equal<
			typeof runtimePolicy,
			[
				bigint | GhostcallDecodedResult<bigint>,
				string | GhostcallDecodedResult<string>,
			]
		>
	>();
	const conditionalSpread = await aggregateDecodedCalls(provider, calls, {
		...(allowFailure && { allowFailure: true }),
	});
	assertType<
		Equal<
			typeof conditionalSpread,
			[
				bigint | GhostcallDecodedResult<bigint>,
				string | GhostcallDecodedResult<string>,
			]
		>
	>();
	const runtimeOptions = await aggregateDecodedCalls(
		provider,
		rawArray,
		decodedOptions
	);
	assertType<
		Equal<typeof runtimeOptions, (number | GhostcallDecodedResult<number>)[]>
	>();

	// @ts-expect-error Invalid ABI calls are still rejected when allowFailure is set.
	aggregateDecodedCalls(provider, [{ to, abi, functionName: "balanceOf" }], {
		allowFailure: true,
	});
	// @ts-expect-error Unknown options properties are rejected.
	aggregateDecodedCalls(provider, calls, { allowFailure: true, extra: 1 });
}

async function checkSharedNames(provider: GhostcallProvider): Promise<void> {
	// An event or error that shares a function's name is not an overload of it.
	const sharedAbi = Abi.from([
		"event supply(uint256 amount)",
		"function supply() view returns (uint256)",
		"function lookup() view returns (uint8)",
		"function lookup(address owner) view returns (string)",
		"error lookup(bool flag)",
	]);
	const results = await aggregateDecodedCalls(provider, [
		{ to, abi: sharedAbi, functionName: "supply" },
		{ to, abi: sharedAbi, functionName: "lookup" },
		{ to, abi: sharedAbi, functionName: "lookup", args: [to] },
	]);
	assertType<Equal<typeof results, [bigint, number, string]>>();
}

async function checkDynamicAbi(
	provider: GhostcallProvider,
	dynamicAbi: Abi.Abi
): Promise<void> {
	const results = await aggregateDecodedCalls(provider, [
		{ to, abi: dynamicAbi, functionName: "loadedAtRuntime", args: [1n] },
	]);
	assertType<Equal<typeof results, [unknown]>>();
}

function checkSubcallError(error: unknown, call: GhostcallCall): void {
	if (!(error instanceof GhostcallSubcallError)) {
		return;
	}
	assertType<Equal<typeof error.kind, "call" | "decode">>();
	const fields = { index: 0, call, returnData: "0x" } as const;
	const callDetails = {
		kind: "call",
		...fields,
	} satisfies GhostcallSubcallErrorDetails;
	void [
		new GhostcallSubcallError(callDetails),
		// A decoder may throw undefined, so `cause` only needs to be present.
		new GhostcallSubcallError({ kind: "decode", ...fields, cause: undefined }),
		// @ts-expect-error A decoding failure must carry the decoder's error.
		new GhostcallSubcallError({ kind: "decode", ...fields }),
		// @ts-expect-error A failed call has no decoder error.
		new GhostcallSubcallError({ kind: "call", ...fields, cause: 1 }),
		// @ts-expect-error A failed call rejects even an undefined cause.
		new GhostcallSubcallError({ kind: "call", ...fields, cause: undefined }),
	];
}

async function checkMappedCalls(
	provider: GhostcallProvider,
	tokens: readonly Hex[],
	runtimeAbi: Abi.Abi,
	runtimeName: string
): Promise<void> {
	// An object returned from `.map` keeps its literal name and arguments,
	// including struct fields and argument-selected overloads.
	const balances = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi,
			functionName: "balanceOf",
			args: [to],
		}))
	);
	assertType<Equal<typeof balances, bigint[]>>();
	const balancesWithFailure = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi,
			functionName: "balanceOf",
			args: [to],
		})),
		{ allowFailure: true }
	);
	assertType<
		Equal<typeof balancesWithFailure, GhostcallDecodedResult<bigint>[]>
	>();
	const positions = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi,
			functionName: "positions",
			args: [[{ owner: to, amount: 1n }]],
		}))
	);
	assertType<
		Equal<typeof positions, (readonly { owner: Hex; amount: bigint }[])[]>
	>();
	const lookups = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi,
			functionName: "lookup",
			args: [token],
		}))
	);
	assertType<Equal<typeof lookups, string[]>>();
	// Names of any case, fixed-size arrays, and nested array spreads stay literal too.
	const otherAbi = Abi.from([
		"function DOMAIN_SEPARATOR() view returns (bytes32)",
		"function isPair(address[2] pair) view returns (bool)",
		"function contains(address[] list) view returns (bool)",
	]);
	const separators = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi: otherAbi,
			functionName: "DOMAIN_SEPARATOR",
		}))
	);
	assertType<Equal<typeof separators, Hex[]>>();
	const pairs = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi: otherAbi,
			functionName: "isPair",
			args: [[to, token]],
		}))
	);
	assertType<Equal<typeof pairs, boolean[]>>();
	const contained = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi: otherAbi,
			functionName: "contains",
			args: [[...tokens, "0x1111111111111111111111111111111111111111"]],
		}))
	);
	assertType<Equal<typeof contained, boolean[]>>();
	const dynamic = await aggregateDecodedCalls(
		provider,
		tokens.map((token) => ({
			to: token,
			abi: runtimeAbi,
			functionName: runtimeName,
		}))
	);
	assertType<Equal<typeof dynamic, unknown[]>>();

	aggregateDecodedCalls(
		provider,
		// @ts-expect-error The ABI still checks mapped function names.
		tokens.map((token) => ({
			to: token,
			abi,
			functionName: "balanceOff",
			args: [to],
		}))
	);
	aggregateDecodedCalls(
		provider,
		// @ts-expect-error The ABI still checks mapped arguments.
		tokens.map((token) => ({
			to: token,
			abi,
			functionName: "balanceOf",
			args: [1n],
		}))
	);

	// A list mapped before the call has no batch to take literal types from,
	// so its objects need `as const`.
	const stored = tokens.map((token) => ({
		to: token,
		abi,
		functionName: "balanceOf",
		args: [to],
	}));
	// @ts-expect-error `functionName` widened to string before the call.
	aggregateDecodedCalls(provider, stored);
	const storedConst = tokens.map(
		(token) =>
			({ to: token, abi, functionName: "balanceOf", args: [to] }) as const
	);
	const storedResults = await aggregateDecodedCalls(provider, storedConst);
	assertType<Equal<typeof storedResults, bigint[]>>();
}

void [
	checkDecodedTypes,
	checkAllowFailureTypes,
	checkSharedNames,
	checkDynamicAbi,
	checkSubcallError,
	checkMappedCalls,
];
