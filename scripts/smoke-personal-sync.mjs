/** Run the installed payload's real ownership and worker protocols without
 * launching a GUI, using synthetic data and a disabled transfer config. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatProbeError, probeEnv } from "./smoke-demo-runtime.mjs";

const require = createRequire(import.meta.url);

async function freePort() {
	const server = net.createServer();
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(error => error ? reject(error) : resolve(port));
		});
	});
}

function acceptsConnection(port) {
	return new Promise(resolve => {
		const socket = net.connect(port, "127.0.0.1");
		socket.setTimeout(500);
		socket.once("connect", () => { socket.destroy(); resolve(true); });
		socket.once("timeout", () => { socket.destroy(); resolve(false); });
		socket.once("error", () => resolve(false));
	});
}

async function observeExit(exit, timeoutMs) {
	const timeout = new AbortController();
	try {
		return await Promise.race([
			exit,
			delay(timeoutMs, undefined, { signal: timeout.signal }).then(() => assert.fail("Timed out waiting for packaged server exit")),
		]);
	} finally { timeout.abort(); }
}

async function verifyRuntime(resources, home, arch) {
	assert.ok(process.versions.electron, "The probe must use packaged Electron Node");
	assert.equal(process.arch, arch, "Unexpected packaged Electron architecture");
	const serverDir = path.join(resources, "server", "standalone");
	const syncDir = path.join(resources, "progress-sync");
	const macGuard = process.platform === "darwin" ? [path.join(resources, "server-title-guard.cjs")] : [];
	const ingress = path.join(resources, "progress-sync-ingress.cjs");
	const owner = path.join(resources, "progress-sync-owner.mjs");
	const entry = path.join(serverDir, "server.js");
	const workerPath = path.join(syncDir, "worker.mjs");
	for (const file of [...macGuard, ingress, owner, entry, workerPath, path.join(syncDir, "engine.mjs"), path.join(syncDir, "transfer.mjs")]) {
		assert.ok(fs.existsSync(file) && fs.lstatSync(file).isFile(), `Missing unpacked resource: ${file}`);
	}

	const asar = path.join(resources, "app.asar");
	const shellDir = path.join(asar, "electron", "progress-sync");
	const policy = require(path.join(shellDir, "fork-config.json"));
	assert.equal(policy.nativeProgressSync, true);
	assert.equal(policy.upstreamUpdates, false);
	assert.equal(require(path.join(asar, "package.json")).version, "0.8.0");
	const bridge = require(path.join(shellDir, "bridge.cjs"));
	const { waitForOwnedServer } = require(path.join(asar, "electron", "dev-server-readiness.cjs"));
	const userData = path.join(home, "user-data");
	const stateDir = path.join(home, "transfer");
	const dataDir = path.join(home, "data");
	const marker = path.join(userData, "progress-sync-server.json");
	fs.mkdirSync(userData);
	fs.mkdirSync(stateDir);
	fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({
		schema: 1, repo: "example/progress-smoke", enabled: false, base: null,
		data: dataDir, learning: path.join(home, "learning"),
	}));

	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const nonce = randomUUID();
	const capability = randomBytes(32).toString("hex");
	const child = spawn(process.execPath, [
		...macGuard.flatMap(file => ["--require", file]), "--require", ingress,
		"--import", pathToFileURL(owner).href, entry,
	], {
		cwd: serverDir,
		env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port), LH_DESKTOP_SERVER: "1",
			LH_DESKTOP_API_SECRET: capability, LH_PROGRESS_SYNC_DESKTOP: "1", LH_PROGRESS_SYNC_OWNER: nonce },
		stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
	});
	let diagnostics = "";
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16_000); });
	}
	let exited = false;
	const exit = new Promise(resolve => {
		child.once("exit", (code, signal) => { exited = true; resolve({ code, signal }); });
		child.once("error", error => {
			diagnostics += `\n${error.message}`;
			if (!child.pid) { exited = true; resolve({ code: null, signal: null }); }
		});
	});
	async function graphStatus() {
		const response = await fetch(`${origin}/api/graph`, {
			headers: { "x-learnharness-desktop": capability }, signal: AbortSignal.timeout(5000),
		});
		await response.arrayBuffer();
		return response.status;
	}
	try {
		assert.ok(child.pid, "The packaged Electron server failed to spawn");
		assert.ok(!fs.existsSync(marker), "The temporary profile must start without an owner");
		await new Promise((resolve, reject) => {
			child.send({ type: "lh:progress-sync:go", nonce: randomUUID() }, error => error ? reject(error) : resolve());
		});
		for (let sample = 0; sample < 10; sample++) {
			assert.ok(!exited, "The packaged server exited before go");
			assert.equal(await acceptsConnection(port), false, "The packaged server listened before valid ownership");
			await delay(100);
		}
		await bridge.authorizeServer(userData, {
			pid: child.pid,
			send(message, callback) {
				assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), { schema: 1, pid: child.pid, nonce });
				assert.deepEqual(message, { type: "lh:progress-sync:go", nonce });
				child.send(message, callback);
			},
		}, nonce);
		assert.equal(bridge.checkPriorServer(userData)?.state, "busy", "A live owner must fence a second launch");
		await waitForOwnedServer(origin);
		assert.equal(await graphStatus(), 200, "The admitted standalone server did not serve the graph endpoint");
		assert.equal(await bridge.requestServer(child, "drain"), true, "The packaged server could not prove an IPC drain");
		assert.equal(await graphStatus(), 503, "Drained server still admitted an HTTP request");
		child.disconnect();
		assert.deepEqual(await observeExit(exit, 10_000), { code: 0, signal: null });
		bridge.clearServerOwner(userData, nonce);
		assert.ok(!fs.existsSync(marker), "The exited owner's marker was left behind");
		console.log("[personal-sync] Packaged server held until PID/nonce admission, served HTTP, drained, fenced and exited.");
	} catch (error) {
		if (diagnostics) console.error(diagnostics);
		throw error;
	} finally {
		if (!exited) {
			child.kill("SIGKILL");
			try { await observeExit(exit, 5000); }
			catch (error) {
				console.error("[personal-sync] Cleanup could not observe the server exit", error.message);
				child.stdout.destroy();
				child.stderr.destroy();
				if (child.connected) child.disconnect();
				child.unref();
			}
		}
	}

	const result = await bridge.runWorker({ workerPath, env: process.env, timeoutMs: 15_000 }, {
		mode: "startup", stateDir, dataDir, compatibilityVersion: "0.8.0",
	});
	assert.deepEqual(result, { state: "disabled", pending: false, repository: "example/progress-smoke" });
	console.log("[personal-sync] Packaged worker confirmed disabled sync and exited successfully.");
}

function runPackagedProbe(runtime, resources, arch) {
	assert.ok(runtime && resources && arch, "Usage: node scripts/smoke-personal-sync.mjs <runtime> <resources> <arch>");
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-personal-smoke-"));
	try {
		const env = probeEnv(Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^LH_/i.test(name))), home);
		fs.writeFileSync(env.LH_AUTH_FILE, "{}\n", { mode: 0o600 });
		const result = spawnSync(path.resolve(runtime), [fileURLToPath(import.meta.url), "--probe", path.resolve(resources), home, arch], {
			cwd: home, env: { ...env, GH_CONFIG_DIR: path.join(home, "gh"), ELECTRON_RUN_AS_NODE: "1" },
			encoding: "utf8", timeout: 95_000, maxBuffer: 128 * 1024, windowsHide: true,
		});
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		if (result.error) throw result.error;
		assert.equal(result.status, 0, "The packaged progress sync probe failed");
	} finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
}

try {
	const [command, ...args] = process.argv.slice(2);
	if (command === "--probe") await verifyRuntime(...args);
	else runPackagedProbe(command, ...args);
} catch (error) {
	console.error(`[personal-sync] FAIL: ${formatProbeError(error)}`);
	process.exitCode = 1;
}
