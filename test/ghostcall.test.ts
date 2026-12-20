import assert from "node:assert/strict";
import test from "node:test";
import { Abi, AbiError, AbiFunction, AbiParameters } from "ox";
import type { Hex } from "../src/sdk/index.ts";
import {
	aggregateCalls,
	aggregateDecodedCalls,
	encodeCalls,
	GhostcallSubcallError,
} from "../src/sdk/index.ts";
import { setupMock } from "./support/mock.ts";

test("ghostcall integration", async (t) => {
	const { transport, to, write } = await setupMock(t);
	t.beforeEach(() => write("reset"));

	await t.test(
		"preserves revert data and continues to later calls",
		async () => {
			await write("givenCalldataRevertWithMessage", [
				"0x11111111",
				"mocked revert",
			]);
			await write("givenCalldataReturn", ["0x22222222", "0xabcd"]);
			const calls = [
				{ to, data: "0x11111111" },
				{ to, data: "0x22222222" },
			] as const;
			const [failure, success] = await aggregateCalls(transport, [
				{ ...calls[0], allowFailure: true },
				calls[1],
			]);
			assert.ok(failure);
			assert.equal(failure.success, false);
			const revert = AbiError.fromAbi([], failure.returnData);
			assert.equal(
				AbiError.decode(revert, failure.returnData),
				"mocked revert"
			);
			assert.deepEqual(success, { success: true, returnData: "0xabcd" });
			await assert.rejects(
				aggregateCalls(transport, calls),
				(thrown: unknown) => {
					assert.ok(thrown instanceof GhostcallSubcallError);
					assert.equal(thrown.kind, "call");
					assert.equal(thrown.index, 0);
					assert.equal(thrown.call, calls[0]);
					assert.equal(thrown.returnData, failure.returnData);
					assert.ok(!("cause" in thrown));
					return true;
				}
			);
		}
	);

	await t.test("packs unaligned results", async () => {
		const cases = [
			[`0x${"aa".repeat(40)}`, "0xaa"],
			[`0x${"bb".repeat(7)}`, "0xbbccdd"],
		] as const satisfies readonly [Hex, Hex][];
		for (const [data, result] of cases) {
			// biome-ignore lint/performance/noAwaitInLoops: Mine each transaction from the shared sender before submitting the next.
			await write("givenCalldataReturn", [data, result]);
		}
		assert.deepEqual(
			await aggregateCalls(
				transport,
				cases.map(([data]) => ({ to, data }))
			),
			cases.map(([, returnData]) => ({ success: true, returnData }))
		);
	});

	await t.test(
		"CALL exposes same-batch state changes to later calls",
		async () => {
			const balance = AbiFunction.from(
				"function balanceOf(address) view returns (uint256)"
			);
			const count = AbiFunction.from(
				"function invocationCount() returns (uint256)"
			);
			await write("givenMethodReturn", [
				AbiFunction.encodeData(balance, [to]),
				AbiFunction.encodeResult(balance, 123n),
			]);
			assert.deepEqual(
				await aggregateDecodedCalls(transport, [
					{ to, abi: [balance], functionName: "balanceOf", args: [to] },
					{ to, abi: [count], functionName: "invocationCount" },
				]),
				[123n, 1n]
			);
		}
	);

	await t.test(
		"aggregateDecodedCalls reports reverts and code-less targets with and without allowFailure",
		async () => {
			const tokenAbi = Abi.from([
				"function symbol() view returns (string)",
				"function decimals() view returns (uint8)",
			]);
			const symbol = AbiFunction.fromAbi(tokenAbi, "symbol");
			const decimals = AbiFunction.fromAbi(tokenAbi, "decimals");
			const symbolData = AbiFunction.encodeData(symbol);
			const decimalsData = AbiFunction.encodeData(decimals);
			await write("givenMethodReturn", [
				symbolData,
				AbiFunction.encodeResult(symbol, "GHOST"),
			]);
			await write("givenMethodRevertWithMessage", [
				decimalsData,
				"no decimals",
			]);
			// CALL to an address without code succeeds with empty return data.
			const codeless = "0x000000000000000000000000000000000000dEaD";
			const [name, reverted, empty] = await aggregateDecodedCalls(
				transport,
				[
					{ to, abi: tokenAbi, functionName: "symbol" },
					{ to, abi: tokenAbi, functionName: "decimals" },
					{ to: codeless, abi: tokenAbi, functionName: "symbol" },
				],
				{ allowFailure: true }
			);
			assert.deepEqual(name, { success: true, result: "GHOST" });
			assert.ok(!reverted.success);
			assert.ok(!empty.success);
			assert.equal(reverted.error.kind, "call");
			assert.equal(reverted.error.index, 1);
			assert.equal(reverted.error.call.data, decimalsData);
			const { returnData } = reverted.error;
			const revert = AbiError.fromAbi([], returnData);
			assert.equal(AbiError.decode(revert, returnData), "no decimals");
			assert.equal(empty.error.kind, "decode");
			assert.equal(empty.error.index, 2);
			assert.equal(empty.error.call.to, codeless);
			assert.equal(empty.error.call.data, symbolData);
			assert.equal(empty.error.returnData, "0x");
			assert.ok(empty.error.cause instanceof AbiParameters.ZeroDataError);
			// Without allowFailure, both the revert and the code-less target throw.
			await assert.rejects(
				aggregateDecodedCalls(transport, [
					{ to, abi: tokenAbi, functionName: "decimals" },
				]),
				{ kind: "call", index: 0, returnData }
			);
			await assert.rejects(
				aggregateDecodedCalls(transport, [
					{ to, abi: tokenAbi, functionName: "symbol" },
					{ to: codeless, abi: tokenAbi, functionName: "symbol" },
				]),
				(error: unknown) => {
					assert.ok(error instanceof GhostcallSubcallError);
					assert.equal(error.kind, "decode");
					assert.equal(error.index, 1);
					assert.equal(error.call.to, codeless);
					assert.equal(error.call.data, symbolData);
					assert.equal(error.returnData, "0x");
					assert.ok(error.cause instanceof AbiParameters.ZeroDataError);
					return true;
				}
			);
		}
	);

	await t.test(
		"returns one entry at the default 24,576-byte CREATE return limit",
		async () => {
			// The 2-byte result header counts toward EIP-170's returned-code limit.
			const returnData: Hex = `0x${"11".repeat(0x60_00 - 2)}`;
			await write("givenCalldataReturn", ["0x12345678", returnData]);
			assert.deepEqual(
				await aggregateCalls(transport, [{ to, data: "0x12345678" }]),
				[{ success: true, returnData }]
			);
		}
	);
});

test("packs entries up to the uint15 header and halts with an EVM error beyond it", async (t) => {
	// Raise anvil's returned-code limit so only ghostcall's own limits apply.
	const { transport, to, write } = await setupMock(t, 65_536);
	const maxEntry: Hex = `0x${"11".repeat(0x7f_ff)}`;
	const smallEntry: Hex = `0x${"22".repeat(32)}`;
	await write("givenCalldataReturn", ["0x11111111", maxEntry]);
	await write("givenCalldataReturn", ["0x22222222", smallEntry]);
	await write("givenCalldataReturn", [
		"0x33333333",
		`0x${"33".repeat(0x80_00)}`,
	]);

	// The 32,805-byte response also shows ghostcall adds no aggregate size cap.
	assert.deepEqual(
		await aggregateCalls(transport, [
			{ to, data: "0x11111111" },
			{ to, data: "0x22222222" },
		]),
		[
			{ success: true, returnData: maxEntry },
			{ success: true, returnData: smallEntry },
		]
	);
	const response = await transport.request(
		{
			method: "eth_call",
			params: [{ data: encodeCalls([{ to, data: "0x33333333" }]) }, "latest"],
		},
		{ raw: true }
	);
	assert.equal(response.error?.message, "EVM error OutOfOffset");
});
