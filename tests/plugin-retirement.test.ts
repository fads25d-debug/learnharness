import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("resume orders the replacement host after the retiring event callback's final write", async () => {
	const directory = mkdtempSync(join(tmpdir(), "lh-host-generation-"));
	const previous = process.env.LH_DATA_DIR;
	process.env.LH_DATA_DIR = directory;
	const { drainProgressActors, resumeProgressActors, enableProgressActorTracking } = await import("../src/agent/progress-actors.ts");
	const { getPluginHost } = await import("../src/server/plugins.ts");
	const { emit } = await import("../src/core/events.ts");
	const code = join(directory, "plugins", "fixture", "dist");
	mkdirSync(code, { recursive: true });
	writeFileSync(join(code, "manifest.json"), JSON.stringify({ apiVersion: 1, id: "fixture", name: "Fixture", version: "1.0.0", minAppVersion: "0.3.0", backend: "backend.cjs" }));
	writeFileSync(join(code, "backend.cjs"), `exports.activate = ctx => ctx.handle("watch", ({ entered, finish }) => {
		ctx.events.on(async event => {
			if (event.type !== "record-changed") return;
			entered();
			await finish;
			require("node:fs").writeFileSync(require("node:path").join(ctx.dataDirectory, "event"), "final");
		});
	});`);
	let entered!: () => void, unblock!: () => void;
	const started = new Promise<void>(r => { entered = r; });
	const finish = new Promise<void>(r => { unblock = r; });
	enableProgressActorTracking();
	try {
		const oldHost = await getPluginHost();
		await oldHost.setCommunityEnabled(true);
		await oldHost.setEnabled("fixture", true);
		await oldHost.call("fixture", "watch", { entered, finish });
		emit("record-changed", { chatId: "fixture" });
		await started;
		assert.equal(await drainProgressActors(10), false);
		resumeProgressActors();
		const replacement = getPluginHost();
		try {
			assert.equal(await Promise.race([replacement.then(() => "replaced"), new Promise(r => setTimeout(() => r("waiting"), 50))]), "waiting");
		} finally { unblock(); }
		assert.notEqual(await replacement, oldHost);
		assert.equal(readFileSync(join(directory, "plugins", "fixture", "data", "event"), "utf8"), "final");
	} finally {
		unblock();
		await drainProgressActors(2000);
		resumeProgressActors();
		if (previous === undefined) delete process.env.LH_DATA_DIR;
		else process.env.LH_DATA_DIR = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});
