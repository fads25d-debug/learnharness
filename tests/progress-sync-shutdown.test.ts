import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installProgressSyncShutdown } from "../src/server/progress-sync-shutdown.ts";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { JobRecord } from "../src/core/contracts/jobs.ts";
import { createPluginWorkerService } from "../src/agent/plugin-workers.ts";
import { createPluginTaskRecordStore } from "../src/store/plugin-task-records.ts";

class ParentChannel extends EventEmitter {
	connected = true;
	channel: object | undefined = {};
	env = { LH_PROGRESS_SYNC_DESKTOP: "1" };
	send = (message: unknown) => this.emit("reply", message);
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(r => { resolve = r; });
	return { promise, resolve };
}

test("the packaged preload binds a real child listener before instrumentation receives parent IPC", { timeout: 10000 }, async t => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const preload = join(root, "electron", "progress-sync-ingress.cjs");
	const child = spawn(process.execPath, ["--require", preload, "--import", "tsx", "-e", `
		const http = require("node:http");
		const { installProgressSyncShutdown } = require("./src/server/progress-sync-shutdown.ts");
		const reserve = require("node:net").createServer();
		reserve.listen(0, "127.0.0.1", () => {
			process.env.PORT = String(reserve.address().port);
			reserve.close(() => {
				const server = http.createServer(async (_req, res) => { res.end("ready"); });
				server.listen(Number(process.env.PORT), "127.0.0.1", () => {
					installProgressSyncShutdown();
					process.send({ port: server.address().port });
				});
			});
		});
	`], { cwd: root, env: { ...process.env, LH_PROGRESS_SYNC_DESKTOP: "1" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
	t.after(() => { child.kill(); });
	const [{ port }] = await once(child, "message");
	const drained = once(child, "message");
	child.send({ type: "lh:progress-sync:drain", id: "real", timeoutMs: 1000 });
	assert.deepEqual((await drained)[0], { type: "lh:progress-sync:drained", id: "real", ok: true });
	assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 503);
	const resumed = once(child, "message");
	child.send({ type: "lh:progress-sync:resume", id: "reopen" });
	await resumed;
	assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "ready");
});

test("standalone HTTP admission fences every method and owns handler cleanup after client disconnect", async t => {
	const load = createRequire(import.meta.url);
	const ingress = load("../electron/progress-sync-ingress.cjs").createProgressIngress();
	const entered = deferred(), finish = deferred();
	let persisted = false;
	const server = http.createServer(async (req, res) => {
		if (req.url === "/write") {
			entered.resolve(); await finish.promise; persisted = true;
		}
		res.end("ready");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as { port: number };
	assert.equal(ingress.bind(server, port), true);
	const parent = new ParentChannel();
	installProgressSyncShutdown(parent, ingress);
	t.after(() => { finish.resolve(); server.closeAllConnections(); server.close(); });
	const base = `http://127.0.0.1:${port}`;
	const client = new AbortController();
	const request = fetch(base + "/write", { method: "POST", signal: client.signal }).catch(() => undefined);
	await entered.promise;
	client.abort(); await request;
	const timeout = once(parent, "reply");
	parent.emit("message", { type: "lh:progress-sync:drain", id: "busy", timeoutMs: 5 });
	assert.equal((await timeout)[0].ok, false);
	for (const method of ["GET", "POST", "DELETE"]) assert.equal((await fetch(base, { method })).status, 503);
	const drained = once(parent, "reply");
	parent.emit("message", { type: "lh:progress-sync:drain", id: "wait", timeoutMs: 1000 });
	finish.resolve();
	assert.equal((await drained)[0].ok, true);
	assert.equal(persisted, true);
	parent.emit("message", { type: "lh:progress-sync:resume", id: "resume" });
	assert.equal(await (await fetch(base)).text(), "ready");
});

test("only the owned IPC child accepts drain and resume, with a bounded nonempty id", async () => {
	const channel = new ParentChannel();
	channel.env.LH_PROGRESS_SYNC_DESKTOP = "0";
	installProgressSyncShutdown(channel);
	assert.equal(channel.listenerCount("message"), 0);
	channel.env.LH_PROGRESS_SYNC_DESKTOP = "1";
	channel.channel = undefined;
	installProgressSyncShutdown(channel);
	assert.equal(channel.listenerCount("message"), 0);
	channel.channel = {};
	installProgressSyncShutdown(channel);
	installProgressSyncShutdown(channel);
	assert.equal(channel.listenerCount("message"), 1);
	const replies: unknown[] = [];
	channel.on("reply", m => replies.push(m));
	for (const value of [null, [], {}, { type: "other", id: "valid" }, { type: "lh:progress-sync:drain" },
		{ type: "lh:progress-sync:drain", id: "a".repeat(513) }, { type: "lh:progress-sync:resume", id: "" }])
		channel.emit("message", value);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(replies, []);
	const unavailable = once(channel, "reply");
	channel.emit("message", { type: "lh:progress-sync:drain", id: "missing-ingress" });
	assert.equal((await unavailable)[0].ok, false);
	channel.emit("message", { type: "lh:progress-sync:resume", id: "reset" });
});

test("a read-only event stream closes on drain and cannot block a checkpoint", async t => {
	const load = createRequire(import.meta.url);
	const ingress = load("../electron/progress-sync-ingress.cjs").createProgressIngress();
	const server = http.createServer(async (_req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(": hello\n\n");
		await once(res, "close");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as { port: number };
	assert.equal(ingress.bind(server, port), true);
	const parent = new ParentChannel();
	installProgressSyncShutdown(parent, ingress);
	t.after(() => {
		parent.emit("message", { type: "lh:progress-sync:resume", id: "reset" });
		server.closeAllConnections(); server.close();
	});
	const stream = await fetch(`http://127.0.0.1:${port}/api/events`);
	const done = once(parent, "reply");
	parent.emit("message", { type: "lh:progress-sync:drain", id: "sse", timeoutMs: 1000 });
	assert.equal((await done)[0].ok, true);
	await assert.rejects(stream.text());
});

test("drain fences new workers and waits for final persistence after visible cancellation; timeout can resume", async t => {
	const channel = new ParentChannel();
	installProgressSyncShutdown(channel, { attach: () => true, ready: () => true });
	const directory = mkdtempSync(join(tmpdir(), "lh-drain-"));
	const store = createPluginTaskRecordStore(join(directory, "tasks"));
	const entered = deferred();
	const finish = deferred();
	const cleanup = join(directory, "last-write");
	const workers = createPluginWorkerService({ store, async engineFor() {
		entered.resolve();
		await finish.promise;
		writeFileSync(cleanup, "saved");
		throw new Error("test provider shutdown");
	} });
	t.after(async () => {
		finish.resolve();
		channel.emit("message", { type: "lh:progress-sync:resume", id: "cleanup" });
		await workers.dispose();
		rmSync(directory, { recursive: true, force: true });
	});
	const start = (requestId: string) => workers.start("worker", { requestId, input: {}, prompt: "test",
		model: { provider: "fixture", id: "offline" }, purpose: "background" });
	workers.register({ id: "worker", instructions: "test", resultSchema: Type.Unknown() });
	const job = start("first");
	await entered.promise;
	const timedOut = once(channel, "reply");
	channel.emit("message", { type: "lh:progress-sync:drain", id: "short", timeoutMs: 5 });
	assert.ok(["interrupted", "cancelled"].includes(workers.get(job.id).status), "terminal status is immediate");
	assert.throws(() => start("late"), /shutting down|draining/i);
	assert.equal(store.list().length, 1);
	const [failure] = await timedOut;
	assert.equal(failure.ok, false);
	assert.equal(failure.id, "short");
	assert.throws(() => start("still-fenced"), /shutting down|draining/i);
	const drained = once(channel, "reply");
	channel.emit("message", { type: "lh:progress-sync:drain", id: "long", timeoutMs: 1000 });
	finish.resolve();
	assert.deepEqual((await drained)[0], { type: "lh:progress-sync:drained", id: "long", ok: true });
	assert.equal(readFileSync(cleanup, "utf8"), "saved");
	const resumed = once(channel, "reply");
	channel.emit("message", { type: "lh:progress-sync:resume", id: "resume" });
	assert.deepEqual((await resumed)[0], { type: "lh:progress-sync:resumed", id: "resume", ok: true });
	assert.equal(start("after-resume").status, "queued");
});

test("turn preparation stays owned through abort and cannot admit a successor before resume", async t => {
	installProgressSyncShutdown(new ParentChannel());
	const { claimPreparingTurn } = await import("../src/server/turn-preparation.ts");
	const { drainProgressActors, resumeProgressActors } = await import("../src/agent/progress-actors.ts");
	const turn = claimPreparingTurn("drain-preparation");
	assert.ok(turn);
	t.after(() => { turn.finish(); resumeProgressActors(); });
	const drained = drainProgressActors(5);
	assert.equal(turn.signal.aborted, true);
	assert.equal(claimPreparingTurn("late-preparation"), null);
	assert.equal(await drained, false);
	turn.finish();
	assert.equal(await drainProgressActors(100), true);
});

test("a builtin job losing its abort registration still owns its final usage write", async t => {
	installProgressSyncShutdown(new ParentChannel());
	const { createJobRunner } = await import("../src/agent/subagents/runner.ts");
	const { isJobLive } = await import("../src/agent/subagents/aborts.ts");
	const { drainProgressActors, resumeProgressActors } = await import("../src/agent/progress-actors.ts");
	const entered = deferred();
	const finish = deferred();
	const model = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	model.setResponses([fauxAssistantMessage([fauxToolCall("web_search", { query: "fixture" })], { stopReason: "toolUse" })]);
	let record: JobRecord = { id: "job", kind: "research", chatId: "chat", toolCallId: "call",
		status: "running", activity: "queued", createdAt: "", updatedAt: "" };
	let finalUsageWritten = false;
	const runner = createJobRunner({
		chatStore: {
			getChat: () => ({ id: "chat", title: "fixture", messages: [], createdAt: "", updatedAt: "" }),
			saveImageSnapshot: () => assert.fail("research job cannot save a picture"),
		},
		jobStore: {
			getJob: () => record,
			updateJob(_id, patch) {
				if (record.status === "error" && patch.usage) finalUsageWritten = true;
				return record = { ...record, ...patch };
			},
		},
		engineFor: () => ({ model: model.getModel(), streamFn: model.streamSimple }),
		searchProvider: () => ({ id: "tavily", async search() { entered.resolve(); await finish.promise; return []; } }),
		deliver: async () => {},
	});
	const job = runner.runJob(record.id, { question: "fixture" });
	t.after(async () => { finish.resolve(); await job; resumeProgressActors(); });
	await entered.promise;
	assert.equal(isJobLive(record.id), true);
	const drained = drainProgressActors(5);
	assert.equal(isJobLive(record.id), false);
	assert.equal(await drained, false);
	assert.equal(finalUsageWritten, false);
	const settled = drainProgressActors(1000);
	finish.resolve();
	assert.equal(await settled, true);
	assert.equal(finalUsageWritten, true);
	assert.deepEqual(record.delivery, { kind: "failure", status: "pending" });
});

test("drain stops notes preflight, waits for its cleanup and rejects a late import before placement", async t => {
	installProgressSyncShutdown(new ParentChannel());
	const { createExtractionPipeline } = await import("../src/agent/subagents/extraction.ts");
	const { drainProgressActors, resumeProgressActors } = await import("../src/agent/progress-actors.ts");
	const pending = deferred();
	const deps = { prepareStages: () => pending.promise };
	const pipeline = createExtractionPipeline(deps as Parameters<typeof createExtractionPipeline>[0]);
	const notes = { filePath: "fixture.md", text: "example" };
	t.after(() => { pending.resolve(); resumeProgressActors(); });
	const importing = pipeline.importNotes(notes);
	const drained = drainProgressActors(5);
	const status = await drained;
	assert.equal(status, false);
	await assert.rejects(pipeline.importNotes({ ...notes, filePath: "second.md" }), /shutting down/i);
	pending.resolve();
	await assert.rejects(importing, /cancelled/i);
	assert.equal(await drainProgressActors(100), true);
});
