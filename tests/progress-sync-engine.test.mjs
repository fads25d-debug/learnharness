import assert from 'node:assert/strict';
import {execFileSync, fork, spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {test} from 'node:test';

const REPO = 'example/learning-progress';
const TRANSFER_URL = new URL('../electron/progress-sync/transfer.mjs', import.meta.url);

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-engine-test-'));
  t.after(() => fs.promises.rm(root, {recursive: true, force: true}));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '--bare', '--initial-branch=main', remote);
  const online = {connect: async () => ({remote})};
  const offline = {connect: async () => {
    throw Object.assign(new Error('synthetic connectivity loss'), {code: 'ENETUNREACH'});
  }};
  function machine(name) {
    const stateDir = path.join(root, name, 'state');
    const dataDir = path.join(root, name, 'data');
    const learning = path.join(root, name, 'learning');
    const configFile = path.join(stateDir, 'config.json');
    fs.mkdirSync(stateDir, {recursive: true});
    fs.mkdirSync(path.join(dataDir, 'chats'), {recursive: true});
    function config() { return JSON.parse(fs.readFileSync(configFile, 'utf8')); }
    function writeConfig(value) { fs.writeFileSync(configFile, JSON.stringify(value)); }
    writeConfig({schema: 1, repo: REPO, data: dataDir, learning, base: null});
    const chat = path.join(dataDir, 'chats', 'example.json');
    return {
      stateDir,
      dataDir,
      chat,
      config,
      writeConfig,
      edit(value) { fs.writeFileSync(chat, JSON.stringify({value})); },
      read() { return JSON.parse(fs.readFileSync(chat, 'utf8')).value; },
      async run(mode, dependencies = online, changes = {}) {
        const {runOperation} = await import('../electron/progress-sync/engine.mjs');
        return runOperation({mode, stateDir, dataDir, ...changes}, dependencies);
      },
    };
  }
  function remoteChat() {
    return JSON.parse(git(remote, 'show', 'main:snapshot/data/chats/example.json')).value;
  }
  return {root, remote, machine, online, offline, remoteChat};
}

function transferRoots(machine) {
  return {state: machine.stateDir, data: machine.dataDir, learning: machine.config().learning};
}

for (const missing of ['data', 'learning']) {
  for (const mode of ['startup', 'checkpoint']) {
    test(`an unavailable established ${missing} root keeps its baseline and outbox during ${mode}`, async t => {
      const {machine, remote, offline} = fixture(t);
      const source = machine('source');
      const roots = transferRoots(source);
      fs.mkdirSync(roots.learning);
      fs.writeFileSync(path.join(roots.learning, 'progress.json'), '{"lesson":1}');
      source.edit('shared');
      assert.equal((await source.run('startup')).state, 'synced');
      const baseline = source.config().base, head = git(remote, 'rev-parse', 'main');
      fs.renameSync(roots[missing], roots[missing] + '-saved');
      const result = await source.run(mode, mode === 'checkpoint' ? offline : undefined);
      assert.equal(result.state, 'blocked');
      assert.match(result.message, /restore|reconnect/i);
      assert.equal(result.pending, false);
      assert.equal(fs.existsSync(path.join(source.stateDir, 'outbox.json')), false);
      assert.equal(source.config().base, baseline);
      assert.equal(git(remote, 'rev-parse', 'main'), head);
    });
  }
}

for (const disabled of [true, false]) {
  test(`local startup (disabled=${disabled}) remembers a missing legacy source across empty recreation`, async t => {
    const {machine, remoteChat, remote} = fixture(t);
    const source = machine('legacy');
    const roots = transferRoots(source);
    fs.mkdirSync(roots.learning);
    source.edit('last verified');
    assert.equal((await source.run('startup')).state, 'synced');
    // Older clients have a baseline but no source availability record.
    fs.rmSync(path.join(source.stateDir, 'source-roots.json'), {force:true});
    fs.renameSync(roots.data, roots.data + '-saved');
    source.writeConfig({...source.config(), enabled: !disabled});
    const local = await source.run('startup', undefined, {recoverOnly: !disabled});
    assert.equal(local.state, disabled ? 'disabled' : 'synced');
    fs.mkdirSync(roots.data);
    source.writeConfig({...source.config(), enabled:true});
    assert.equal((await source.run('startup')).state, 'blocked');
    assert.equal(fs.existsSync(path.join(source.stateDir, 'outbox.json')), false);
    assert.equal(remoteChat(), 'last verified');
    fs.rmdirSync(roots.data);
    fs.renameSync(roots.data + '-saved', roots.data);
    assert.equal((await source.run('startup')).state, 'synced');
    fs.unlinkSync(source.chat);
    assert.equal((await source.run('checkpoint')).state, 'synced');
    assert.equal(git(remote, 'ls-tree', '-r', '--name-only', 'main').includes('example.json'), false);
  });
}

test('a first pull into missing data and learning roots restores both and protects them on the next launch', async t => {
  const {machine} = fixture(t);
  const source = machine('established'), target = machine('fresh');
  fs.mkdirSync(source.config().learning);
  fs.writeFileSync(path.join(source.config().learning, 'progress.json'), '{"lesson":2}');
  source.edit('from first device');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  fs.renameSync(target.dataDir, target.dataDir + '-unused');
  assert.equal((await target.run('startup')).state, 'synced');
  assert.equal(target.read(), 'from first device');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target.config().learning, 'progress.json'))), {lesson:2});
  fs.renameSync(target.config().learning, target.config().learning + '-held');
  assert.equal((await target.run('startup')).state, 'blocked');
});

test('local-only recovery records source availability independently of the upload catalog', async t => {
  const {machine, offline} = fixture(t);
  const source = machine('source');
  source.edit('local offline work');
  assert.equal((await source.run('checkpoint', offline)).state, 'offline');
  const catalog = path.join(source.stateDir, 'outbox.json');
  fs.writeFileSync(catalog, 'unreadable catalog');
  fs.renameSync(source.dataDir, source.dataDir + '-saved');
  assert.equal((await source.run('startup', undefined, {recoverOnly:true})).state, 'synced');
  assert.equal(JSON.parse(fs.readFileSync(path.join(source.stateDir, 'source-roots.json'))).data, 'missing');
  assert.equal(fs.readFileSync(catalog, 'utf8'), 'unreadable catalog');
});

test('capture refuses an ordinary directory below a redirected ancestor before reading or publishing', async t => {
  const {root, machine, remoteChat, remote} = fixture(t);
  const source = machine('source'), alternate = machine('alternate');
  // Keep the state location ordinary while only the configured data path is redirected.
  const parent = path.join(root, 'location');
  fs.mkdirSync(parent);
  fs.renameSync(source.dataDir, path.join(parent, 'data'));
  const dataDir = path.join(parent, 'data');
  source.writeConfig({...source.config(), data:dataDir});
  fs.writeFileSync(path.join(dataDir, 'chats/example.json'), '{"value":"shared"}');
  assert.equal((await source.run('startup', undefined, {dataDir})).state, 'synced');
  const head = git(remote, 'rev-parse', 'main');
  alternate.edit('another profile');
  fs.renameSync(parent, parent + '-original');
  fs.symlinkSync(path.dirname(alternate.dataDir), parent, process.platform === 'win32' ? 'junction' : 'dir');
  const read = t.mock.method(fs, 'readFileSync');
  assert.equal((await source.run('startup', undefined, {dataDir})).state, 'blocked');
  assert.ok(!read.mock.calls.some(({arguments:[file]}) => typeof file === 'string' && file.startsWith(dataDir + path.sep)));
  assert.equal(fs.existsSync(path.join(source.stateDir, 'outbox.json')), false);
  assert.equal(git(remote, 'rev-parse', 'main'), head);
  assert.equal(remoteChat(), 'shared');
});

function legacyInterruptedRestore(machine) {
  const backup = path.join(machine.stateDir, 'backups', 'interrupted');
  const chats = path.join(backup, 'data', 'chats');
  fs.mkdirSync(chats, {recursive: true});
  fs.writeFileSync(path.join(chats, 'example.json'), JSON.stringify({value: 'original local data'}));
  fs.writeFileSync(path.join(backup, 'backup.json'), JSON.stringify({schema: 1, present: ['data/chats']}));
  const restoreMarker = path.join(machine.stateDir, 'pending-restore.json');
  fs.writeFileSync(restoreMarker, JSON.stringify({schema: 1, backup: 'backups/interrupted'}));
  return {backup, restoreMarker};
}

test('startup publishes a first local snapshot to an empty repository', async t => {
  const {machine, remoteChat, remote} = fixture(t);
  const source = machine('source');
  source.edit('initial exercise');

  assert.deepEqual(await source.run('startup'), {state: 'synced', pending: false, repository: REPO});
  assert.equal(remoteChat(), 'initial exercise');
  assert.equal(JSON.parse(git(remote, 'show', 'main:snapshot/manifest.json')).appVersion, '0.8.0');
  assert.match(source.config().base, /^[0-9a-f]{64}$/);
});

test('Windows checkout cleanup removes read-only Git objects without modifying a junction target', {
  skip: process.platform !== 'win32',
}, async t => {
  const {closeCheckout} = await import('../electron/progress-sync/transfer.mjs');
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-transfer-git-'));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-transfer-target-'));
  t.after(async () => {
    await fs.promises.rm(checkout, {recursive: true, force: true});
    await fs.promises.rm(external, {recursive: true, force: true});
  });
  const object = path.join(checkout, 'readonly-object');
  const target = path.join(external, 'readonly-target');
  for (const file of [object, target]) {
    fs.writeFileSync(file, 'fixture');
    fs.chmodSync(file, 0o444);
  }
  fs.symlinkSync(external, path.join(checkout, 'junction'), 'junction');

  closeCheckout(checkout);

  assert.ok(!fs.existsSync(checkout));
  assert.equal(fs.readFileSync(target, 'utf8'), 'fixture');
  assert.equal(fs.statSync(target).mode & 0o200, 0);
});

test('startup restores a newer remote snapshot into a clean destination and preserves machine settings', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  fs.writeFileSync(path.join(target.dataDir, 'settings.json'), JSON.stringify({version: 1, ui: {theme: 'dark'}}));
  source.edit('first device saved this');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  assert.equal((await target.run('startup')).state, 'synced');

  source.edit('updated on first device');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  assert.equal((await target.run('startup')).state, 'synced');
  assert.equal(target.read(), 'updated on first device');
  assert.equal(target.config().base, source.config().base);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target.dataDir, 'settings.json'), 'utf8')).ui.theme, 'dark');
  assert.ok(fs.readdirSync(path.join(target.stateDir, 'backups')).length > 0);
});

test('offline checkpoint persists an immutable snapshot that retry sends without touching live data', async t => {
  const {machine, offline, remoteChat} = fixture(t);
  const source = machine('source');
  source.edit('previously checkpointed');
  const checkpoint = await source.run('checkpoint', offline);
  assert.equal(checkpoint.state, 'offline');
  assert.equal(checkpoint.pending, true);
  source.edit('new live edit');
  assert.equal((await source.run('retry', undefined, {dataDir: undefined})).state, 'synced');
  assert.equal(remoteChat(), 'previously checkpointed');
  assert.equal(source.read(), 'new live edit');
  assert.equal((await source.run('startup')).state, 'synced');
  assert.equal(remoteChat(), 'new live edit');
});

test('two offline checkpoints survive a restart and deliver newer local work', async t => {
  const {machine, offline, remote, remoteChat} = fixture(t);
  const source = machine('source');
  source.edit('offline checkpoint one');
  assert.equal((await source.run('checkpoint', offline)).pending, true);
  source.edit('offline checkpoint two');
  assert.equal((await source.run('checkpoint', offline)).pending, true);
  fs.rmSync(source.chat);
  assert.equal((await source.run('retry', undefined, {dataDir: undefined})).pending, false);
  assert.equal(remoteChat(), 'offline checkpoint two');
  assert.equal(JSON.parse(git(remote, 'show', 'main~1:snapshot/data/chats/example.json')).value, 'offline checkpoint one');
  assert.equal(fs.existsSync(source.chat), false);
});

test('startup refuses to replace independent local progress on a first import', async t => {
  const {machine, remoteChat} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('other device');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  target.edit('independent learning');

  assert.equal((await target.run('startup')).state, 'conflict');
  assert.equal(target.read(), 'independent learning');
  assert.equal(remoteChat(), 'other device');
});

test('a first offline checkpoint queues an explicitly chosen model without any chats', async t => {
  const {machine, offline, remote} = fixture(t);
  const source = machine('source');
  const models = {strong: {model: {provider: 'chatgpt', id: 'synthetic-choice'}}};
  fs.writeFileSync(path.join(source.dataDir, 'settings.json'), JSON.stringify({version: 1, models}));
  const result = await source.run('checkpoint', offline);
  assert.equal(result.state, 'offline');
  assert.equal(result.pending, true);
  assert.equal((await source.run('retry')).state, 'synced');
  assert.deepEqual(JSON.parse(git(remote, 'show', 'main:snapshot/data/settings.json')).models, models);
});

test('first startup preserves a distinct prompt preference without any chats', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('remote exercise');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  const settings = path.join(target.dataDir, 'settings.json');
  const localSettings = {version: 1, agent: {prompts: {'shared/tutor.md': false}}};
  fs.writeFileSync(settings, JSON.stringify(localSettings));
  assert.equal((await target.run('startup')).state, 'conflict');
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), localSettings);
  assert.equal(fs.existsSync(target.chat), false);
});

test('a remote advance leaves the pending snapshot and local work intact', async t => {
  const {machine, offline, remoteChat} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('common baseline');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  assert.equal((await target.run('startup')).state, 'synced');
  source.edit('offline work');
  assert.equal((await source.run('checkpoint', offline)).pending, true);
  target.edit('other device advanced');
  assert.equal((await target.run('checkpoint')).state, 'synced');

  const result = await source.run('retry');
  assert.equal(result.state, 'conflict');
  assert.equal(result.pending, true);
  assert.equal(source.read(), 'offline work');
  assert.equal(remoteChat(), 'other device advanced');
});

test('a remote update after checkout is fenced before publication', async t => {
  const {machine, remote, remoteChat} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('common baseline');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  assert.equal((await target.run('startup')).state, 'synced');
  source.edit('local change');
  target.edit('concurrent remote change');

  const result = await source.run('checkpoint', {connect: async () => ({remote, verifyAgain: async () => {
    assert.equal((await target.run('checkpoint')).state, 'synced');
  }})});
  assert.equal(result.state, 'conflict');
  assert.equal(result.pending, true);
  assert.equal(remoteChat(), 'concurrent remote change');
});

test('a changed baseline cannot authorize publishing an older queue', async t => {
  const {machine, offline, remoteChat} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('common baseline');
  assert.equal((await source.run('checkpoint')).state, 'synced');
  assert.equal((await target.run('startup')).state, 'synced');
  source.edit('unsent work');
  assert.equal((await source.run('checkpoint', offline)).pending, true);
  target.edit('new externally acknowledged baseline');
  assert.equal((await target.run('checkpoint')).state, 'synced');
  source.writeConfig({...source.config(), base: target.config().base});

  const result = await source.run('retry');
  assert.equal(result.state, 'conflict');
  assert.equal(result.pending, true);
  assert.equal(remoteChat(), 'new externally acknowledged baseline');
  assert.equal(source.read(), 'unsent work');

  source.edit('newest unsent work after conflict');
  assert.equal((await source.run('checkpoint')).state, 'conflict');
  const {entries} = JSON.parse(fs.readFileSync(path.join(source.stateDir, 'outbox.json'), 'utf8'));
  const newest = path.join(source.stateDir, 'outbox', entries.at(-1).id, 'snapshot', 'data', 'chats', 'example.json');
  assert.equal(JSON.parse(fs.readFileSync(newest, 'utf8')).value, 'newest unsent work after conflict');
});

test('retry reconciles a remote push that completed before the pending snapshot was acknowledged', async t => {
  const {machine, offline, remoteChat} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('same first snapshot');
  assert.equal((await source.run('checkpoint', offline)).pending, true);
  target.edit('same first snapshot');
  assert.equal((await target.run('checkpoint')).state, 'synced');

  assert.equal((await source.run('retry')).pending, false);
  assert.equal(source.config().base, target.config().base);
  assert.equal(remoteChat(), 'same first snapshot');
});

for (const remoteHistory of ['empty', 'unrelated']) {
  test('retry preserves an undelivered snapshot with a stale matching baseline and an ' + remoteHistory + ' remote', async t => {
    const {machine, offline} = fixture(t);
    const source = machine('source');
    const target = machine('target');
    if (remoteHistory === 'unrelated') {
      target.edit('unrelated remote history');
      assert.equal((await target.run('checkpoint')).state, 'synced');
    }
    source.edit('never delivered');
    assert.equal((await source.run('checkpoint', offline)).pending, true);
    const catalog = path.join(source.stateDir, 'outbox.json');
    const [queued] = JSON.parse(fs.readFileSync(catalog, 'utf8')).entries;
    source.writeConfig({...source.config(), base: queued.digest});
    const result = await source.run('retry');
    assert.equal(result.state, 'conflict');
    assert.equal(result.pending, true);
    assert.equal(fs.existsSync(path.join(source.stateDir, 'outbox', queued.id, 'snapshot')), true);
  });
}

test('a recorded delivery can finish delayed queue cleanup after the remote advances', async t => {
  const {machine, remoteChat} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  const queuePath = path.join(source.stateDir, 'outbox.json');
  const remove = fs.rmSync;
  const failCleanup = t.mock.method(fs, 'rmSync', (targetPath, options) => {
    if (targetPath === queuePath) throw Error('synthetic interruption before catalog cleanup');
    return remove(targetPath, options);
  });
  source.edit('delivered with delayed local cleanup');
  assert.equal((await source.run('checkpoint')).pending, true);
  failCleanup.mock.restore();
  assert.equal(remoteChat(), 'delivered with delayed local cleanup');
  assert.equal((await target.run('startup')).state, 'synced');
  target.edit('later remote exercise');
  assert.equal((await target.run('checkpoint')).state, 'synced');
  const retried = await source.run('retry');
  assert.equal(retried.state, 'synced');
  assert.equal(retried.pending, false);
  assert.equal(remoteChat(), 'later remote exercise');
  assert.equal(source.read(), 'delivered with delayed local cleanup');
});

test('retry refuses a tampered snapshot and leaves the immutable queue pending', async t => {
  const {machine, offline, remote} = fixture(t);
  const source = machine('source');
  source.edit('valid offline exercise');
  assert.equal((await source.run('checkpoint', offline)).pending, true);
  const outbox = path.join(source.stateDir, 'outbox');
  const [snapshot] = fs.readdirSync(outbox);
  fs.writeFileSync(path.join(outbox, snapshot, 'snapshot', 'data', 'chats', 'example.json'),
    JSON.stringify({value: 'tampered'}));
  assert.equal((await source.run('retry')).state, 'blocked');
  assert.equal(git(remote, 'for-each-ref', 'refs/heads'), '');
  assert.equal(source.read(), 'valid offline exercise');
  assert.equal(source.config().base, null);
});

test('local-only startup recovery rolls back a partially applied restore without opening a remote', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  source.edit('partially restored data');
  const {restoreMarker} = legacyInterruptedRestore(source);
  let connectionOpened = false;
  const result = await source.run('startup', {connect: async () => { connectionOpened = true; }},
    {recoverOnly: true});

  assert.equal(result.state, 'synced');
  assert.equal(source.read(), 'original local data');
  assert.equal(fs.existsSync(restoreMarker), false);
  assert.equal(source.config().base, null);
  assert.equal(connectionOpened, false);
});

test('interrupted restore cannot overwrite another profile through a redirected data root', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const other = machine('other');
  source.edit('original partial profile');
  other.edit('unrelated original profile');
  const {restoreMarker} = legacyInterruptedRestore(source);
  const intact = source.dataDir + '-intact';
  fs.renameSync(source.dataDir, intact);
  fs.symlinkSync(other.dataDir, source.dataDir, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal((await source.run('startup', undefined, {recoverOnly: true})).state, 'blocked');
  assert.equal(other.read(), 'unrelated original profile');
  assert.equal(JSON.parse(fs.readFileSync(path.join(intact, 'chats', 'example.json'), 'utf8')).value, 'original partial profile');
  assert.equal(fs.existsSync(restoreMarker), true);
});

test('interrupted restore refuses a backup redirected through an ancestor junction', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  source.edit('current partial state');
  const {backup, restoreMarker} = legacyInterruptedRestore(source);
  const backups = path.dirname(backup);
  const external = machine('external');
  const foreignBackups = path.join(external.stateDir, 'backups');
  fs.renameSync(backups, foreignBackups);
  fs.symlinkSync(foreignBackups, backups, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal((await source.run('startup', undefined, {recoverOnly: true})).state, 'blocked');
  assert.equal(source.read(), 'current partial state');
  assert.equal(fs.existsSync(restoreMarker), true);
});

test('a corrupt backup copy prevents publishing a recovery marker or changing the profile', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('remote exercise');
  target.edit('original local exercise');
  const {capture, restore} = await import(TRANSFER_URL);
  const cp = fs.cpSync;
  t.mock.method(fs, 'cpSync', (from, to, options) => {
    cp(from, to, options);
    if (from === path.dirname(target.chat) && to.includes(path.sep + 'backups' + path.sep)) {
      fs.writeFileSync(path.join(to, 'example.json'), '{}');
    }
  });

  assert.throws(() => restore(capture(transferRoots(source)), transferRoots(target)), /backup/i);
  assert.equal(target.read(), 'original local exercise');
  assert.equal(fs.existsSync(path.join(target.stateDir, 'pending-restore.json')), false);
  assert.equal(fs.readdirSync(path.join(target.stateDir, 'backups')).length, 1);
});

test('a corrupt backup manifest prevents the first profile replacement', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('remote exercise');
  target.edit('original local exercise');
  const {capture, restore} = await import(TRANSFER_URL);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.basename(to) === 'backup.json') fs.writeFileSync(to, '{}');
  });

  assert.throws(() => restore(capture(transferRoots(source)), transferRoots(target)), /backup.*verification/i);
  assert.equal(target.read(), 'original local exercise');
  assert.equal(fs.existsSync(path.join(target.stateDir, 'pending-restore.json')), false);
});

test('restore flushes backed-up and installed file data before the corresponding marker transitions', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('remote exercise');
  target.edit('original local exercise');
  const {capture, restore} = await import(TRANSFER_URL);
  const opened = new Map();
  const flushed = new Set();
  const {openSync, fsyncSync, renameSync, unlinkSync} = fs;
  const pending = path.join(target.stateDir, 'pending-restore.json');
  t.mock.method(fs, 'openSync', (...args) => {
    const fd = openSync(...args);
    opened.set(fd, args[0]);
    return fd;
  });
  t.mock.method(fs, 'fsyncSync', fd => {
    fsyncSync(fd);
    flushed.add(opened.get(fd));
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === pending) {
      assert.ok([...flushed].some(file => typeof file === 'string' &&
        file.includes(path.sep + 'backups' + path.sep) && path.basename(file) === 'example.json'));
    }
    renameSync(from, to);
  });
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === pending) assert.ok(flushed.has(target.chat));
    unlinkSync(file);
  });

  restore(capture(transferRoots(source)), transferRoots(target));
  assert.equal(target.read(), 'remote exercise');
});

test('a corrupt installed copy triggers a verified rollback and keeps the backup', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('remote exercise');
  target.edit('original local exercise');
  const {capture, restore} = await import(TRANSFER_URL);
  const cp = fs.cpSync;
  t.mock.method(fs, 'cpSync', (from, to, options) => {
    cp(from, to, options);
    if (to === path.dirname(target.chat) && from.includes(path.sep + 'stage-')) {
      fs.writeFileSync(target.chat, '{}');
    }
  });

  assert.throws(() => restore(capture(transferRoots(source)), transferRoots(target)), /verification/i);
  assert.equal(target.read(), 'original local exercise');
  assert.equal(fs.existsSync(path.join(target.stateDir, 'pending-restore.json')), false);
  assert.equal(fs.readdirSync(path.join(target.stateDir, 'backups')).length, 1);
});

test('interrupted restore detects corrupted backed-up bytes before deleting the installed files', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  const target = machine('target');
  source.edit('partially installed exercise');
  target.edit('original local exercise');
  const code = [
    'const {capture, restore} = await import(' + JSON.stringify(TRANSFER_URL.href) + ');',
    'const [source, target] = process.argv.slice(1).map(JSON.parse);',
    'restore(capture(source), target, {afterReplace() { process.exit(23); }});',
  ].join('\n');
  const exit = spawnSync(process.execPath, ['--input-type=module', '-e', code,
    JSON.stringify(transferRoots(source)), JSON.stringify(transferRoots(target))], {windowsHide: true});
  assert.equal(exit.status, 23, exit.stderr?.toString());
  const restoreMarker = path.join(target.stateDir, 'pending-restore.json');
  const {backup} = JSON.parse(fs.readFileSync(restoreMarker, 'utf8'));
  fs.writeFileSync(path.join(target.stateDir, backup, 'data', 'chats', 'example.json'), '{}');

  assert.equal((await target.run('startup', undefined, {recoverOnly: true})).state, 'blocked');
  assert.equal(target.read(), 'partially installed exercise');
  assert.equal(fs.existsSync(restoreMarker), true);
});

test('a concurrent operation cannot capture, restore or upload under the same state lock', async t => {
  const {machine, online, remoteChat} = fixture(t);
  const source = machine('source');
  source.edit('stopped snapshot');
  let release;
  let start;
  const paused = new Promise(resolve => { release = resolve; });
  const starting = new Promise(resolve => { start = resolve; });
  const inFlight = source.run('checkpoint', {connect: async options => {
    start();
    await paused;
    return online.connect(options);
  }});
  await Promise.race([starting, inFlight]);
  try {
    assert.equal((await source.run('startup')).state, 'busy');
    assert.equal((await source.run('retry')).state, 'busy');
  } finally {
    release();
  }
  assert.equal((await inFlight).state, 'synced');
  assert.equal(remoteChat(), 'stopped snapshot');
});

test('startup reclaims a native lock only after its owning process exits', async t => {
  const {machine, remoteChat} = fixture(t);
  const source = machine('source');
  source.edit('existing local progress');
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => { if (owner.exitCode === null && owner.signalCode === null) owner.kill(); });
  await once(owner, 'spawn');
  fs.writeFileSync(path.join(source.stateDir, 'operation.lock'), JSON.stringify({
    schema: 1, pid: owner.pid, token: randomUUID(),
  }));
  assert.equal((await source.run('startup')).state, 'busy');
  const exit = once(owner, 'exit');
  owner.kill();
  await exit;
  assert.equal((await source.run('startup')).state, 'synced');
  assert.equal(remoteChat(), 'existing local progress');
});

test('retry daemon is exclusive, backs off after offline results and delivers the outbox', async t => {
  const {machine, online, offline, remoteChat} = fixture(t);
  const source = machine('source');
  source.edit('deferred snapshot');
  assert.equal((await source.run('checkpoint', offline)).pending, true);
  const {runRetryDaemon} = await import('../electron/progress-sync/engine.mjs');
  let release;
  let start;
  const paused = new Promise(resolve => { release = resolve; });
  const sleeping = new Promise(resolve => { start = resolve; });
  let attempts = 0;
  const daemon = runRetryDaemon({stateDir: source.stateDir}, {
    connect: async options => (++attempts === 1 ? offline : online).connect(options),
    wait: async delay => {
      assert.ok(delay > 0);
      start();
      await paused;
    },
  });
  await Promise.race([sleeping, daemon]);
  try {
    assert.equal((await runRetryDaemon({stateDir: source.stateDir}, online)).state, 'busy');
  } finally {
    release();
  }
  assert.equal((await daemon).state, 'synced');
  assert.equal(remoteChat(), 'deferred snapshot');
  const {timestamp, ...status} = JSON.parse(fs.readFileSync(path.join(source.stateDir, 'last-result.json'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  assert.deepEqual(status, {state: 'synced', pending: false, repository: REPO});
});

test('a healthy detached retry can complete past the foreground network deadline', async t => {
  const {machine, remote, remoteChat} = fixture(t);
  const source = machine('source');
  source.edit('progress over a slow connection');
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const slow = {connect: async ({remaining}) => ({remote, verifyAgain: async () => {
    now += 26_000;
    remaining();
  }})};
  assert.equal((await source.run('checkpoint', slow)).state, 'offline');
  const {runRetryDaemon} = await import('../electron/progress-sync/engine.mjs');
  const result = await runRetryDaemon({stateDir: source.stateDir}, {
    ...slow,
    wait: async () => assert.fail('healthy progress should fit the independent daemon budget'),
  });
  assert.equal(result.state, 'synced');
  assert.equal(remoteChat(), 'progress over a slow connection');
});

test('IPC worker reports the operation result and exits', async t => {
  const {machine} = fixture(t);
  const source = machine('source');
  source.writeConfig({...source.config(), enabled: false});
  const worker = fork(new URL('../electron/progress-sync/worker.mjs', import.meta.url), {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  const message = once(worker, 'message').then(([response]) => response);
  const exit = once(worker, 'exit');
  worker.send({id: 42, operation: {mode: 'startup', stateDir: source.stateDir, dataDir: source.dataDir}});
  const response = await Promise.race([message, exit.then(([code]) => ({prematureExit: code}))]);
  assert.deepEqual(response, {id: 42, result: {state: 'disabled', pending: false, repository: REPO}});
  assert.deepEqual(await exit, [0, null]);
});
