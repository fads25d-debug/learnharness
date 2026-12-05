/** Next builds entry points separately. The desktop IPC handler and every
 * writer must see the same process-wide admission and settlement state. */
interface ActorState {
	enabled: boolean;
	draining: boolean;
	actors: Set<() => void>;
	waiters: Set<(settled: boolean) => void>;
}
const globals = globalThis as typeof globalThis & { __lhProgressActors?: ActorState };
const state: ActorState = globals.__lhProgressActors ??= { enabled: false, draining: false, actors: new Set(), waiters: new Set() };
const noTracking = () => {};
export function enableProgressActorTracking(): void { state.enabled = true; }
export const drainingMessage = "The learning server is shutting down.";
export function progressDraining(): boolean { return state.draining; }

/** Acquire before accepting work. Release only after the actual async owner
 * finishes its final writes, even if cancellation already hid it in the UI. */
export function acquireProgressActor(cancel: () => void): (() => void) | undefined {
	if (state.draining) return;
	if (!state.enabled) return noTracking;
	const actor = () => cancel();
	state.actors.add(actor);
	return () => {
		if (state.actors.delete(actor) && state.actors.size === 0)
			for (const complete of state.waiters) complete(true);
	};
}

export async function drainProgressActors(timeoutMs: number): Promise<boolean> {
	state.draining = true;
	let failed = false;
	for (const cancel of [...state.actors]) {
		try { cancel(); } catch { failed = true; }
	}
	if (failed) return false;
	if (state.actors.size === 0) return true;
	return new Promise(resolve => {
		const complete = (settled: boolean) => {
			clearTimeout(timer);
			state.waiters.delete(complete);
			resolve(settled);
		};
		const timer = setTimeout(() => complete(false), timeoutMs);
		state.waiters.add(complete);
	});
}

export function resumeProgressActors(): void {
	state.draining = false;
	for (const complete of state.waiters) complete(false);
}
