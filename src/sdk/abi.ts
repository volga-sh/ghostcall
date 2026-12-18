import type { Abi } from "ox/Abi";
import * as AbiFunction from "ox/AbiFunction";
import type * as AbiItem from "ox/AbiItem";

import type { GhostcallDecodedCall, Hex } from "./index.ts";

// A call names a function, so `functionName` resolves among an ABI's functions
// only. ox resolves a name among every ABI item that has it, and would let an
// event or error that shares the name take part as an overload.
type FunctionsOf<TAbi extends Abi> = readonly Extract<
	TAbi[number],
	{ type: "function" }
>[];

// Distribute over functions so each name stays paired with its own arguments.
type FunctionCall<TFunction extends AbiFunction.AbiFunction> =
	TFunction extends AbiFunction.AbiFunction
		? {
				functionName: TFunction["name"];
			} & (TFunction["inputs"] extends readonly []
				? { args?: readonly [] }
				: { args: NonNullable<AbiFunction.encodeData.Args<TFunction>[0]> })
		: never;

/**
 * An ABI-described call. A literal ABI determines valid function names and args.
 * Use `as const` or an ABI parser to retain those literal types.
 */
type GhostcallAbiCall<TAbi extends Abi = Abi> = {
	to: Hex;
	abi: TAbi;
	data?: never;
	decodeResult?: never;
	allowFailure?: never;
} & (Abi extends TAbi
	? { functionName: string; args?: readonly unknown[] }
	: FunctionCall<FunctionsOf<TAbi>[number]>);

// TypeScript types an object returned from `.map` before it sees the object's
// ABI, using only the batch constraint. It keeps a string literal only where
// that constraint offers a literal-like type, so plain `string` would widen
// `functionName` and address arguments until they match no ABI function. Every
// string literal is capitalized or uncapitalized, so `LiteralString` matches
// any string literal while still counting as literal-like.
type LiteralString = Capitalize<string> | Uncapitalize<string>;
// `readonly []` keeps array literals as tuples; the array and index signature
// carry the hint into nested arrays and struct fields.
type LiteralValue =
	| LiteralString
	| readonly []
	| readonly LiteralValue[]
	| { readonly [key: string]: LiteralValue };

/** An ABI call in a batch, including one built by `.map` before its ABI is known. */
type GhostcallAbiCallInput =
	| GhostcallAbiCall
	| (GhostcallAbiCall & {
			functionName: LiteralString;
			args?: readonly [] | readonly LiteralValue[];
	  });

type CallFunctionName<TCall extends GhostcallAbiCall> = TCall["functionName"] &
	AbiItem.Name<FunctionsOf<TCall["abi"]>>;

type CallArguments<TCall extends GhostcallAbiCall> = TCall extends {
	args: infer TArgs extends readonly unknown[];
}
	? TArgs
	: readonly [];

// Infer ox's argument constraint through its public options, then let ox choose
// the overload. This keeps our result types aligned with runtime resolution.
type ResolvedFunction<TCall extends GhostcallAbiCall> =
	AbiItem.fromAbi.Options<
		FunctionsOf<TCall["abi"]>,
		CallFunctionName<TCall>
	> extends AbiItem.fromAbi.Options<
		FunctionsOf<TCall["abi"]>,
		CallFunctionName<TCall>,
		infer TArgs
	>
		? AbiItem.fromAbi.ReturnType<
				FunctionsOf<TCall["abi"]>,
				CallFunctionName<TCall>,
				Extract<CallArguments<TCall>, TArgs>
			>
		: never;

/** The decoded result of an ABI call, including argument-selected overloads. */
type GhostcallAbiResult<TCall extends GhostcallAbiCall> =
	AbiFunction.decodeResult.ReturnType<
		Extract<ResolvedFunction<TCall>, AbiFunction.AbiFunction>
	>;

// One ABI object's functions and the names resolved from them within one batch.
// `null` marks a name or selector that must be resolved per call via ox.
type SharedFunctions = {
	functions: FunctionsOf<Abi>;
	byName: Map<string, AbiFunction.AbiFunction | null>;
};

/**
 * Turn ABI calls into raw decoded calls that encode and decode with the same
 * resolved function. Raw decoded calls pass through unchanged.
 */
function prepareDecodedCalls(
	calls: readonly (GhostcallAbiCall | GhostcallDecodedCall)[]
): GhostcallDecodedCall[] {
	const sharedFunctions =
		calls.length > 1 ? new Map<Abi, SharedFunctions>() : undefined;
	return calls.map((call): GhostcallDecodedCall => {
		if (call.abi === undefined) {
			return call;
		}
		const args = call.args ?? [];
		const abiFunction = resolveAbiFunction(call, args, sharedFunctions);
		// ox encodes only the selector when args are missing, so reject that
		// before RPC; literal ABIs catch it in types, runtime-loaded ABIs cannot.
		if (args.length !== abiFunction.inputs.length) {
			throw new TypeError(
				`${call.functionName} expects ${abiFunction.inputs.length} arguments, received ${args.length}`
			);
		}
		return {
			to: call.to,
			data: AbiFunction.encodeData(abiFunction, args),
			decodeResult: (returnData) =>
				AbiFunction.decodeResult(abiFunction, returnData),
		};
	});
}

// Filtering an ABI to functions and looking up a name scans the ABI on every
// call, so multi-call batches cache each ABI object's functions and any
// uniquely named function once. Overloaded names and selectors resolve per call.
function resolveAbiFunction(
	call: GhostcallAbiCall,
	args: readonly unknown[],
	sharedFunctions: Map<Abi, SharedFunctions> | undefined
): AbiFunction.AbiFunction {
	if (sharedFunctions === undefined) {
		return resolveFromFunctions(
			call.abi.filter((item) => item.type === "function"),
			call.functionName,
			args
		);
	}
	let shared = sharedFunctions.get(call.abi);
	if (shared === undefined) {
		shared = {
			functions: call.abi.filter((item) => item.type === "function"),
			byName: new Map(),
		};
		sharedFunctions.set(call.abi, shared);
	}
	const { functions, byName } = shared;
	let abiFunction = byName.get(call.functionName);
	if (abiFunction === undefined) {
		const matches = functions.filter((item) => item.name === call.functionName);
		const [match] = matches;
		abiFunction =
			matches.length === 1 && match !== undefined
				? AbiFunction.from(match)
				: null;
		byName.set(call.functionName, abiFunction);
	}
	return (
		abiFunction ?? resolveFromFunctions(functions, call.functionName, args)
	);
}

function resolveFromFunctions(
	functions: FunctionsOf<Abi>,
	functionName: string,
	args: readonly unknown[]
): AbiFunction.AbiFunction {
	const resolved = AbiFunction.fromAbi(functions, functionName, { args });
	// When no overload accepts the args, ox returns its first candidate with the
	// others attached as `overloads`. Encoding it would call a function the args
	// did not select; literal ABIs catch that in types, runtime-loaded ABIs cannot.
	if (args.length > 0 && "overloads" in resolved) {
		throw new TypeError(
			`${functionName} has no overload that accepts the supplied arguments`
		);
	}
	return resolved;
}

export type { GhostcallAbiCall, GhostcallAbiCallInput, GhostcallAbiResult };
export { prepareDecodedCalls };
