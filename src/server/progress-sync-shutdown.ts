import { acquireProgressActor, drainProgressActors, enableProgressActorTracking, resumeProgressActors } from "../agent/progress-actors.ts";

interface ParentChannel {
	env: Record<string, string | undefined>;
	connected: boolean;
	channel?: object | null;
	send?: (message: object, callback: (error: Error | null) => void) => unknown;
	on(event: "message", listener: (message: unknown) => void): unknown;
}

interface ProgressIngress {
	attach(admit: typeof acquireProgressActor): boolean;
	ready(): boolean;
}
const globals = globalThis as typeof globalThis & { __lhProgressChannels?: WeakSet<ParentChannel>; __lhProgressIngress?: ProgressIngress;
	__lhProgressOwner?: {onLost(callback: () => void): void} };
export function installProgressSyncShutdown(parent: ParentChannel = process, ingress = globals.__lhProgressIngress): void {
	const owner = parent === process ? globals.__lhProgressOwner : undefined;
	if (parent.env.LH_PROGRESS_SYNC_DESKTOP !== "1" || (!owner && (!parent.connected || !parent.channel || !parent.send))) return;
	const installed = globals.__lhProgressChannels ??= new WeakSet();
	if (installed.has(parent)) return;
	enableProgressActorTracking();
	const attached = ingress?.attach(acquireProgressActor);
	installed.add(parent);
	owner?.onLost(() => {
		// A disconnected GUI cannot acknowledge or supervise shutdown. Preserve
		// the PID barrier until the same ingress and actor drain is complete.
		const settle = async () => {
			const bound = ingress?.attach(acquireProgressActor);
			if (await drainProgressActors(30000) && bound && ingress?.ready()) process.exit(0);
			setTimeout(() => { void settle(); }, 1000);
		};
		void settle();
	});
	let resumeGeneration = 0;
	const reply = (message: object) => {
		if (parent.connected) parent.send?.(message, () => { /* parent may already have exited */ });
	};
	parent.on("message", (value: unknown) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		const { id, type, timeoutMs } = value as Record<string, unknown>;
		if (typeof id !== "string" || id.length > 128 || !id.trim()) return;
		if (type === "lh:progress-sync:resume") {
			resumeGeneration++;
			resumeProgressActors();
			reply({ type: "lh:progress-sync:resumed", id, ok: true });
		} else if (type === "lh:progress-sync:drain") {
			const timeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
				? Math.min(30000, Math.max(0, Math.floor(timeoutMs))) : 20000;
			const generation = resumeGeneration;
			void drainProgressActors(timeout).then(settled => {
				const ok = settled && generation === resumeGeneration && !!attached && !!ingress?.ready();
				reply({ type: "lh:progress-sync:drained", id, ok,
					...(ok ? {} : { error: "Could not settle learning activity before shutdown." }) });
			});
		}
	});
}
