import {runOperation, runRetryDaemon, setSyncEnabled} from './engine.mjs';

const WORKER_ERROR = 'The progress sync worker could not finish the local operation.';

if (typeof process.send === 'function') {
  process.once('message', async request => {
    const id = request?.id;
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
      process.disconnect?.();
      return;
    }
    let response;
    try {
      const op = request.operation;
      const result = op?.mode === 'configure'
        ? setSyncEnabled(op.stateDir, op.enabled, op.dataDir)
        : await runOperation(op);
      response = {id, result};
    } catch {
      response = {id, error: WORKER_ERROR};
    }
    if (process.connected) process.send(response, () => {
      if (process.connected) process.disconnect();
    });
  });
} else {
  const [mode, stateDir, ...extra] = process.argv.slice(2);
  if (mode === '--daemon' && stateDir && extra.length === 0) {
    try {
      await runRetryDaemon({
        stateDir,
        gitPath: process.env.LEARNHARNESS_SYNC_GIT_PATH || undefined,
        ghPath: process.env.LEARNHARNESS_SYNC_GH_PATH || undefined,
      });
    } catch {
      process.exitCode = 1;
    }
  } else {
    process.exitCode = 1;
  }
}
