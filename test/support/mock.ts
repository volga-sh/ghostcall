import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Abi, TransactionReceipt } from "ox";
import { AbiFunction, RpcTransport } from "ox";
import type { Hex } from "../../src/sdk/index.ts";

const defaultSender = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const listeningAddress = /Listening on (?<address>\S+)/u;

type Transport = RpcTransport.Http<false>;

/** Start an isolated chain and deploy the real mock contract; writes wait for receipts. */
async function setupMock(
	t: TestContext,
	codeSizeLimit?: number
): Promise<{
	transport: Transport;
	to: Hex;
	write: (name: string, args?: readonly unknown[]) => Promise<void>;
}> {
	const { child, transport } = await startAnvil(
		codeSizeLimit === undefined
			? []
			: ["--code-size-limit", String(codeSizeLimit)]
	);
	t.after(() => stopAnvil(child));
	const { abi, bytecode } = JSON.parse(
		await readFile(
			new URL("../../out/MockContract.sol/MockContract.json", import.meta.url),
			"utf8"
		)
	) as { abi: Abi.Abi; bytecode: { object: Hex } };
	const receipt = await sendTransaction(transport, { data: bytecode.object });
	assert.ok(
		receipt.contractAddress,
		"Deployment receipt is missing its contract address"
	);
	const to = receipt.contractAddress;
	return {
		transport,
		to,
		async write(name, args = []) {
			await sendTransaction(transport, {
				to,
				data: AbiFunction.encodeData(abi, name, args),
			});
		},
	};
}

/** Start anvil on an OS-assigned port and resolve once it is listening. */
async function startAnvil(
	args: readonly string[] = []
): Promise<{ child: ChildProcess; transport: Transport }> {
	const child = spawn(
		"anvil",
		["--host", "127.0.0.1", "--port", "0", ...args],
		{ stdio: ["ignore", "pipe", "pipe"] }
	);
	let logs = "";
	const listening = Promise.withResolvers<string>();
	const onData = (chunk: Buffer) => {
		logs += chunk.toString();
		const address = listeningAddress.exec(logs)?.groups?.address;
		if (address) {
			listening.resolve(address);
		}
	};
	// Keep draining both pipes so anvil never blocks on a full log buffer.
	child.stdout.on("data", onData);
	child.stderr.on("data", onData);
	child.once("error", listening.reject);
	child.once("exit", () =>
		listening.reject(new Error(`anvil exited before listening\n${logs}`))
	);
	const timeout = setTimeout(
		() => listening.reject(new Error(`Timed out waiting for anvil\n${logs}`)),
		10_000
	);

	try {
		const address = await listening.promise;
		return { child, transport: RpcTransport.fromHttp(`http://${address}`) };
	} catch (error) {
		await stopAnvil(child);
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

// Anvil state is disposable, so there is nothing to shut down gracefully.
async function stopAnvil(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	const exit = once(child, "exit");
	child.kill("SIGKILL");
	await exit;
}

async function sendTransaction(
	transport: Transport,
	request: { to?: Hex; data: Hex }
): Promise<TransactionReceipt.Rpc> {
	const hash = await transport.request({
		method: "eth_sendTransaction",
		params: [{ from: defaultSender, ...request }],
	});

	// Anvil mines after returning the hash, so poll briefly for the receipt.
	let receipt: TransactionReceipt.Rpc | null = null;
	for (let attempt = 0; receipt === null && attempt < 1000; attempt += 1) {
		if (attempt > 0) {
			// biome-ignore lint/performance/noAwaitInLoops: Wait between receipt polls, not before the first request.
			await sleep(10);
		}
		receipt = await transport.request({
			method: "eth_getTransactionReceipt",
			params: [hash],
		});
	}
	assert.ok(receipt, `Timed out waiting for receipt for ${hash}`);
	assert.equal(
		receipt.status,
		"0x1",
		`Transaction ${hash} reverted unexpectedly`
	);

	return receipt;
}

export { setupMock };
