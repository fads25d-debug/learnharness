// Owned standalone server preload. The main process may disappear between
// spawn and recording the PID. Never enter Next without its matching go.
import {isMainThread} from 'node:worker_threads';

if (isMainThread && process.env.LH_PROGRESS_SYNC_DESKTOP === '1' && process.env.LH_PROGRESS_SYNC_OWNER) {
  const nonce = process.env.LH_PROGRESS_SYNC_OWNER;
  if (!nonce || !process.connected || !process.channel) process.exit(0);
  let admitted = false;
  let lost = false;
  let onLost;
  process.once('disconnect', () => {
    lost = true;
    if (!admitted) process.exit(0);
    onLost?.();
  });
  await new Promise(resolve => {
    function receive(message) {
      if (message?.type !== 'lh:progress-sync:go' || message.nonce !== nonce) return;
      admitted = true;
      process.off('message', receive);
      resolve();
    }
    process.on('message', receive);
  });
  delete process.env.LH_PROGRESS_SYNC_OWNER;
  // Install even if the disconnect occurred after go but before Next loaded
  // its instrumented actors. The PID remains protected during that interval.
  globalThis.__lhProgressOwner = {onLost(callback) {
    onLost = callback;
    if (lost || !process.connected) callback();
  }};
}
