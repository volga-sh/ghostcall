import assert from "node:assert/strict";
import test from "node:test";
import { size as hexSize } from "ox/Hex";
import type {
	GhostcallCall,
	GhostcallDecodedCall,
	GhostcallProvider,
	GhostcallResult,
	Hex,
} from "../src/sdk/index.ts";
import {
	aggregateCalls,
	aggregateDecodedCalls,
	decodeResults,
	encodeCalls,
	GhostcallSubcallError,
	ghostcallInitcode,
} from "../src/sdk/index.ts";

const call = {
	to: "0x1111111111111111111111111111111111111111",
	data: "0x",
} satisfies GhostcallCall;
const callWithSize = (size: number): GhostcallCall => ({
	...call,
	data: `0x${"00".repeat(size)}`,
});
const providerReturning = (result: unknown): GhostcallProvider => ({
	request: async () => result,
});

test("encodes ordered uint16-length/address/calldata entries after the initcode", () => {
	const base = ghostcallInitcode;
	// Pin the bundled program size so initcode changes are explicit.
	assert.equal(hexSize(base), 60);
	const first = { ...call, data: "0xaAbB" } satisfies GhostcallCall;
	const second = {
		to: "0x2222222222222222222222222222222222222222",
		data: "0x",
	} satisfies GhostcallCall;
	assert.equal(
		encodeCalls([first, second]),
		`${base}0002${first.to.slice(2)}aAbB0000${second.to.slice(2)}`
	);
});

test("enforces calldata and full CREATE request ceilings at their boundaries", () => {
	const baseSize = hexSize(ghostcallInitcode);
	// Two entries reach the default 49,152-byte ceiling exactly.
	const defaultFit = 0xc0_00 - baseSize - 2 * 22;
	assert.equal(hexSize(encodeCalls([callWithSize(defaultFit), call])), 0xc0_00);
	assert.throws(
		() => encodeCalls([callWithSize(defaultFit + 1), call]),
		RangeError
	);

	const maxInitcodeBytes = baseSize + 22 + 0xff_ff;
	assert.equal(
		hexSize(encodeCalls([callWithSize(0xff_ff)], { maxInitcodeBytes })),
		maxInitcodeBytes
	);
	assert.throws(
		() => encodeCalls([callWithSize(0x1_00_00)], { maxInitcodeBytes }),
		{
			name: "RangeError",
			message: "calls[0].data exceeds the 65535-byte calldata limit",
		}
	);
});

test("an empty batch returns no results without an RPC request and cannot be encoded", async (t) => {
	const request = t.mock.fn<GhostcallProvider["request"]>();
	assert.deepEqual(await aggregateCalls({ request }, []), []);
	assert.deepEqual(await aggregateDecodedCalls({ request }, []), []);
	assert.deepEqual(
		await aggregateDecodedCalls({ request }, [], { allowFailure: true }),
		[]
	);
	assert.equal(request.mock.callCount(), 0);
	assert.throws(() => encodeCalls([]), RangeError);
});

test("rejects addresses and calldata that the Hex type admits but the wire format does not", async () => {
	const invalid: GhostcallCall[] = [
		{ ...call, to: "0x1234" },
		{ ...call, to: `0xzz${"11".repeat(19)}` },
		{ ...call, data: "0xabc" },
		{ ...call, data: "0xzz" },
		{ ...call, data: "0x00\n" },
	];
	for (const input of invalid) {
		assert.throws(() => encodeCalls([input]), TypeError);
	}
	await assert.rejects(
		aggregateCalls(providerReturning("0x"), [call], {
			ethCall: { from: "0x1234" },
		}),
		{
			name: "TypeError",
			message: "options.ethCall.from must be a 20-byte hex string",
		}
	);
});

const malformedResponses = [
	["0x00", /Truncated/u],
	["0x0001ff", /Truncated/u],
	["0x0005ff", /Truncated/u],
	["0xabc", /even-length/u],
	["0xzz", /even-length/u],
] as const;

test("decodes mixed-case headers across uint15 length boundaries and rejects malformed responses", () => {
	assert.deepEqual(decodeResults("0x"), []);
	const expected: GhostcallResult[] = [];
	let response: Hex = "0x";
	for (const length of [0, 1, 0xa_bc, 0x7f_ff]) {
		const returnData: Hex = `0x${"aB".repeat(length)}`;
		for (const success of [false, true]) {
			const header = (length * 2 + Number(success))
				.toString(16)
				.padStart(4, "0");
			expected.push({ success, returnData });
			response = `${response}${success ? header.toUpperCase() : header}${returnData.slice(2)}`;
		}
	}
	assert.deepEqual(decodeResults(response), expected);
	for (const [data, error] of malformedResponses) {
		assert.throws(() => decodeResults(data), error);
	}
});

test("forwards CREATE-style eth_call options and returns allowed failures", async (t) => {
	const calls = [call, { ...call, allowFailure: true }];
	const request = t.mock.fn<GhostcallProvider["request"]>(
		async () => "0x0003aa0002bb"
	);
	const results = await aggregateCalls({ request }, calls, {
		ethCall: { from: call.to, gas: 21_000n, blockTag: 123n },
	});
	assert.deepEqual(request.mock.calls[0]?.arguments, [
		{
			method: "eth_call",
			params: [
				{ data: encodeCalls(calls), from: call.to, gas: "0x5208" },
				"0x7b",
			],
		},
	]);
	assert.deepEqual(results, [
		{ success: true, returnData: "0xaa" },
		{ success: false, returnData: "0xbb" },
	]);
});

test("decodes custom results with their batch index", async (t) => {
	const decode = t.mock.fn((data: Hex) => Number.parseInt(data.slice(2), 16));
	const calls = [
		{ ...call, decodeResult: decode },
		{ ...call, decodeResult: (data) => data.toUpperCase() },
	] as const satisfies readonly GhostcallDecodedCall[];
	assert.deepEqual(
		await aggregateDecodedCalls(providerReturning("0x00032a0005babe"), calls),
		[42, "0XBABE"]
	);
	assert.deepEqual(decode.mock.calls[0]?.arguments, ["0x2a", 0]);
});

test("failed calls throw before reaching decoders, even with a hidden allowFailure", async (t) => {
	const provider = providerReturning("0x00022a");
	const decodeResult = t.mock.fn(() => 42);
	const original = { ...call, decodeResult, allowFailure: true };
	// Structural typing can hide an extra field without removing it at runtime.
	const erased: Omit<GhostcallDecodedCall<number>, "allowFailure"> = original;
	const expectCallFailure =
		(expectedCall: GhostcallCall) => (error: unknown) => {
			assert.ok(error instanceof GhostcallSubcallError);
			assert.equal(error.message, `ghostcall subcall 0 to ${call.to} failed`);
			assert.equal(error.kind, "call");
			assert.equal(error.index, 0);
			assert.equal(error.call, expectedCall);
			assert.equal(error.returnData, "0x2a");
			assert.ok(!("cause" in error));
			return true;
		};
	await assert.rejects(
		aggregateCalls(provider, [call]),
		expectCallFailure(call)
	);
	await assert.rejects(
		aggregateDecodedCalls(provider, [erased]),
		expectCallFailure(original)
	);
	await assert.rejects(
		aggregateDecodedCalls(provider, [erased], { allowFailure: false }),
		expectCallFailure(original)
	);
	assert.equal(decodeResult.mock.callCount(), 0);
});

test("allowFailure returns call and decode errors per entry instead of throwing", async (t) => {
	const decode = t.mock.fn((data: Hex) => Number.parseInt(data.slice(2), 16));
	const thrown = new Error("unexpected return data");
	const rejectData = t.mock.fn((): number => {
		throw thrown;
	});
	const thrownUndefined: unknown = undefined;
	const throwUndefined = t.mock.fn((): number => {
		throw thrownUndefined;
	});
	const calls = [
		{ ...call, decodeResult: decode },
		{ ...call, decodeResult: decode },
		{ ...call, decodeResult: rejectData },
		{ ...call, decodeResult: throwUndefined },
		{ ...call, decodeResult: decode },
	] as const;
	const response = "0x00032a0002bb0003cc0003dd0003ee";
	const results = await aggregateDecodedCalls(
		providerReturning(response),
		calls,
		{ allowFailure: true }
	);
	assert.deepEqual(results, [
		{ success: true, result: 42 },
		{
			success: false,
			error: new GhostcallSubcallError({
				kind: "call",
				index: 1,
				call: calls[1],
				returnData: "0xbb",
			}),
		},
		{
			success: false,
			error: new GhostcallSubcallError({
				kind: "decode",
				index: 2,
				call: calls[2],
				returnData: "0xcc",
				cause: thrown,
			}),
		},
		{
			success: false,
			error: new GhostcallSubcallError({
				kind: "decode",
				index: 3,
				call: calls[3],
				returnData: "0xdd",
				cause: undefined,
			}),
		},
		{ success: true, result: 238 },
	]);
	assert.ok(!results[1].success);
	assert.ok(!("cause" in results[1].error));
	assert.ok(!results[3].success);
	assert.ok("cause" in results[3].error);
	// Revert data never reaches a decoder; later entries still run after failures.
	assert.deepEqual(
		decode.mock.calls.map(({ arguments: args }) => args),
		[
			["0x2a", 0],
			["0xee", 4],
		]
	);
	assert.deepEqual(rejectData.mock.calls[0]?.arguments, ["0xcc", 2]);
	assert.deepEqual(throwUndefined.mock.calls[0]?.arguments, ["0xdd", 3]);
});

test("decoder throws become decode-kind GhostcallSubcallErrors with the thrown value as cause", async () => {
	const provider = providerReturning("0x00032a0005babe");
	// A decoder may throw any value, even undefined; `kind` still says "decode".
	await Promise.all(
		[new RangeError("bad length"), "not an Error", undefined].map((thrown) => {
			const throwing = {
				...call,
				decodeResult: (): never => {
					throw thrown;
				},
			} satisfies GhostcallDecodedCall<never>;
			return assert.rejects(
				aggregateDecodedCalls(provider, [
					{ ...call, decodeResult: (data: Hex) => data },
					throwing,
				]),
				(error: unknown) => {
					assert.ok(error instanceof GhostcallSubcallError);
					assert.equal(
						error.message,
						`ghostcall subcall 1 to ${call.to} succeeded, but its result could not be decoded`
					);
					assert.equal(error.kind, "decode");
					assert.equal(error.index, 1);
					assert.equal(error.call, throwing);
					assert.equal(error.returnData, "0xbabe");
					assert.ok("cause" in error);
					assert.equal(error.cause, thrown);
					return true;
				}
			);
		})
	);
});

test("the first failed or undecodable call is reported and later decoders do not run", async (t) => {
	const decode = t.mock.fn((data: Hex) => data);
	const reject = t.mock.fn((): never => {
		throw new Error("unexpected data");
	});
	const calls = [
		{ ...call, decodeResult: decode },
		{ ...call, decodeResult: reject },
		{ ...call, decodeResult: decode },
	];
	// Call 1 cannot be decoded and call 2 reverted: call 1 is reported.
	await assert.rejects(
		aggregateDecodedCalls(providerReturning("0x0003aa0003bb0002cc"), calls),
		{ kind: "decode", index: 1 }
	);
	assert.equal(decode.mock.callCount(), 1);
	decode.mock.resetCalls();
	reject.mock.resetCalls();
	// Call 0 reverted: it is reported before any decoder runs.
	await assert.rejects(
		aggregateDecodedCalls(providerReturning("0x0002aa0003bb0003cc"), calls),
		{ kind: "call", index: 0 }
	);
	assert.equal(decode.mock.callCount(), 0);
	assert.equal(reject.mock.callCount(), 0);
});

test("rejects non-hex provider responses and mismatched result counts", async () => {
	await assert.rejects(aggregateCalls(providerReturning(123), [call]), {
		name: "TypeError",
		message: "eth_call result must be an even-length 0x-prefixed hex string",
	});
	await Promise.all(
		[
			["0x", 0],
			["0x00010001", 2],
		].map(([response, count]) =>
			assert.rejects(aggregateCalls(providerReturning(response), [call]), {
				message: `ghostcall returned ${count} result entries for 1 calls`,
			})
		)
	);
});
