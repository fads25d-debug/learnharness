const {setTimeout: delay} = require('node:timers/promises');

function createController(ports, {retryMs = 1000} = {}) {
  const interruption = new AbortController();
  let launching;
  let quitting;
  let started = false;

  // A busy operation may be a legacy restore. Only the lock holder knows
  // whether the profile is safe. Retry without taking ownership of its process.
  async function operation(mode, extra = {}, signal, waitMode = mode) {
    const notice = new AbortController();
    let shown = false;
    let cancelled = false;
    try {
      while (!signal?.aborted) {
        const result = await ports.operation(mode, extra);
        if (result.state !== 'busy') {
          if (!cancelled) return result;
          await handoff(result);
          return null;
        }
        if (!shown) {
          shown = true;
          ports.busyNotice({mode:waitMode, signal:notice.signal, cancel: () => { cancelled = true; notice.abort(); }});
        }
        if (cancelled) return null;
        const waiting = signal ? AbortSignal.any([signal, notice.signal]) : notice.signal;
        await delay(retryMs, undefined, {signal:waiting}).catch(() => {});
        if (cancelled) return null;
      }
      return null;
    } finally { notice.abort(); }
  }

  async function handoff(result, recoveredQueue = false) {
    if ((result.state === 'offline' || recoveredQueue) && result.pending) {
      try { await ports.daemon(); }
      catch { await ports.notify('The snapshot is saved locally. Background delivery could not start. Retry from Sync or reopen the app.'); }
    }
  }

  async function recoverLocal(signal, waitMode) {
    const result = await operation('startup', {recoverOnly:true}, signal, waitMode);
    if (!result) return null;
    if (!['synced','disabled'].includes(result.state) || ports.markers()) {
      throw Error(result.message || 'The local profile could not be verified. Inspect the sync configuration and restore backups before reopening LearnHarness.');
    }
    return result;
  }

  async function launch() {
    let result;
    try { result = await operation('startup', {}, interruption.signal); }
    catch { result = {state:'interrupted', pending:false}; }
    if (!result || interruption.signal.aborted) return false;
    // A worker can die during restore or before committing its baseline.
    // Recovery also differentiates an ordinary remote conflict from unsafe local state.
    if (!['synced','disabled','offline'].includes(result.state) || ports.markers()) {
      let recovered;
      try { recovered = await recoverLocal(interruption.signal, 'startup'); }
      catch (error) {
        if (!interruption.signal.aborted) await ports.notify(error.message);
        return false;
      }
      if (!recovered || interruption.signal.aborted) return false;
      if (result.state === 'interrupted' && recovered.state === 'synced') await handoff(recovered, true);
      ports.report?.(result.message || 'The cloud copy could not be checked. The local profile has been verified.');
    } else if (result.state === 'offline') {
      ports.report?.(result.message || 'Offline. LearnHarness will open the local profile.');
    }
    await handoff(result);
    if (interruption.signal.aborted) return false;
    try { await ports.startServer(interruption.signal); }
    catch {
      if (!interruption.signal.aborted) await ports.notify('The learning server did not become ready. LearnHarness will close and keep your local files.');
      return false;
    }
    if (interruption.signal.aborted) return false;
    started = true;
    return true;
  }

  async function drainPartialStart(child = ports.child()) {
    if (!child) return false;
    try {
      if (await ports.drain(child)) {
        await ports.stop(child);
        return true;
      }
    } catch { /* The owning GUI may disappear before the server becomes ready. */ }
    // Unknown or unfinished writers keep their PID barrier. The server's
    // disconnect hook fences and joins them, including late instrumentation.
    if (ports.child() === child) ports.releaseStartingServer(child);
    return false;
  }

  async function verifyRestart() {
    for (;;) {
      let detail = 'Learning is still stopped. The newest checkpoint is unconfirmed.';
      try { if (await recoverLocal(undefined, 'recovery')) return true; }
      catch (error) { detail = error.message; }
      if (await ports.failure('recovery', detail) === 'quit') return false;
    }
  }

  async function shutdown() {
    if (launching && !started) {
      interruption.abort();
      await launching.catch(() => {});
    }
    if (!started) {
      await drainPartialStart();
      return true;
    }
    let stopped = false;
    let drainedChild;
    for (;;) {
      let phase = 'drain';
      try {
        if (!stopped) {
          const child = drainedChild ?? ports.child();
          if (!child) {
            await ports.notify('The learning server exited before it could drain. Local files will be checked on the next launch.');
            return true;
          }
          if (!drainedChild && !await ports.drain(child)) throw Error('The server still has unfinished learning activity.');
          drainedChild = child;
          phase = 'stop';
          await ports.stop(child);
          stopped = true;
        }
        phase = 'checkpoint';
        const result = await operation('checkpoint');
        if (result && ['synced','offline','disabled'].includes(result.state)) {
          await handoff(result);
          return true;
        }
        if (result) throw Error(result.message || 'The newest checkpoint could not be confirmed.');
      } catch (error) {
        const choice = await ports.failure(phase, error.message);
        if (choice === 'retry') continue;
        if (choice === 'quit' && (stopped || phase === 'stop')) return true;
      }

      // Reusing a closed server's ChatGPT or subscriptions instance breaks
      // authentication. startServer owns a new set of services for every child.
      const current = ports.child();
      if (stopped || !current) {
        if (!await verifyRestart()) return true;
        let replacement;
        try { await ports.startServer(undefined, child => { replacement = child; }); }
        catch {
          await ports.notify('Learning could not reopen. Your local files remain available.');
          replacement ??= ports.child();
          if (replacement && !await drainPartialStart(replacement)) return true;
          // Retry capture only if the original writer also drained and exited.
          if (!stopped) return true;
          continue;
        }
      } else if (!await ports.resume(current)) {
        await ports.notify('The server could not reopen learning activity. Retry shutdown to settle it safely.');
        continue;
      }
      ports.restoreWindow(stopped);
      return false;
    }
  }
  return {
    start() { return launching ??= launch(); },
    quit() { return quitting ??= shutdown().finally(() => { quitting = undefined; }); },
    get quitting() { return !!quitting; },
  };
}

module.exports = {createController};
