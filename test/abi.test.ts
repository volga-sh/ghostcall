import assert from "node:assert/strict";
import test from "node:test";
import { Abi, AbiFunction } from "ox";
import { size as hexSize } from "ox/Hex";
import type {
	GhostcallAbiCall,
	GhostcallProvider,
	Hex,
} from "../src/sdk/index.ts";
import {
	aggregateDecodedCalls,
	encodeCalls,
	GhostcallSubcallError,
} from "../src/sdk/index.ts";

const to = "0x1111111111111111111111111111111111111111";
const abi = Abi.from([
	"function totalSupply() view returns (uint256)",
	"function balanceOf(address owner) view returns (uint256)",
	"function lookup(uint256 id) view returns (uint256)",
	"function lookup(address owner) view returns (uint256)",
	"event Transfer(address indexed from, address indexed to, uint256 amount)",
]);

/** Pack successful return data as a ghostcall response of [uint15 length | 1][returndata]. */
function successResponse(...returnData: Hex[]): Hex {
	return `0x${returnData
		.map((data) => {
			const header = hexSize(data) * 2 + 1;
			return `${header.toString(16).padStart(4, "0")}${data.slice(2)}`;
		})
		.join("")}`;
}

test("resolves overloads per call and mixes ABI results with custom decoders in order", async (t) => {
	const overloadedAbi = Abi.from([
		"function get(uint256 id) view returns (uint256)",
		"function get(address owner) view returns (address)",
		"function supply() view returns (uint256)",
	]);
	const getById = AbiFunction.fromAbi(overloadedAbi, "get", { args: [1n] });
	const getByOwner = AbiFunction.fromAbi(overloadedAbi, "get", { args: [to] });
	const supply = AbiFunction.fromAbi(overloadedAbi, "supply");
	const request = t.mock.fn<GhostcallProvider["request"]>(async () =>
		successResponse(
			AbiFunction.encodeResult(getById, 7n),
			AbiFunction.encodeResult(getByOwner, to),
			AbiFunction.encodeResult(getById, 8n),
			AbiFunction.encodeResult(supply, 9n),
			"0xff"
		)
	);
	assert.deepEqual(
		await aggregateDecodedCalls({ request }, [
			{ to, abi: overloadedAbi, functionName: "get", args: [1n] },
			{ to, abi: overloadedAbi, functionName: "get", args: [to] },
			{ to, abi: overloadedAbi, functionName: "get", args: [2n] },
			{ to, abi: overloadedAbi, functionName: "supply" },
			{ to, data: "0xaabb", decodeResult: (data) => data },
		]),
		[7n, to, 8n, 9n, "0xff"]
	);
	assert.deepEqual(request.mock.calls[0]?.arguments[0].params, [
		{
			data: encodeCalls([
				{ to, data: AbiFunction.encodeData(getById, [1n]) },
				{ to, data: AbiFunction.encodeData(getByOwner, [to]) },
				{ to, data: AbiFunction.encodeData(getById, [2n]) },
				{ to, data: AbiFunction.encodeData(supply) },
				{ to, data: "0xaabb" },
			]),
		},
		"latest",
	]);
});

test("resolves a function whose name an event or error shares, in any ABI order", async (t) => {
	// Among all item types, ox picks the first zero-input item for a call
	// without args and the last item whose inputs match otherwise.
	const sharedNameAbi = Abi.from([
		"event ping()",
		"function ping() view returns (uint256)",
		"function get(uint256 id) view returns (uint256)",
		"error get(uint256 id)",
	]);
	const ping = AbiFunction.from("function ping() view returns (uint256)");
	const get = AbiFunction.from(
		"function get(uint256 id) view returns (uint256)"
	);
	const request = t.mock.fn<GhostcallProvider["request"]>(async () =>
		successResponse(
			AbiFunction.encodeResult(ping, 7n),
			AbiFunction.encodeResult(get, 8n)
		)
	);
	assert.deepEqual(
		await aggregateDecodedCalls({ request }, [
			{ to, abi: sharedNameAbi, functionName: "ping" },
			{ to, abi: sharedNameAbi, functionName: "get", args: [1n] },
		]),
		[7n, 8n]
	);
	assert.deepEqual(request.mock.calls[0]?.arguments[0].params, [
		{
			data: encodeCalls([
				{ to, data: AbiFunction.encodeData(ping) },
				{ to, data: AbiFunction.encodeData(get, [1n]) },
			]),
		},
		"latest",
	]);
});

test("resolves a function name within its own ABI object", async () => {
	const uintAbi = Abi.from(["function value() view returns (uint256)"]);
	const boolAbi = Abi.from(["function value() view returns (bool)"]);
	const response = successResponse(
		AbiFunction.encodeResult(AbiFunction.fromAbi(uintAbi, "value"), 1n),
		AbiFunction.encodeResult(AbiFunction.fromAbi(boolAbi, "value"), true)
	);
	assert.deepEqual(
		await aggregateDecodedCalls({ request: async () => response }, [
			{ to, abi: uintAbi, functionName: "value" },
			{ to, abi: boolAbi, functionName: "value" },
		]),
		[1n, true]
	);
});

test("a broadly typed ABI resolves a function by its selector", async (t) => {
	const dynamicAbi: Abi.Abi = Abi.from([
		"error get(uint256 id)",
		"function get(uint256 id) view returns (uint256)",
	]);
	const get = AbiFunction.from(
		"function get(uint256 id) view returns (uint256)"
	);
	const request = t.mock.fn<GhostcallProvider["request"]>(async () =>
		successResponse(AbiFunction.encodeResult(get, 8n))
	);
	const functionName = AbiFunction.getSelector(get);
	assert.deepEqual(
		await aggregateDecodedCalls({ request }, [
			{ to, abi: dynamicAbi, functionName, args: [1n] },
		]),
		[8n]
	);
	assert.deepEqual(request.mock.calls[0]?.arguments[0].params, [
		{ data: encodeCalls([{ to, data: AbiFunction.encodeData(get, [1n]) }]) },
		"latest",
	]);
});

test("checksums ABI-decoded addresses, including nested tuples and arrays", async () => {
	const positionsAbi = Abi.from([
		"function owner() view returns (address)",
		"function positions() view returns ((address owner, address[] delegates)[])",
	]);
	const owner = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
	const lowercase = owner.toLowerCase() as Hex;
	const response = successResponse(
		AbiFunction.encodeResult(
			AbiFunction.fromAbi(positionsAbi, "owner"),
			lowercase
		),
		AbiFunction.encodeResult(AbiFunction.fromAbi(positionsAbi, "positions"), [
			{ owner: lowercase, delegates: [lowercase] },
		])
	);
	assert.deepEqual(
		await aggregateDecodedCalls({ request: async () => response }, [
			{ to, abi: positionsAbi, functionName: "owner" },
			{ to, abi: positionsAbi, functionName: "positions" },
		]),
		[owner, [{ owner, delegates: [owner] }]]
	);
});

test("invalid dynamic ABI calls fail before RPC", async (t) => {
	const request = t.mock.fn(async () => "0x");
	const calls: GhostcallAbiCall[] = [
		{ to, abi, functionName: "missing" },
		{ to, abi, functionName: "Transfer", args: [to, to, 1n] },
		{ to, abi, functionName: "balanceOf" },
		{ to, abi, functionName: "balanceOf", args: ["0x1234"] },
		{ to, abi, functionName: "totalSupply", args: [1n] },
		// Not an address, and ox would encode it as lookup(uint256)(0x1234).
		{ to, abi, functionName: "lookup", args: ["0x1234"] },
	];
	// Resolving a repeated function once must not skip per-call argument checks.
	const balanceOf = { to, abi, functionName: "balanceOf", args: [to] } as const;
	await Promise.all(
		calls.map(async (call) => {
			await assert.rejects(aggregateDecodedCalls({ request }, [call]));
			await assert.rejects(
				aggregateDecodedCalls({ request }, [balanceOf, call])
			);
		})
	);
	assert.equal(request.mock.callCount(), 0);
});

test("ABI subcall failures expose the executed calldata and raw revert data", async () => {
	await assert.rejects(
		aggregateDecodedCalls({ request: async () => "0x0008deadbeef" }, [
			{ to, abi, functionName: "totalSupply" },
		]),
		(error: unknown) => {
			assert.ok(error instanceof GhostcallSubcallError);
			assert.equal(error.kind, "call");
			assert.equal(error.call.data, "0x18160ddd");
			assert.equal(error.returnData, "0xdeadbeef");
			return true;
		}
	);
});
