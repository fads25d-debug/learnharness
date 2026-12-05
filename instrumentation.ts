/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		let releaseInitialization: (() => void) | undefined;
		const owned = (globalThis as typeof globalThis & { __lhProgressOwner?: unknown }).__lhProgressOwner;
		if (process.env.LH_PROGRESS_SYNC_DESKTOP === "1" && ((process.send && process.channel) || owned)) {
			const { installProgressSyncShutdown } = await import("./src/server/progress-sync-shutdown.ts");
			installProgressSyncShutdown();
			const { acquireProgressActor } = await import("./src/agent/progress-actors.ts");
			releaseInitialization = acquireProgressActor(() => {});
			if (!releaseInitialization) return;
		}
		try {
			const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
			initializeModelCatalog();
			const { initializePlugins } = await import("./src/server/plugins.ts");
			try { await initializePlugins(); }
			catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
		} finally { releaseInitialization?.(); }
	}
}
