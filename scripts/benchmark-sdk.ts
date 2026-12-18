import { Session } from "node:inspector/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { from as parseAbi } from "ox/Abi";
import type {
	GhostcallAbiCall,
	GhostcallDecodedCall,
	GhostcallProvider,
	Hex,
} from "../src/sdk/index.ts";

// An optional module path lets the same fixtures measure a previous SDK revision.
const sdk: typeof import("../src/sdk/index.ts") = await import(
	process.argv[2]
		? pathToFileURL(resolve(process.argv[2])).href
		: new URL("../src/sdk/index.ts", import.meta.url).href
);
const to = "0x1111111111111111111111111111111111111111";
const balanceOf = "function balanceOf(address owner) view returns (uint256)";
const erc20Abi = [
	"function name() view returns (string)",
	"function symbol() view returns (string)",
	"function decimals() view returns (uint8)",
	"function totalSupply() view returns (uint256)",
	balanceOf,
	"function transfer(address to, uint256 value) returns (bool)",
	"function allowance(address owner, address spender) view returns (uint256)",
	"function approve(address spender, uint256 value) returns (bool)",
	"function transferFrom(address from, address to, uint256 value) returns (bool)",
	"event Transfer(address indexed from, address indexed to, uint256 value)",
	"event Approval(address indexed owner, address indexed spender, uint256 value)",
] as const;
const abi = parseAbi(erc20Abi);
const overloadedAbi = parseAbi([
	balanceOf,
	"function balanceOf(address owner, uint256 id) view returns (uint256)",
]);
let checksum = 0;

function consume(value: number): void {
	// biome-ignore lint/suspicious/noBitwiseOperators: XOR folds each result into a fixed-width checksum.
	checksum ^= value;
}

async function measure(
	name: string,
	iterations: number,
	run: (iterations: number) => void | Promise<void>
): Promise<void> {
	await run(iterations);
	const samples: number[] = [];
	for (let sample = 0; sample < 7; sample += 1) {
		globalThis.gc?.();
		const start = performance.now();
		await run(iterations);
		samples.push(((performance.now() - start) * 1000) / iterations);
	}
	samples.sort((a, b) => a - b);

	// Sample allocations separately so profiler overhead does not affect timing.
	// Include collected objects: retained heap alone misses temporary allocations.
	const session = new Session();
	session.connect();
	let allocatedBytes = 0;
	try {
		await session.post("HeapProfiler.startSampling", {
			samplingInterval: 4096,
			includeObjectsCollectedByMajorGC: true,
			includeObjectsCollectedByMinorGC: true,
		});
		await run(iterations);
		const { profile } = await session.post("HeapProfiler.stopSampling");
		const nodes = [profile.head];
		for (const node of nodes) {
			allocatedBytes += node.selfSize;
			nodes.push(...node.children);
		}
	} finally {
		session.disconnect();
	}
	console.log(
		`${name.padEnd(44)} ${samples[3]?.toFixed(2).padStart(10)} µs/batch ${(allocatedBytes / iterations / 1024).toFixed(2).padStart(10)} KiB allocated/batch`
	);
}

console.log(`SDK benchmark (${process.version}; median of 7 runs)`);
console.log(
	"Allocation figures are sampling estimates, not peak or retained heap."
);
for (const count of [1, 100, 700]) {
	const calls: GhostcallDecodedCall[] = Array.from({ length: count }, () => ({
		to,
		data: `0x70a08231${"00".repeat(32)}`,
		decodeResult: (data) => data.length,
	}));
	const response: Hex = `0x${`0041${"ab".repeat(32)}`.repeat(count)}`;
	const provider: GhostcallProvider = {
		request: ({ params }) => {
			const [{ data }] = params as [{ data: Hex }, string];
			consume(data.charCodeAt(data.length - 1));
			return Promise.resolve(response);
		},
	};
	const batchIterations = Math.ceil(100_000 / count);
	await measure(`encodeCalls (${count})`, batchIterations, (iterations) => {
		for (let index = 0; index < iterations; index += 1) {
			const data = sdk.encodeCalls(calls);
			// Touch the final byte to include flattening deferred string concatenation.
			consume(data.charCodeAt(data.length - 1));
		}
	});
	await measure(`decodeResults (${count})`, batchIterations, (iterations) => {
		for (let index = 0; index < iterations; index += 1) {
			consume(sdk.decodeResults(response).length);
		}
	});
	const batchCases: [string, () => Promise<unknown[]>][] = [
		["aggregateCalls", () => sdk.aggregateCalls(provider, calls)],
		["aggregateDecodedCalls", () => sdk.aggregateDecodedCalls(provider, calls)],
	];
	const abiCases: [string, () => GhostcallAbiCall][] = [
		["ABI", () => ({ to, abi, functionName: "balanceOf", args: [to] })],
		// Overloaded names cannot share one resolution, so each call resolves its own.
		[
			"overloaded ABI",
			() => ({ to, abi: overloadedAbi, functionName: "balanceOf", args: [to] }),
		],
		// Resolutions are shared per ABI object, so separate objects share nothing.
		[
			"per-call ABI",
			() => ({
				to,
				abi: parseAbi(erc20Abi),
				functionName: "balanceOf",
				args: [to],
			}),
		],
	];
	for (const [label, createCall] of abiCases) {
		const abiCalls = Array.from({ length: count }, createCall);
		batchCases.push([
			`aggregateDecodedCalls ${label}`,
			() => sdk.aggregateDecodedCalls(provider, abiCalls),
		]);
	}
	for (const [name, runBatch] of batchCases) {
		await measure(`${name} (${count})`, batchIterations, async (iterations) => {
			for (let index = 0; index < iterations; index += 1) {
				consume((await runBatch()).length);
			}
		});
	}
}
console.log(`Checksum: ${checksum}`);
