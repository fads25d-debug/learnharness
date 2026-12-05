import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createRequire} from 'node:module';
import {createContext, runInContext} from 'node:vm';
import {fileURLToPath} from 'node:url';
import {pathToFileURL} from 'node:url';
import {setImmediate as tick} from 'node:timers/promises';
import * as engine from '../electron/progress-sync/engine.mjs';

const require = createRequire(import.meta.url);
function fixture(overrides = {}) {
  const events = [];
  const child = new EventEmitter();
  let active;
  const ports = {
    operation: async mode => { events.push(mode); return {state: 'synced', pending: false}; },
    markers: () => false,
    startServer: async () => { events.push('started'); active = child; },
    child: () => active,
    drain: async () => { events.push('drained'); return true; },
    stop: async () => { active = null; events.push('exit'); },
    resume: async () => { events.push('resumed'); return true; },
    restoreWindow: () => events.push('visible'),
    daemon: async () => events.push('daemon'),
    busyNotice: () => {},
    failure: async () => 'cancel',
    notify: async () => {},
    ...overrides,
  };
  const {createController} = require('../electron/progress-sync/controller.cjs');
  return {events, ports, controller: createController(ports, {retryMs: 1})};
}

test('startup waits for a decision, handles busy without starting, and schedules pending offline work', async () => {
  const gate = Promise.withResolvers();
  let attempts = 0;
  const f = fixture({operation: async () => ++attempts === 1 ? {state:'busy',pending:true} : gate.promise});
  const ready = f.controller.start();
  await tick();
  assert.deepEqual(f.events, []);
  gate.resolve({state:'offline',pending:true});
  assert.equal(await ready, true);
  assert.deepEqual(f.events, ['daemon','started']);
});
test('an aborted worker must recover locally and clear all restore markers before learning', async () => {
  for (const [marker, state, allowed] of [[false,'synced',true], [true,'synced',false], [false,'blocked',false]]) {
    const calls = [];
    const f = fixture({markers: () => marker, operation: async (mode, extra) => {
      calls.push([mode, !!extra?.recoverOnly]);
      if (!extra?.recoverOnly) throw Error('worker exited');
      return {state,pending:false};
    }});
    assert.equal(await f.controller.start(), allowed);
    assert.deepEqual(calls, [['startup',false], ['startup',true]]);
    assert.equal(f.events.includes('started'), allowed);
  }
});
test('quit during startup contention exits without a server or a checkpoint', async () => {
  const asked = Promise.withResolvers();
  const f = fixture({operation: async mode => { assert.equal(mode, 'startup'); asked.resolve(); return {state:'busy',pending:true}; }});
  const launch = f.controller.start();
  await asked.promise;
  assert.equal(await f.controller.quit(), true);
  assert.equal(await launch, false);
  assert.deepEqual(f.events, []);
});

test('a crashed startup hands off the recovered immutable queue before starting the server', async () => {
  const f = fixture({operation:async (_mode, options) => {
    if (!options?.recoverOnly) throw Error('crash');
    return {state:'synced',pending:true};
  }});
  assert.equal(await f.controller.start(),true);
  assert.deepEqual(f.events,['daemon','started']);
});

test('busy notice stays modeless without a learning window; dismissing it cancels only the local wait', () => {
  const {showBusyWindow} = require('../electron/progress-sync/bridge.cjs');
  let win;
  class Window extends EventEmitter {
    constructor(options) { super(); this.options = options; win = this; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    setMenu() {}
  }
  for (const completed of [true,false]) {
    const notice = new AbortController();
    let cancelled = false;
    showBusyWindow(Window,{mode:'startup',signal:notice.signal,cancel:() => { cancelled = true; }});
    assert.equal(win.options.webPreferences.nodeIntegration,false);
    if (completed) notice.abort(); else win.destroy();
    assert.equal(cancelled,!completed);
    assert.equal(win.isDestroyed(),true);
  }
});
test('quit waits for drain AND exit, coalesces requests, retries busy until newest checkpoint is durable', async () => {
  const drained = Promise.withResolvers(), stopped = Promise.withResolvers();
  let checkpoints = 0;
  const f = fixture({
    drain: () => drained.promise, stop: () => stopped.promise,
    operation: async mode => mode === 'startup' ? {state:'synced',pending:false}
      : (++checkpoints < 4 ? {state:'busy',pending:true} : {state:'offline',pending:true}),
  });
  await f.controller.start();
  const first = f.controller.quit(), second = f.controller.quit();
  await tick(); assert.equal(checkpoints, 0);
  drained.resolve(true); await tick(); assert.equal(checkpoints, 0);
  stopped.resolve();
  assert.deepEqual(await Promise.all([first,second]), [true,true]);
  assert.equal(checkpoints, 4);
  assert.deepEqual(f.events, ['started','daemon']);
});
test('cancelling failed drain resumes existing child and restores window; cancelling a failed checkpoint restarts services', async () => {
  for (const stage of ['drain','checkpoint']) {
    const f = fixture();
    if (stage === 'drain') f.ports.drain = async () => false;
    else f.ports.operation = async mode => ({state: mode === 'startup' ? 'synced' : 'conflict',pending:true});
    await f.controller.start();
    assert.equal(await f.controller.quit(), false);
    assert.deepEqual(f.events, stage === 'drain' ? ['startup','started','resumed','visible'] : ['started','drained','exit','started','visible']);
  }
});
test('return after busy checkpoint waits for an unknown lease to clear and verifies recovery before restarting', async () => {
  const release = Promise.withResolvers(), recovering = Promise.withResolvers(), calls = [];
  let recoverAttempts = 0;
  const f = fixture({
    operation: async (mode, extra) => {
      calls.push(extra?.recoverOnly ? 'recover' : mode);
      if (mode === 'checkpoint') return {state:'busy',pending:true};
      if (extra?.recoverOnly) {
        recovering.resolve();
        if (++recoverAttempts === 1) return {state:'busy',pending:false};
        await release.promise;
      }
      return {state:'synced',pending:false};
    },
    busyNotice: ({mode,cancel}) => { if (mode === 'checkpoint') cancel(); },
  });
  await f.controller.start();
  const quitting = f.controller.quit();
  assert.equal(await Promise.race([recovering.promise.then(() => 'waiting'),quitting.then(() => 'reopened')]),'waiting');
  assert.deepEqual(f.events,['started','drained','exit']);
  release.resolve();
  assert.equal(await quitting, false);
  assert.deepEqual(calls,['startup','checkpoint','recover','recover']);
  assert.deepEqual(f.events, ['started','drained','exit','started','visible']);
});

test('return after blocked checkpoint never starts a writer with an unresolved restore marker', async () => {
  let marker = false, checks = 0;
  const f = fixture({markers:() => marker,operation:async (mode, extra) => {
    if (mode === 'checkpoint') { marker = true; return {state:'blocked',pending:true}; }
    if (extra?.recoverOnly) checks++;
    return {state:'synced',pending:false};
  },failure:async phase => phase === 'checkpoint' ? 'cancel' : 'quit'});
  await f.controller.start();
  assert.equal(await f.controller.quit(),true);
  assert.equal(checks,1);
  assert.deepEqual(f.events,['started','drained','exit']);
});

test('a real immutable retry daemon holds off a requested restart until local recovery acquires the shared lease', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-reopen-lease-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const stateDir = path.join(root,'state'), dataDir = path.join(root,'data');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(path.join(dataDir,'chats'),{recursive:true});
  fs.writeFileSync(path.join(dataDir,'chats','fixture.json'),JSON.stringify({value:'saved locally'}));
  fs.writeFileSync(path.join(stateDir,'config.json'),JSON.stringify({schema:1,repo:'example/progress',
    base:null,data:dataDir,learning:path.join(root,'profile')}));
  const fixtureOffline = {connect:async () => { throw Object.assign(Error('offline'),{code:'ENETUNREACH'}); }};
  const operation = options => engine.runOperation({stateDir,dataDir,...options},fixtureOffline);
  assert.equal((await operation({mode:'checkpoint'})).state,'offline');
  const held = Promise.withResolvers(), release = Promise.withResolvers(), checking = Promise.withResolvers();
  const f = fixture({operation: (mode, extra) => operation(mode === 'startup' ? {mode,recoverOnly:true,...extra} : {mode}),
    busyNotice:({mode,cancel}) => mode === 'checkpoint' ? cancel() : checking.resolve()});
  await f.controller.start();
  const daemon = engine.runRetryDaemon({stateDir},{connect:async () => {
    held.resolve(); await release.promise; throw Error('fixture remote verification stopped');
  }});
  try {
    await held.promise;
    const quitting = f.controller.quit();
    assert.equal(await Promise.race([checking.promise.then(() => 'waiting'),quitting.then(() => 'reopened')]),'waiting');
    assert.deepEqual(f.events,['started','drained','exit']);
    release.resolve();
    assert.equal(await quitting,false);
    assert.deepEqual(f.events,['started','drained','exit','started','visible']);
  } finally { release.resolve(); await daemon; }
});

test('Escape on stop failure retries, and only the affirmative button waives the checkpoint', async () => {
  const {shutdownFailureChoice} = require('../electron/progress-sync/bridge.cjs');
  for (const [action, expected] of [['escape','retry'],['affirm','quit'],['dismiss','retry']]) {
    const dialog = {showMessageBox:async options => ({response:action === 'escape' ? options.cancelId
      : action === 'affirm' ? options.buttons.indexOf('Quit with local files') : -1})};
    assert.equal(await shutdownFailureChoice(dialog,'stop','Server exit is unconfirmed.'),expected);
  }
});

for (const spawned of [false,true]) test(`an undrained original cannot checkpoint after failed replacement (spawned=${spawned})`, async () => {
  const f = fixture();
  await f.controller.start();
  const original = f.ports.child(), replacement = new EventEmitter();
  let current = original;
  const events = [];
  f.ports.child = () => current;
  f.ports.drain = async child => {
    if (child === original) {
      events.push('original drain failed');
      current = null;
      return false;
    }
    assert.equal(child,replacement);
    events.push('replacement drained');
    return true;
  };
  f.ports.stop = async child => {
    assert.equal(child,replacement);
    current = null;
    events.push('replacement exited');
  };
  f.ports.failure = async phase => { assert.equal(phase,'drain'); events.push('return'); return 'cancel'; };
  f.ports.operation = async (mode, extra) => {
    events.push(extra?.recoverOnly ? 'verified local recovery' : mode);
    return {state:'synced',pending:false};
  };
  f.ports.startServer = async (_signal, onSpawn) => {
    if (spawned) { current = replacement; onSpawn(replacement); }
    events.push('reopen failed');
    throw Error('failed to reopen');
  };
  f.ports.notify = async message => { assert.match(message,/local files/i); events.push('notice'); };
  assert.equal(await f.controller.quit(),true);
  assert.deepEqual(events,['original drain failed','return','verified local recovery','reopen failed','notice',
    ...(spawned ? ['replacement drained','replacement exited'] : [])]);
});

test('a failed restart before spawning requires an affirmative waiver for a blocked final checkpoint', async () => {
  const notices = [];
  let decisions = 0;
  const f = fixture({notify: async message => notices.push(message),
    failure: async phase => { assert.equal(phase, 'checkpoint'); return ++decisions === 1 ? 'cancel' : 'quit'; }});
  f.ports.operation = async mode => ({state:mode === 'startup' ? 'synced' : 'blocked',pending:false});
  await f.controller.start();
  f.ports.startServer = () => { throw Error('restart failed'); };
  assert.equal(await f.controller.quit(),true);
  assert.equal(notices.length,1);
  assert.match(notices[0],/local files/i);
  assert.equal(decisions,2);
});

for (const spawned of [false,true]) test(`failed replacement (spawned=${spawned}) still queues the newest established work after a busy return`, async t => {
  const {requestServer,stopServer} = require('../electron/progress-sync/bridge.cjs');
  const {waitForOwnedServer} = require('../electron/dev-server-readiness.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-replacement-checkpoint-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const stateDir = path.join(root,'state'), dataDir = path.join(root,'data');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(path.join(dataDir,'chats'),{recursive:true});
  const chat = path.join(dataDir,'chats','fixture.json');
  fs.writeFileSync(path.join(stateDir,'config.json'),JSON.stringify({schema:1,repo:'example/progress',
    base:null,data:dataDir,learning:path.join(root,'profile')}));
  const offline = {connect:async () => { throw Object.assign(Error('offline'),{code:'ENETUNREACH'}); }};
  fs.writeFileSync(chat,JSON.stringify({answer:'previous checkpoint'}));
  assert.equal((await engine.runOperation({mode:'checkpoint',stateDir,dataDir},offline)).state,'offline');

  const f = fixture({busyNotice:({cancel}) => cancel()});
  await f.controller.start();
  fs.writeFileSync(chat,JSON.stringify({answer:'new session work'}));
  const originalChild = f.ports.child(), initialStop = f.ports.stop;
  let replacement, attempts = 0, drained = false;
  f.ports.startServer = async (_signal, onSpawn) => {
    if (!spawned) throw Error('failed before spawning');
    const entry = `
      const server = require('node:http').createServer(() => {});
      server.listen(0,'127.0.0.1',() => process.send({port:server.address().port}));
      process.on('message', ({type,id}) => {
        if (type === 'lh:progress-sync:drain') process.send({type:'lh:progress-sync:drained',id,ok:true});
      });
    `;
    replacement = spawn(process.execPath,['-e',entry],{stdio:['ignore','ignore','ignore','ipc']});
    onSpawn?.(replacement);
    const [{port}] = await once(replacement,'message');
    await waitForOwnedServer('http://127.0.0.1:'+port,{timeoutMs:100});
  };
  const current = f.ports.child;
  f.ports.child = () => replacement || current();
  f.ports.drain = async child => {
    if (child === originalChild) return true;
    drained = await requestServer(child,'drain',1000);
    return drained;
  };
  f.ports.stop = child => child === originalChild ? initialStop(child) : stopServer(child);
  f.ports.operation = async (mode, extra) => {
    if (mode === 'startup') assert.equal(extra.recoverOnly,true);
    if (mode === 'checkpoint') {
      if (++attempts === 1) return {state:'busy',pending:true};
      assert.equal(drained,spawned);
      if (spawned) assert.ok(replacement.exitCode !== null || replacement.signalCode !== null);
    }
    return engine.runOperation({mode,stateDir,dataDir,...extra},offline);
  };
  try {
    assert.equal(await f.controller.quit(),true);
    assert.equal(attempts,2,'busy made no snapshot; the joined replacement permits the required final checkpoint');
    const {entries} = JSON.parse(fs.readFileSync(path.join(stateDir,'outbox.json')));
    assert.equal(entries.length,2);
    const entry = entries[1];
    const saved = path.join(stateDir,'outbox',entry.id,'snapshot','data','chats','fixture.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(saved)),{answer:'new session work'});
  } finally { if (replacement && replacement.exitCode === null && replacement.signalCode === null) replacement.kill(); }
});

test('a vanished replacement that was spawned without a confirmed drain cannot authorize capture', async () => {
  let checks = 0, attempts = 0;
  const f = fixture({busyNotice:({cancel}) => cancel()});
  await f.controller.start();
  const original = f.ports.child();
  f.ports.operation = async mode => {
    if (mode === 'checkpoint') { checks++; return {state:'busy',pending:false}; }
    return {state:'synced',pending:false};
  };
  const gone = new EventEmitter();
  f.ports.startServer = (_signal, onSpawn) => { onSpawn?.(gone); throw Error('server vanished'); };
  f.ports.drain = async child => {
    if (child === original) return true;
    assert.equal(child,gone);
    attempts++;
    return false;
  };
  assert.equal(await f.controller.quit(),true);
  assert.equal(attempts,1);
  assert.equal(checks,1);
});
test('switching enabled uses the shared operation lock and preserves existing machine state', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(),'lh-switch-'));
  const config = {schema:1,repo:'example/progress',base:'a'.repeat(64),data:stateDir+'-data',learning:stateDir+'-learning',ghPath:'saved-tool'};
  const file = path.join(stateDir,'config.json'), lock = path.join(stateDir,'operation.lock');
  try {
    fs.writeFileSync(file, JSON.stringify(config));
    fs.mkdirSync(lock);
    assert.equal(engine.setSyncEnabled(stateDir,false,config.data).state,'busy');
    fs.rmdirSync(lock);
    assert.equal(engine.setSyncEnabled(stateDir,false,stateDir).state,'blocked');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),config);
    assert.equal(engine.setSyncEnabled(stateDir,false,config.data).state,'disabled');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),{...config,enabled:false});
  } finally { fs.rmSync(stateDir,{recursive:true,force:true}); }
});
test('worker requires matching result and exit, passing only runtime and credential-tool environment', async () => {
  const {runWorker} = require('../electron/progress-sync/bridge.cjs');
  const child = Object.assign(new EventEmitter(), {pid:123});
  let sent, launch;
  child.send = value => { sent = value; };
  const done = runWorker({workerPath:'fixture/worker.mjs',env:{PATH:'tools',OPENAI_API_KEY:'fake',LH_DESKTOP_API_SECRET:'fake',GH_TOKEN:'fake',NODE_OPTIONS:'fake'},
    spawn: (...args) => { launch = args; return child; }}, {mode:'startup'});
  let settled = false;
  done.then(() => { settled = true; });
  child.emit('message',{id:sent.id,result:{state:'offline',pending:false}});
  await tick(); assert.equal(settled,false);
  child.emit('exit',0,null);
  assert.deepEqual(await done,{state:'offline',pending:false});
  assert.deepEqual(launch[1],['fixture/worker.mjs']);
  assert.deepEqual(launch[2].env,{PATH:'tools',ELECTRON_RUN_AS_NODE:'1'});
});

test('real child must exit even after sending success; an overdue child is killed and joined before recovery', async () => {
  const {runWorker} = require('../electron/progress-sync/bridge.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-worker-barrier-'));
  const workerPath = path.join(root,'worker.cjs'), flag = path.join(root,'done');
  try {
    fs.writeFileSync(workerPath,`
      process.once('message', ({id,operation}) => {
        process.send({id,result:{state:'synced',pending:false}}, () => {
          if (operation.hang) return setInterval(() => {}, 50);
          setTimeout(() => { require('node:fs').writeFileSync(operation.flag,'finished'); process.disconnect(); }, 80);
        });
      });
    `);
    const result = await runWorker({workerPath}, {flag});
    assert.equal(result.state,'synced');
    assert.equal(fs.readFileSync(flag,'utf8'),'finished');
    await assert.rejects(runWorker({workerPath,timeoutMs:400}, {hang:true}), /stopped/);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('the real packaged worker contract handles an unconfigured profile without creating sync state', async () => {
  const {runWorker} = require('../electron/progress-sync/bridge.cjs');
  const stateDir = path.join(os.tmpdir(), 'lh-no-config-' + crypto.randomUUID());
  const workerPath = fileURLToPath(new URL('../electron/progress-sync/worker.mjs',import.meta.url));
  assert.deepEqual(await runWorker({workerPath}, {mode:'startup',stateDir,dataDir:stateDir+'-data'}),
    {state:'disabled',pending:false});
  assert.equal(fs.existsSync(stateDir),false);
});

test('new startup blocks on prior writer evidence, including corrupt evidence, without signaling a live PID', () => {
  const {checkPriorServer,authorizeServer,clearServerOwner} = require('../electron/progress-sync/bridge.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-owner-'));
  const nonce = crypto.randomUUID();
  try {
    let go;
    authorizeServer(root,{pid:process.pid,send(packet,callback) {
      assert.equal(checkPriorServer(root)?.state,'busy');
      go = packet;
      callback(null);
    }},nonce);
    assert.deepEqual(go,{type:'lh:progress-sync:go',nonce});
    clearServerOwner(root,'old-launch');
    assert.equal(checkPriorServer(root)?.state,'busy');
    clearServerOwner(root,nonce);
    assert.equal(checkPriorServer(root),null);
    for (const invalid of ['{','null','false','[]']) {
      fs.writeFileSync(path.join(root,'progress-sync-server.json'),invalid);
      assert.equal(checkPriorServer(root)?.state,'blocked');
    }
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('an orphan before go never runs the entry; after go a lost parent waits for admitted HTTP writes to finish', {timeout:15000}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-orphan-'));
  const repo = fileURLToPath(new URL('../',import.meta.url));
  const mark = path.join(root,'entry'), persisted = path.join(root,'done');
  const owner = pathToFileURL(path.join(repo,'electron','progress-sync-owner.mjs')).href;
  const preload = path.join(repo,'electron','progress-sync-ingress.cjs');
  const nonce = crypto.randomUUID(), children = [];
  const entry = `
    const fs = require('node:fs'), http = require('node:http');
    fs.writeFileSync(process.env.ENTRY,'started');
    const server = http.createServer(async (_req,res) => {
      process.send({writing:true});
      await new Promise(resolve => setTimeout(resolve,300));
      fs.writeFileSync(process.env.DONE,'persisted');
      res.end('done');
    });
    server.listen(0,'127.0.0.1',() => {
      globalThis.__lhProgressIngress.bind(server,server.address().port);
      const install = () => require('./src/server/progress-sync-shutdown.ts').installProgressSyncShutdown();
      if (process.env.LATE_INSTALL === 'yes') process.once('disconnect',() => setTimeout(install,75));
      else install();
      process.send({port:server.address().port});
    });
  `;
  function launch(lateInstall = false) {
    const child = spawn(process.execPath,['--require',preload,'--import',owner,'--import','tsx','-e',entry],{
      cwd:repo,stdio:['ignore','ignore','pipe','ipc'],env:{...process.env,LH_PROGRESS_SYNC_DESKTOP:'1',LH_PROGRESS_SYNC_OWNER:nonce,
        ENTRY:mark,DONE:persisted,LATE_INSTALL:lateInstall ? 'yes' : 'no',LH_DATA_DIR:path.join(root,'data')},
    });
    children.push(child);
    return child;
  }
  try {
    const first = launch(), abandoned = once(first,'exit');
    first.disconnect();
    assert.deepEqual(await abandoned,[0,null]);
    assert.equal(fs.existsSync(mark),false);
    for (const late of [false,true]) {
      const second = launch(late);
      const listening = once(second,'message');
      second.send({type:'lh:progress-sync:go',nonce});
      const [{port}] = await listening;
      assert.ok(port);
      const writing = once(second,'message'), exited = once(second,'exit');
      const request = fetch('http://127.0.0.1:'+port).catch(() => undefined);
      await writing;
      second.disconnect();
      assert.deepEqual(await exited,[0,null]);
      assert.equal(fs.readFileSync(persisted,'utf8'),'persisted');
      fs.unlinkSync(persisted);
      await request;
    }
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('menu import activates a machine state on next launch, preserving its baseline and using the selected repository', async () => {
  const {createDesktopSync} = require('../electron/progress-sync/bridge.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-menu-'));
  const dataDir = path.join(root,'data'), old = path.join(root,'unconfigured'), state = path.join(root,'transfer');
  const file = path.join(state,'config.json'), prefs = path.join(root,'progress-sync.json');
  const config = {schema:1,repo:'example/progress',base:'c'.repeat(64),data:dataDir,learning:path.join(root,'profile')};
  const opened = [], notices = [];
  const dialog = {showOpenDialog:async () => ({canceled:false,filePaths:[file]}),
    showMessageBox:async value => { notices.push(value.detail); return {response:0}; }};
  const options = {app:{getPath:() => root},dialog,shell:{openExternal: async link => opened.push(link)},dataDir,
    workerPath:fileURLToPath(new URL('../electron/progress-sync/worker.mjs',import.meta.url))};
  const item = (menu,label) => menu.submenu.find(entry => entry.label.startsWith(label)).click();
  try {
    fs.mkdirSync(state);
    fs.writeFileSync(file,JSON.stringify(config));
    fs.writeFileSync(prefs,JSON.stringify({stateDir:old}));
    const first = createDesktopSync(options);
    await item(first.menu,'Import');
    assert.deepEqual(JSON.parse(fs.readFileSync(prefs)),{stateDir:state});
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),config);
    await item(first.menu,'Open progress');
    assert.deepEqual(opened,[]);
    const second = createDesktopSync(options);
    await item(second.menu,'Open progress');
    assert.deepEqual(opened,['https://github.com/example/progress']);
    await item(second.menu,'Enable or disable');
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),{...config,enabled:false});
    fs.writeFileSync(path.join(state,'last-result.json'),JSON.stringify({state:'offline',pending:true,timestamp:'fixture-clock'}));
    await item(second.menu,'Sync status');
    assert.match(notices.at(-1),/fixture-clock/);
    assert.match(notices.at(-1),/awaiting delivery/);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('detached retry worker inherits approved tool paths and only its immutable state directory argument', async () => {
  const {startDaemon} = require('../electron/progress-sync/bridge.cjs');
  let packet, released = false;
  const env = {Path:'fixture-path',LH_AUTH_FILE:'private',ANTHROPIC_API_KEY:'fake',GITHUB_TOKEN:'fake'};
  const spawned = Object.assign(new EventEmitter(),{unref() { released = true; }});
  const done = startDaemon({workerPath:'fixture.mjs',env,spawn:(...args) => { packet = args; return spawned; }},
    'fixture-state',{gitPath:'fixture-git',ghPath:'fixture-gh'});
  spawned.emit('spawn');
  await done;
  assert.equal(released,true);
  assert.deepEqual(packet[1],['fixture.mjs','--daemon','fixture-state']);
  assert.equal(packet[2].detached,true);
  assert.equal(packet[2].stdio,'ignore');
  assert.deepEqual(packet[2].env,{Path:'fixture-path',ELECTRON_RUN_AS_NODE:'1',
    LEARNHARNESS_SYNC_GIT_PATH:'fixture-git',LEARNHARNESS_SYNC_GH_PATH:'fixture-gh'});
});

test('a missing explicitly imported state directory cannot be mistaken for an intentionally disabled first launch', async () => {
  const {createDesktopSync} = require('../electron/progress-sync/bridge.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-detached-state-'));
  try {
    fs.writeFileSync(path.join(root,'progress-sync.json'),JSON.stringify({stateDir:path.join(root,'missing')}));
    let started = false, warned = false;
    const bridge = createDesktopSync({app:{getPath:()=>root},dialog:{showMessageBox:async () => { warned = true; }},
      dataDir:path.join(root,'data'),workerPath:fileURLToPath(new URL('../electron/progress-sync/worker.mjs',import.meta.url)),
      startServer:async () => { started = true; }});
    assert.equal(await bridge.controller.start(),false);
    assert.equal(started,false);
    assert.equal(warned,true);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('even a paused imported profile waits for a surviving child before running the startup worker', {timeout:10000}, async () => {
  const {createDesktopSync,authorizeServer} = require('../electron/progress-sync/bridge.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-paused-owner-'));
  const stateDir = path.join(root,'state'), dataDir = path.join(root,'data');
  const previous = spawn(process.execPath,['-e','process.on("message",()=>{});'],{stdio:['ignore','ignore','ignore','ipc']});
  const previousExit = once(previous,'exit'), waiting = Promise.withResolvers();
  class Window extends EventEmitter {
    constructor() { super(); waiting.resolve(); }
    isDestroyed() { return false; }
    destroy() { this.emit('closed'); }
    loadURL() { return Promise.resolve(); }
    setMenu() {}
  }
  let started = false;
  try {
    fs.mkdirSync(stateDir);
    fs.writeFileSync(path.join(root,'progress-sync.json'),JSON.stringify({stateDir}));
    fs.writeFileSync(path.join(stateDir,'config.json'),JSON.stringify({schema:1,enabled:false,base:null,
      repo:'example/paused',data:dataDir,learning:path.join(root,'profile')}));
    await authorizeServer(root,previous,crypto.randomUUID());
    const bridge = createDesktopSync({app:{getPath:()=>root},BrowserWindow:Window,dialog:{},dataDir,
      workerPath:fileURLToPath(new URL('../electron/progress-sync/worker.mjs',import.meta.url)),
      startServer:async () => { started = true; }});
    const launch = bridge.controller.start();
    await waiting.promise;
    assert.equal(started,false);
    assert.equal(fs.existsSync(path.join(stateDir,'last-result.json')),false);
    previous.kill();
    await previousExit;
    assert.equal(await launch,true);
    assert.equal(started,true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir,'last-result.json'))).state,'disabled');
  } finally { if (previous.exitCode === null && previous.signalCode === null) previous.kill(); fs.rmSync(root,{recursive:true,force:true}); }
});

// Only external Electron surfaces, the standalone learning server, and its
// credential stores are replaced. main owns the real lifecycle listeners.
async function desktop(platform, {readinessPort, drainOK = true, exitGate} = {}) {
  const file = fileURLToPath(new URL('../electron/main.cjs',import.meta.url)), localRequire = createRequire(file);
  const {createController} = localRequire('./progress-sync/controller.cjs');
  const {requestServer,stopServer} = localRequire('./progress-sync/bridge.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lh-native-shell-'));
  const windows = [], operations = [], services = [], children = [], warnings = [];
  const checkpoint = Promise.withResolvers();
  const reopened = Promise.withResolvers();
  const finished = Promise.withResolvers(), termination = Promise.withResolvers();
  class Window extends EventEmitter {
    static getAllWindows() { return windows; }
    constructor() { super(); windows.push(this); this.webContents = Object.assign(new EventEmitter(),{setWindowOpenHandler() {}}); }
    loadURL() { if (children.length === 2) reopened.resolve(); }
    show() {} focus() {} isMinimized() { return false; }
  }
  const app = Object.assign(new EventEmitter(),{
    getPath: () => root, setName() {}, requestSingleInstanceLock: () => false, isPackaged: true,
    quit() {
      if (!this.listenerCount('before-quit')) return; // Fixture suppresses the module's automatic boot.
      let blocked = false;
      this.emit('before-quit',{preventDefault() { blocked = true; }});
      if (!blocked) finished.resolve();
    }, whenReady:async () => {}, exit() { throw Error('unexpected exit'); },
  });
  const electron = {app,BrowserWindow:Window,dialog:{showErrorBox: (_title,detail) => warnings.push(detail)}, shell:{},
    nativeTheme:{}, Menu:{buildFromTemplate: x => x,setApplicationMenu() {}},
    session:{defaultSession:{webRequest:{onBeforeSendHeaders() {}},setPermissionRequestHandler() {},setPermissionCheckHandler() {}}},
    ipcMain:{on() {},handle() {}}};
  function service() {
    const instance = {closed:false, ready:Promise.resolve(),close() { this.closed = true; },pause() {},resume() { assert.equal(this.closed,false); }};
    services.push(instance);
    return instance;
  }
  function spawn() {
    assert.ok(services.slice(-2).every(s => !s.closed));
    const child = Object.assign(new EventEmitter(),{pid:process.pid,connected:true,stdout:new EventEmitter(),stderr:new EventEmitter(),
      send(value, cb) {
        if (value.type === 'lh:progress-sync:drain') setImmediate(() => this.emit('message',{type:'lh:progress-sync:drained',id:value.id,ok:drainOK}));
        cb(null);
      },
      disconnect() { this.connected = false; this.emit('disconnect'); },
      kill() {
        termination.resolve();
        void Promise.resolve(exitGate).then(() => setImmediate(() => { this.exitCode = 0; this.connected = false; this.emit('exit',0,null); }));
      },
    });
    children.push(child);
    return child;
  }
  const context = createContext({URL,AbortController,console:{log() {}},setTimeout,clearTimeout,
    __dirname:path.dirname(file),process:Object.assign(new EventEmitter(),{argv:[],env:{},platform,resourcesPath:root}),
    require(id) {
      if (id === 'electron') return electron;
      if (id === 'node:child_process') return {spawn};
      if (id === './chatgpt.cjs') return {createChatGPT:service,fileStore:() => ({})};
      if (id === './subscriptions.cjs') return {createSubscriptions:service};
      if (id === './startup-messages.cjs') return {dismissalStore:() => ({}),startMessages:() => ({})};
      if (id === './progress-sync/bridge.cjs') return {...localRequire(id),createDesktopSync(ports) {
        assert.equal(ports.workerPath,path.join(root,'progress-sync','worker.mjs'));
        const controller = createController({...ports, markers:()=>false,daemon:async()=>{},notify:async()=>{},
          drain:child => requestServer(child,'drain',100),stop:stopServer, failure:async () => 'cancel',
          operation: async mode => {
            operations.push(mode);
            if (mode === 'startup') return {state:'synced',pending:false};
            assert.equal(children.at(-1).exitCode,0);
            return checkpoint.promise;
          },
        });
        return {controller,menu:{label:'Sync',submenu:[]}};
      }};
      return localRequire(id);
    },
  });
  let startup;
  try {
    runInContext(fs.readFileSync(file,'utf8'),context);
    if (readinessPort === undefined) {
      startup = runInContext('freePort = async () => 43210; waitUntilUp = async () => true; main()',context);
      await startup;
    } else {
      context.fixturePort = readinessPort;
      startup = runInContext('freePort = async () => fixturePort; main()',context);
    }
  } catch (error) { fs.rmSync(root,{recursive:true,force:true}); throw error; }
  return {app,windows,operations,services,children,warnings,checkpoint,reopened,root,startup,finished,termination};
}

for (const platform of ['darwin','win32']) test(platform + ' last-window behavior and returning to learning after stopping the server', async () => {
  const f = await desktop(platform);
  try {
    assert.deepEqual(f.operations,['startup']);
    f.windows.pop().emit('closed');
    f.app.emit('window-all-closed');
    if (platform === 'darwin') {
      await tick();
      assert.equal(f.children.length,1);
      f.app.emit('activate');
      assert.equal(f.windows.length,1);
      assert.deepEqual(f.operations,['startup']);
      f.app.quit();
    }
    f.app.quit();
    f.checkpoint.resolve({state:'conflict',pending:true});
    await f.reopened.promise;
    assert.deepEqual(f.warnings,[]);
    assert.deepEqual(f.operations,['startup','checkpoint','startup']);
    assert.equal(f.windows.length,1);
    assert.deepEqual(f.services.map(s => s.closed),[true,true,false,false]);
    assert.equal(f.children.length,2);
  } finally { fs.rmSync(f.root,{recursive:true,force:true}); }
});

test('quit cancels an owned readiness connection with no response headers and respects the partial server owner', async () => {
  for (const drainOK of [true,false]) {
    const accepted = Promise.withResolvers(), socketClosed = Promise.withResolvers(), releaseExit = Promise.withResolvers();
    const endpoint = http.createServer(req => { req.socket.once('close',socketClosed.resolve); accepted.resolve(); });
    endpoint.listen(0,'127.0.0.1');
    await once(endpoint,'listening');
    const f = await desktop('win32',{readinessPort:endpoint.address().port,drainOK,exitGate:releaseExit.promise});
    const marker = path.join(f.root,'progress-sync-server.json');
    let timer;
    try {
      await accepted.promise;
      assert.equal(fs.existsSync(marker),true);
      f.app.quit();
      const observed = await Promise.race([socketClosed.promise.then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false),600); })]);
      assert.equal(observed,true,'normal quit must release the hanging HTTP socket');
      if (drainOK) {
        await f.termination.promise;
        assert.equal(fs.existsSync(marker),true);
        releaseExit.resolve();
      }
      await f.finished.promise;
      await f.startup;
      assert.equal(fs.existsSync(marker),!drainOK);
      assert.deepEqual(f.windows,[]);
      assert.deepEqual(f.operations,['startup']);
      if (!drainOK) assert.equal(f.children[0].connected,false,'a partial server that cannot drain retains its orphan shutdown contract');
    } finally {
      clearTimeout(timer);
      releaseExit.resolve();
      endpoint.closeAllConnections();
      await new Promise(resolve => endpoint.close(resolve));
      fs.rmSync(f.root,{recursive:true,force:true});
    }
  }
});

test('owned readiness has a total deadline even after the endpoint accepts the request', async () => {
  const {waitForOwnedServer} = require('../electron/dev-server-readiness.cjs');
  let requests = 0;
  const endpoint = http.createServer(() => { requests++; });
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  try {
    await assert.rejects(waitForOwnedServer('http://127.0.0.1:' + endpoint.address().port,{timeoutMs:100}),
      /Learning server .* did not respond within 100ms/);
    assert.equal(requests,1);
  } finally { endpoint.closeAllConnections(); await new Promise(resolve => endpoint.close(resolve)); }
});
