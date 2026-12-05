import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {
  assertRemoteHead, atomic, capture, checkAppVersion, checkedDirectory, checkedRoots, checkTransfer, closeCheckout, credential,
  githubRequest, hasLocal, isNetworkError, openCheckout, parseRepo, publish, readSnapshot, recover,
  restore, syncDirectory, TransferFailure, verifyPrivate, writeSnapshot,
} from './transfer.mjs';

const BASE = /^[a-f0-9]{64}$/;
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const APP_VERSION = /^\d+\.\d+\.\d+$/;
const OFFLINE = 'Network unavailable. Sync will retry automatically.';
const CONFLICT = 'The machines have different progress. Local data and pending snapshots were kept.';
const JUST_BUSY = 'Another progress sync operation is running.';
export const DAEMON_TRANSFER_BUDGET_MS = 15 * 60_000;

function stateFiles(stateDir) {
  const root = path.resolve(stateDir);
  return {
    root,
    config: path.join(root, 'config.json'),
    operationLock: path.join(root, 'operation.lock'),
    daemonLock: path.join(root, 'retry-daemon.lock'),
    queue: path.join(root, 'outbox.json'),
    snapshots: path.join(root, 'outbox'),
    lastResult: path.join(root, 'last-result.json'),
    restoreMarker: path.join(root, 'pending-restore.json'),
    restoreIntent: path.join(root, 'restore-intent.json'),
    sourceRoots: path.join(root, 'source-roots.json'),
  };
}

function stats(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function requireDirectory(directory) {
  const info = stats(directory);
  if (info && !info.isDirectory()) throw Error('Expected local sync state directory');
  if (!info) fs.mkdirSync(directory, {mode: 0o700, recursive: true});
}

function readRecord(file) {
  const info = stats(file);
  if (!info) return null;
  if (!info.isFile()) throw Error('Expected regular sync state file');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeRecord(file, record) {
  atomic(file, JSON.stringify(record) + '\n');
}

function deleteRecord(file) {
  fs.rmSync(file, {force: true});
  syncDirectory(path.dirname(file));
}

function readOwner(file) {
  try {
    const owner = readRecord(file);
    if (owner?.schema === 1 && Number.isSafeInteger(owner.pid) &&
        owner.pid > 0 && UUID.test(owner.token)) return owner;
  } catch {
    // An older transfer client uses an ownerless directory at operation.lock.
    // Unidentified owners are kept so both versions share the same exclusion boundary.
  }
  return null;
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function acquireLease(file) {
  const root = path.dirname(file);
  const token = randomUUID();
  const source = path.join(root, 'lease-' + token + '.tmp');
  fs.writeFileSync(source, JSON.stringify({schema: 1, pid: process.pid, token}), {
    mode: 0o600, flag: 'wx',
  });
  const link = () => {
    try { fs.linkSync(source, file); return true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; return false; }
  };
  function release() {
    if (readOwner(file)?.token === token) fs.unlinkSync(file);
  }
  try {
    if (link()) return release;
    const owner = readOwner(file);
    if (!owner || processAlive(owner.pid)) return null;

    // Only one contender may remove this owner's stale lease. Every replacement has a new token.
    const reap = acquireLease(path.join(root, 'reap-' + owner.token + '.lock'));
    if (!reap) return null;
    try {
      if (readOwner(file)?.token === owner.token) fs.unlinkSync(file);
      return link() ? release : null;
    } finally { reap(); }
  } finally { fs.rmSync(source, {force: true}); }
}

function readConfig(files) {
  const config = readRecord(files.config);
  if (!config) return null;
  if (config.schema !== 1 || !(config.base === null || BASE.test(config.base)) ||
      ![config.data, config.learning].every(value => typeof value === 'string' && path.isAbsolute(value))) {
    throw Error('Invalid machine configuration');
  }
  return {...config, repo: parseRepo(config.repo)};
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function rootsFor(files, config, options) {
  const {dataDir, compatibilityVersion = '0.8.0'} = options;
  if (!dataDir || path.relative(dataDir, config.data) !== '' || !APP_VERSION.test(compatibilityVersion)) {
    throw new TransferFailure('blocked', 'The sync configuration does not match the desktop data directory or version.');
  }
  const paths = [files.root, config.data, config.learning];
  if (paths.some((left, index) => paths.some((right, other) => index !== other && isWithin(left, right)))) {
    throw new TransferFailure('blocked', 'The sync state, desktop data and learning directories must be separate.');
  }
  return {state: files.root, data: config.data, learning: config.learning, appVersion: compatibilityVersion};
}

function saveBase(files, config, digest) {
  if (config.base === digest) return;
  const current = readConfig(files);
  if (!current || config.repo !== current.repo || config.base !== current.base ||
      config.data !== current.data || config.learning !== current.learning) {
    throw new TransferFailure('conflict', 'The machine sync configuration changed during the operation.');
  }
  writeRecord(files.config, {...current, base: digest});
  config.base = digest;
}

function readQueue(files) {
  const record = readRecord(files.queue);
  if (!record) return [];
  if (record.schema !== 1 || !Array.isArray(record.entries) || !record.entries.every((entry, index) =>
    UUID.test(entry?.id) && BASE.test(entry.digest) && APP_VERSION.test(entry.appVersion) &&
    (entry.base === null || BASE.test(entry.base)) && parseRepo(entry.repository) === entry.repository &&
    (entry.acknowledgedHead === undefined || (index === 0 && typeof entry.acknowledgedHead === 'string' &&
      GIT_OBJECT_ID.test(entry.acknowledgedHead))) &&
    (index === 0 || (record.entries[index - 1].digest === entry.base &&
      record.entries[index - 1].repository === entry.repository)))) {
    throw Error('Invalid pending snapshot catalog');
  }
  return record.entries;
}

function validateQueueBaseline(queue, config) {
  const first = queue[0];
  if (first && (first.repository !== config.repo || (first.base !== config.base && first.digest !== config.base))) {
    throw new TransferFailure('conflict', 'The pending snapshots are tied to a different repository or baseline.');
  }
}

function enqueue(files, config, queue, snapshot) {
  const id = randomUUID();
  requireDirectory(files.snapshots);
  const folder = path.join(files.snapshots, id);
  fs.mkdirSync(folder, {mode: 0o700});
  writeSnapshot(folder, snapshot, {durable: true});
  syncDirectory(files.snapshots);
  const entry = {
    id, repository: config.repo, base: queue.at(-1)?.digest ?? config.base,
    digest: snapshot.digest, appVersion: snapshot.appVersion,
  };
  // The catalog is published only after the immutable snapshot is complete.
  writeRecord(files.queue, {schema: 1, entries: [...queue, entry]});
  queue.push(entry);
}

function dropAcknowledged(files, queue) {
  const [delivered, ...remaining] = queue;
  if (remaining.length) writeRecord(files.queue, {schema: 1, entries: remaining});
  else deleteRecord(files.queue);
  queue.shift();
  // A crash before cleanup leaves only an unreferenced local snapshot, never a lost entry.
  const folder = path.join(files.snapshots, delivered.id);
  try {
    if (stats(folder)?.isDirectory()) fs.rmSync(folder, {recursive: true, force: true});
  } catch { /* The catalog has already recorded delivery. */ }
}

function recoverRestore(files, config, roots) {
  const marker = stats(files.restoreMarker);
  if (marker) {
    if (!marker.isFile()) throw Error('Expected regular restore marker');
    recover(roots);
    deleteRecord(files.restoreIntent);
    return;
  }
  const intent = readRecord(files.restoreIntent);
  if (!intent) return;
  if (intent.schema !== 1 || intent.repository !== config.repo || !BASE.test(intent.from) || !BASE.test(intent.to) ||
      !(intent.base === null || BASE.test(intent.base))) {
    throw Error('Invalid restore recovery state');
  }
  const digest = capture(roots).digest;
  if (digest === intent.to) {
    if (config.base !== intent.base && config.base !== intent.to) throw Error('Restore baseline changed');
    saveBase(files, config, digest);
  } else if (digest !== intent.from) {
    throw Error('Cannot reconcile interrupted restore');
  }
  deleteRecord(files.restoreIntent);
}

function stableCapture(roots) {
  const snapshot = capture(roots);
  if (capture(roots).digest !== snapshot.digest) {
    throw new TransferFailure('blocked', 'Local data changed during snapshot capture. Close the other LearnHarness process.');
  }
  return snapshot;
}

// Under the same operation lease as the outbox. Remember disappearance even
// when sync is paused or local-only recovery will allow the app to recreate a folder.
function observeSources(files, roots, established) {
  checkedRoots(roots);
  const saved = readRecord(files.sourceRoots);
  const record = {schema: 1};
  const absent = [];
  for (const name of ['data', 'learning']) {
    if (saved && (saved.schema !== 1 || !['optional', 'present', 'missing'].includes(saved[name]))) {
      throw Error('Invalid source directory record');
    }
    const present = Boolean(stats(roots[name]));
    if (!present) absent.push(name);
    // Older configured machines have only a digest. Treat both sources as
    // required until we can verify them. New machines may lack either root.
    const previous = saved?.[name] ?? (established ? 'present' : 'optional');
    if (established && (previous === 'missing' || (!present && previous === 'present'))) record[name] = 'missing';
    else record[name] = present ? 'present' : 'optional';
  }
  if (!saved || saved.data !== record.data || saved.learning !== record.learning) writeRecord(files.sourceRoots, record);
  return {record, absent};
}

function requireSources(files, observation, expected, verifiedDigest) {
  const {record, absent} = observation;
  const missing = ['data', 'learning'].filter(name => record[name] === 'missing');
  if (!missing.length) return;
  if (missing.some(name => absent.includes(name)) || (verifiedDigest && verifiedDigest !== expected)) {
    throw new TransferFailure('blocked', 'A synchronized source directory became unavailable (' + missing.join(', ') +
      '). Preserve new local work, reconnect or restore the last checkpoint, then reopen LearnHarness.');
  }
  if (verifiedDigest === expected) {
    for (const name of missing) record[name] = 'present';
    writeRecord(files.sourceRoots, record);
  }
}

function checkDirection(direction, base, local, remote, localExists) {
  try { checkTransfer(direction, base, local, remote, localExists); }
  catch { throw new TransferFailure('conflict', CONFLICT); }
}

function checkVersion(direction, local, remote) {
  try { checkAppVersion(direction, local, remote); }
  catch { throw new TransferFailure('blocked', 'The remote snapshot uses an incompatible LearnHarness data version.'); }
}

async function connect({repository, gitPath, ghPath, remaining}) {
  const shortRequestBudget = () => Math.min(remaining(), 15_000);
  const token = credential({gitPath, ghPath, remaining: shortRequestBudget});
  const verify = () => verifyPrivate(repository, {
    token, request: (url, key) => githubRequest(url, key, {timeout: shortRequestBudget()}),
  });
  const identity = await verify();
  return {
    token,
    remote: 'https://github.com/' + repository + '.git',
    verifyAgain: async () => {
      const current = await verify();
      if (current.id !== identity.id) {
        throw new TransferFailure('blocked', 'The GitHub repository changed identity during sync.');
      }
    },
  };
}

async function flushQueue(files, config, queue, checkout, gitOptions, verifyAgain) {
  let remote = readSnapshot(checkout);
  while (queue.length) {
    const entry = queue[0];
    validateQueueBaseline(queue, config);
    if (!entry.acknowledgedHead) {
      if (config.base === entry.digest && remote?.digest !== entry.digest) {
        throw new TransferFailure('conflict', CONFLICT);
      }
      requireDirectory(files.snapshots);
      const folder = path.join(files.snapshots, entry.id);
      if (!stats(folder)?.isDirectory()) throw Error('Queued snapshot directory missing');
      const snapshot = readSnapshot(folder);
      if (snapshot?.digest !== entry.digest || snapshot.appVersion !== entry.appVersion) {
        throw Error('Queued snapshot does not match its catalog entry');
      }
      if (!remote && entry.base !== null) throw new TransferFailure('conflict', CONFLICT);
      checkDirection('push', entry.base, snapshot.digest, remote?.digest ?? null, true);
      checkVersion('push', snapshot.appVersion, remote?.appVersion);
      let head;
      if (remote?.digest !== snapshot.digest || (remote.appVersion && remote.appVersion !== snapshot.appVersion)) {
        writeSnapshot(checkout, snapshot);
        await verifyAgain?.();
        head = publish(checkout, gitOptions);
        remote = snapshot;
      } else {
        head = assertRemoteHead(checkout, gitOptions);
      }
      if (!GIT_OBJECT_ID.test(head)) throw Error('Could not confirm remote snapshot');
      // Record the delivery before updating the baseline so a restart can distinguish
      // an acknowledged snapshot from an older or externally edited configuration.
      entry.acknowledgedHead = head;
      writeRecord(files.queue, {schema: 1, entries: queue});
    } else if (!remote) {
      throw new TransferFailure('conflict', CONFLICT);
    }
    saveBase(files, config, entry.digest);
    dropAcknowledged(files, queue);
  }
  return remote;
}

async function sync(files, config, queue, options, dependencies, daemon) {
  const {mode, networkTimeoutMs = 25_000} = options;
  let roots;
  let local;
  let localExists;
  if (mode !== 'retry') {
    roots = rootsFor(files, config, options);
    recoverRestore(files, config, roots);
    const expected = queue.at(-1)?.digest ?? config.base;
    const observation = observeSources(files, roots, expected);
    if (config.enabled === false) return 'disabled';
    if (queue[0] && queue[0].repository !== config.repo) validateQueueBaseline(queue, config);
    requireSources(files, observation, expected);
    local = stableCapture(roots);
    requireSources(files, observeSources(files, roots, expected), expected, local.digest);
    localExists = hasLocal(local);
    if (expected === null ? localExists : local.digest !== expected) enqueue(files, config, queue, local);
  }
  if (config.enabled === false) return 'disabled';
  if (mode !== 'startup' && !queue.length) return 'synced';
  validateQueueBaseline(queue, config);

  const budget = daemon ? DAEMON_TRANSFER_BUDGET_MS : Math.min(120_000, Math.max(1, networkTimeoutMs));
  const deadline = performance.now() + (Number.isFinite(budget) ? budget : 25_000);
  function remaining() {
    const left = deadline - performance.now();
    if (left <= 0) throw new TransferFailure('offline', OFFLINE);
    return Math.ceil(left);
  }
  const gitPath = options.gitPath ?? config.gitPath;
  const ghPath = options.ghPath ?? config.ghPath;
  const connection = await (dependencies.connect ?? connect)({repository: config.repo, gitPath, ghPath, remaining});
  const gitOptions = {gitPath, token: connection.token, remaining, stopOnLowSpeed: daemon};
  const checkout = openCheckout(connection.remote, gitOptions);
  try {
    const remote = await flushQueue(files, config, queue, checkout, gitOptions, connection.verifyAgain);
    if (mode !== 'startup') return 'synced';
    if (!remote) {
      if (config.base !== null) throw new TransferFailure('conflict', CONFLICT);
      return 'synced';
    }
    checkVersion('pull', roots.appVersion, remote.appVersion);
    checkDirection('pull', config.base, local.digest, remote.digest, localExists);
    assertRemoteHead(checkout, gitOptions);
    if (capture(roots).digest !== local.digest) {
      throw new TransferFailure('conflict', 'Local data changed during sync and was kept.');
    }
    if (local.digest !== remote.digest) {
      writeRecord(files.restoreIntent, {
        schema: 1, repository: config.repo, base: config.base, from: local.digest, to: remote.digest,
      });
      restore(remote, roots, {beforeCommit() {
        if (capture(roots).digest !== remote.digest) throw Error('Restored data verification failed');
        observeSources(files, roots, config.base);
      }});
      saveBase(files, config, remote.digest);
      deleteRecord(files.restoreIntent);
    } else {
      saveBase(files, config, remote.digest);
    }
    return 'synced';
  } finally { closeCheckout(checkout); }
}

async function operate(options, dependencies, {daemon = false, onSettled} = {}) {
  let files;
  let config;
  let release;
  let state;
  let message;
  try {
    if (!['startup', 'checkpoint', 'retry'].includes(options.mode) ||
        typeof options.stateDir !== 'string' || !path.isAbsolute(options.stateDir) ||
        (options.recoverOnly && options.mode !== 'startup')) throw Error('Invalid sync request');
    files = stateFiles(options.stateDir);
    checkedDirectory(files.root);
    if (!stats(files.root)) return {state: 'disabled', pending: false};
    requireDirectory(files.root);
    release = acquireLease(files.operationLock);
    if (!release) return {state: 'busy', pending: Boolean(stats(files.queue)), message: JUST_BUSY};
    config = readConfig(files);
    if (options.recoverOnly) {
      if (config) {
        const roots = rootsFor(files, config, options);
        recoverRestore(files, config, roots);
        // Local-only startup never delivers the outbox. Its presence is enough
        // to retain missing-root evidence even if uploads need separate repair.
        observeSources(files, roots, config.base !== null || Boolean(stats(files.queue)));
      } else if (stats(files.restoreMarker) || stats(files.restoreIntent)) throw Error('Interrupted restore configuration is missing');
      state = config && config.enabled !== false ? 'synced' : 'disabled';
    } else if (config) {
      state = await sync(files, config, readQueue(files), options, dependencies, daemon);
    } else if (stats(files.restoreMarker) || stats(files.restoreIntent) || stats(files.queue)) {
      throw Error('Existing synchronization data requires its machine configuration');
    } else {
      state = 'disabled';
    }
  } catch (error) {
    if (isNetworkError(error) || (error instanceof TransferFailure && error.state === 'offline')) {
      state = 'offline';
      message = OFFLINE;
    } else if (error instanceof TransferFailure) {
      state = error.state;
      message = error.message;
    } else {
      state = 'blocked';
      message = 'Progress sync could not verify the local state or snapshot. Review the sync configuration and backups.';
    }
  }
  try {
    const pending = Boolean(files && stats(files.queue));
    if (state === 'offline' && !pending) message = 'GitHub could not be reached. Local learning remains available.';
    const result = {
      state,
      pending,
      ...(message ? {message} : {}),
      ...(config ? {repository: config.repo} : {}),
    };
    if (release && !options.recoverOnly) {
      try { writeRecord(files.lastResult, {...result, timestamp: new Date().toISOString()}); }
      catch { /* Status display does not control snapshot durability or delivery. */ }
    }
    // The daemon must give up its lease before the operation lease is released on a terminal result.
    // A later checkpoint can then safely start its own daemon without losing the handoff.
    if (release) onSettled?.(result);
    return result;
  } finally { release?.(); }
}

export function runOperation(options, dependencies = {}) {
  return operate(options, dependencies);
}

// The native menu shares the same lease as baseline updates and the retry daemon.
export function setSyncEnabled(stateDir, enabled, expectedDataDir) {
  let release;
  try {
    if (!path.isAbsolute(stateDir) || !path.isAbsolute(expectedDataDir) || typeof enabled !== 'boolean') {
      throw Error('Invalid machine preference');
    }
    const files = stateFiles(stateDir);
    checkedDirectory(files.root);
    if (!stats(files.root)?.isDirectory()) throw Error('Expected local sync state directory');
    release = acquireLease(files.operationLock);
    if (!release) return {state: 'busy', pending: false, message: JUST_BUSY};
    const config = readConfig(files);
    rootsFor(files, config, {dataDir: expectedDataDir});
    const original = readRecord(files.config);
    writeRecord(files.config, {...original, enabled});
    return {state: enabled ? 'synced' : 'disabled', pending: Boolean(stats(files.queue)), repository: config.repo};
  } catch {
    return {state: 'blocked', pending: false, message: 'Cannot update this desktop sync configuration.'};
  } finally { release?.(); }
}

function shouldRetry(result) {
  return result.state === 'busy' || (result.state === 'offline' && result.pending);
}

export async function runRetryDaemon({stateDir, gitPath, ghPath}, dependencies = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) return {state: 'blocked', pending: false};
  const files = stateFiles(stateDir);
  checkedDirectory(files.root);
  if (!stats(files.root)) return {state: 'disabled', pending: false};
  requireDirectory(files.root);
  let release = acquireLease(files.daemonLock);
  if (!release) return {state: 'busy', pending: Boolean(stats(files.queue)), message: JUST_BUSY};
  let backoff = 2_000;
  function onSettled(result) {
    if (!shouldRetry(result)) {
      release();
      release = null;
    }
  }
  try {
    for (;;) {
      const options = {mode: 'retry', stateDir, gitPath, ghPath};
      const result = await operate(options, dependencies, {daemon: true, onSettled});
      if (!shouldRetry(result)) return result;
      await (dependencies.wait ?? delay)(result.state === 'busy' ? 1_000 : backoff);
      if (result.state === 'offline') backoff = Math.min(backoff * 2, 300_000);
    }
  } finally { release?.(); }
}
