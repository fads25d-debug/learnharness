const {spawn: spawnChild} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {createController} = require('./controller.cjs');

// The sync process uses the OS credential manager/gh login. Never inherit
// model providers, desktop capabilities, NODE_OPTIONS or token overrides.
const allowedEnvironment = new Set([
  'PATH','PATHEXT','HOME','USERPROFILE','HOMEDRIVE','HOMEPATH','SYSTEMROOT','WINDIR','COMSPEC',
  'TEMP','TMP','TMPDIR','APPDATA','LOCALAPPDATA','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMW6432',
  'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS','GH_CONFIG_DIR',
  'LANG','LC_ALL','LC_CTYPE',
]);
function workerEnvironment(env = process.env) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => allowedEnvironment.has(key.toUpperCase())));
  return {...clean, ELECTRON_RUN_AS_NODE:'1'};
}

function runWorker({workerPath, env, spawn = spawnChild, timeoutMs = 120000}, operation) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const child = spawn(process.execPath, [workerPath], {
      env: workerEnvironment(env), stdio:['ignore','ignore','ignore','ipc'], windowsHide:true,
    });
    let result;
    let failed = false;
    function terminate() {
      failed = true;
      try { child.kill('SIGKILL'); } catch { /* Wait for confirmed process exit. */ }
    }
    const timeout = setTimeout(terminate, timeoutMs);
    child.on('message', response => {
      if (response?.id === id && response.result && typeof response.result.state === 'string') result = response.result;
    });
    function finish(code) {
      clearTimeout(timeout);
      if (code === 0 && result && !failed) resolve(result);
      else reject(Error('The progress sync worker stopped before confirming its operation.'));
    }
    child.once('error', () => {
      failed = true;
      if (!child.pid) finish(null); // Spawn failure has no process to join.
    });
    child.once('exit', finish);
    try { child.send({id, operation}, error => { if (error) terminate(); }); }
    catch { terminate(); }
  });
}

function startDaemon({workerPath, env, spawn = spawnChild}, stateDir, {gitPath, ghPath}) {
  const clean = workerEnvironment(env);
  if (gitPath) clean.LEARNHARNESS_SYNC_GIT_PATH = gitPath;
  if (ghPath) clean.LEARNHARNESS_SYNC_GH_PATH = ghPath;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath,'--daemon',stateDir], {
      env:clean, detached:true, stdio:'ignore', windowsHide:true,
    });
    child.once('error', () => reject(Error('Could not launch the background sync worker.')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function requestServer(child, action, timeoutMs = 20000) {
  return new Promise(resolve => {
    if (!child?.connected) return resolve(false);
    const id = randomUUID();
    const type = 'lh:progress-sync:' + action;
    const responseType = type + (action === 'resume' ? 'd' : 'ed');
    function message(value) {
      if (value?.type === responseType && value.id === id) finish(value.ok === true);
    }
    function failed() { finish(false); }
    function finish(ok) {
      clearTimeout(timeout);
      child.off('message', message);
      child.off('exit', failed);
      child.off('disconnect', failed);
      resolve(ok);
    }
    const timeout = setTimeout(failed, timeoutMs + 2000);
    child.on('message', message);
    child.once('exit', failed);
    child.once('disconnect', failed);
    try { child.send({type,id,timeoutMs}, err => { if (err) failed(); }); }
    catch { failed(); }
  });
}

function stopServer(child) {
  return new Promise((resolve, reject) => {
    if (child.exitCode != null || child.signalCode != null) return resolve();
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    const limit = setTimeout(() => {
      cleanup();
      reject(Error('Could not confirm that the learning server exited.'));
    }, 10000);
    function exited() { cleanup(); resolve(); }
    function cleanup() {
      clearTimeout(force);
      clearTimeout(limit);
      child.off('exit', exited);
    }
    child.once('exit', exited);
    try { child.kill('SIGTERM'); } catch { cleanup(); reject(Error('Could not stop the learning server.')); }
  });
}

function readRecord(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw Error('Expected a regular sync file.');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw Error('Expected a sync record.');
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function writeRecord(file, record) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp,JSON.stringify(record)+'\n',{mode:0o600,flag:'wx',flush:true});
    fs.renameSync(tmp,file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file),'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  } finally { fs.rmSync(tmp,{force:true}); }
}

function checkPriorServer(userData) {
  try {
    const owner = readRecord(path.join(userData,'progress-sync-server.json'));
    if (!owner) return null;
    if (owner.schema !== 1 || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
        typeof owner.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(owner.nonce)) throw Error('Invalid server owner');
    try { process.kill(owner.pid,0); }
    catch (error) { if (error.code === 'ESRCH') return null; }
    return {state:'busy',pending:false,message:'Waiting for the previous learning server to exit.'};
  } catch {
    return {state:'blocked',pending:false,message:'The previous learning server ownership could not be verified.'};
  }
}
function authorizeServer(userData, child, nonce) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) throw Error('Learning server did not start.');
  writeRecord(path.join(userData,'progress-sync-server.json'),{schema:1,pid:child.pid,nonce});
  return new Promise((resolve,reject) => {
    child.send({type:'lh:progress-sync:go',nonce},error => error ? reject(error) : resolve());
  });
}
function clearServerOwner(userData, nonce) {
  const file = path.join(userData,'progress-sync-server.json');
  try {
    if (readRecord(file)?.nonce === nonce) fs.unlinkSync(file);
  } catch { /* The next launch validates any remaining marker. */ }
}
function defaultStateDir(app, env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(app.getPath('home'),'AppData','Local'),'LearnHarnessTransfer');
  }
  return path.join(app.getPath('appData'),'LearnHarnessTransfer');
}
function readRepo(value) {
  const repo = String(value || '').replace(/^https:\/\/github\.com\//,'').replace(/\.git$/,'');
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(repo)) throw Error('Choose a configuration with a GitHub owner/repository.');
  return repo;
}
// An unparented macOS message box blocks the main loop, including the timer
// that retries the lock. A modeless window works before the first learning
// window exists and after the last Windows window has closed.
function showBusyWindow(BrowserWindow, {mode, signal, cancel}) {
  const win = new BrowserWindow({width:460,height:190,title:'Progress Sync',resizable:false,
    webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:false}});
  win.setMenu(null);
  const startup = mode === 'startup';
  let description = 'Your latest progress will be saved when the transfer finishes. Close this window to request a return to learning.';
  if (startup) description = 'Learning will open when the profile is ready. Close this window to exit LearnHarness.';
  if (mode === 'recovery') description = 'Learning will reopen after the local profile can be verified. Close this window for recovery options.';
  const html = '<meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>body{font:16px/1.5 system-ui;margin:22px}p{margin:8px 0}</style>' +
    '<strong>Waiting for another sync operation</strong><p>' + description + '</p>';
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => { if (!win.isDestroyed()) win.destroy(); });
  const dismiss = () => { if (!win.isDestroyed()) win.destroy(); };
  signal.addEventListener('abort', dismiss, {once:true});
  win.once('closed', () => {
    signal.removeEventListener('abort', dismiss);
    if (!signal.aborted) cancel();
  });
}

async function shutdownFailureChoice(dialog, phase, detail) {
  const retryOnly = phase === 'stop' || phase === 'recovery';
  const buttons = ['Retry', retryOnly ? 'Quit with local files' : 'Return to learning'];
  if (phase === 'checkpoint') buttons.push('Quit with local files');
  const message = phase === 'recovery' ? 'The profile is not ready to reopen.'
    : phase === 'checkpoint' ? 'The newest checkpoint is unconfirmed.' : 'Learning activity has not stopped safely.';
  const {response} = await dialog.showMessageBox({type:'warning',title:'Progress Sync',
    message, detail, buttons, defaultId:0, cancelId:retryOnly ? 0 : 1});
  if (buttons[response] === 'Quit with local files') return 'quit';
  if (buttons[response] === 'Return to learning') return 'cancel';
  return 'retry';
}

function createDesktopSync({app, dialog, shell, BrowserWindow, Notification, dataDir, workerPath, ...server}) {
  const localFile = path.join(app.getPath('userData'), 'progress-sync.json');
  const prefs = readRecord(localFile) ?? {};
  if (prefs.stateDir !== undefined && !path.isAbsolute(prefs.stateDir)) throw Error('Invalid local progress sync directory.');
  const stateDir = prefs.stateDir || defaultStateDir(app);
  const configFile = path.join(stateDir,'config.json');
  const tools = Object.fromEntries(['gitPath','ghPath'].filter(k => typeof prefs[k] === 'string' && path.isAbsolute(prefs[k])).map(k => [k,prefs[k]]));
  const options = {workerPath};
  const notify = detail => dialog.showMessageBox({type:'info', title:'Progress Sync', message:'Progress Sync', detail, buttons:['OK']});
  let latestNotice;
  function report(message) {
    latestNotice = message;
    try {
      if (Notification?.isSupported()) new Notification({title:'LearnHarness Progress Sync',body:message}).show();
    } catch { /* The same startup notice is available in Sync status. */ }
  }
  const daemon = () => startDaemon(options,stateDir,tools);
  let expectsConfig = !!prefs.stateDir;
  async function operation(mode, extra) {
    if (mode === 'startup') {
      const prior = checkPriorServer(app.getPath('userData'));
      if (prior) return prior;
    }
    const result = await runWorker(options,{mode,stateDir,compatibilityVersion:'0.8.0',...tools,
      ...(mode !== 'retry' ? {dataDir} : {}), ...extra});
    if (result.repository) expectsConfig = true;
    if (expectsConfig && result.state === 'disabled' && !result.repository) {
      return {state:'blocked',pending:false,message:'The configured transfer state is unavailable. Reconnect its directory and try again.'};
    }
    return result;
  }
  function markers() {
    return ['pending-restore.json','restore-intent.json'].some(file => {
      try { fs.lstatSync(path.join(stateDir,file)); return true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
    });
  }
  const controller = createController({...server, operation, markers, daemon, notify, report,
    drain: child => requestServer(child,'drain'),
    resume: child => requestServer(child,'resume'),
    stop: stopServer,
    busyNotice: options => showBusyWindow(BrowserWindow, options),
    failure: (phase, detail) => shutdownFailureChoice(dialog, phase, detail),
  });
  let menuAction;
  function action(fn) {
    return () => {
      if (controller.quitting || menuAction) return;
      menuAction = Promise.resolve().then(fn).catch(() => notify('Cannot read or change the sync configuration. Check the selected file and its permissions.')).finally(() => { menuAction = undefined; });
      return menuAction;
    };
  }
  function status() {
    const config = readRecord(configFile);
    const result = readRecord(path.join(stateDir,'last-result.json'));
    if (!config) return 'Choose Import machine configuration to connect an existing private progress repository.';
    const lines = [readRepo(config.repo),config.enabled === false ? 'Sync is disabled.' : 'Sync is enabled.'];
    if (latestNotice) lines.push('At launch: ' + latestNotice);
    if (result) {
      lines.push('Last operation: ' + result.state + (result.timestamp ? ' (' + result.timestamp + ')' : ''));
      if (result.message) lines.push(result.message);
      if (result.pending) lines.push('Saved snapshots are awaiting delivery.');
    }
    return lines.join('\n');
  }
  const menu = {label:'Sync',submenu:[
    {label:'Sync status…',click:action(() => notify(status()))},
    {label:'Enable or disable sync…',click:action(async () => {
      const config = readRecord(configFile);
      if (!config) return notify(status());
      const enabled = config.enabled === false;
      const {response} = await dialog.showMessageBox({message: enabled ? 'Enable progress sync?' : 'Pause progress sync?',
        detail:readRepo(config.repo),buttons:[enabled ? 'Enable' : 'Pause','Cancel'],defaultId:0,cancelId:1});
      if (response !== 0 || controller.quitting) return;
      const result = await operation('configure',{enabled});
      if (enabled && result.state === 'synced' && result.pending) await daemon();
      await notify(result.message || (result.state === 'disabled' ? 'Progress sync is paused.' : 'Progress sync is enabled.'));
    })},
    {label:'Retry saved uploads',click:action(async () => {
      const config = readRecord(configFile);
      if (!config || config.enabled === false) return notify(status());
      await daemon();
      await notify('Checking saved snapshots for delivery. See Sync status for the latest result.');
    })},
    {label:'Open progress repository',click:action(async () => {
      const config = readRecord(configFile);
      if (!config) return notify(status());
      await shell.openExternal('https://github.com/' + readRepo(config.repo));
    })},
    {label:'Import machine configuration…',click:action(async () => {
      const selection = await dialog.showOpenDialog({title:'Choose the machine transfer config.json',properties:['openFile'],filters:[{name:'JSON',extensions:['json']}]});
      if (selection.canceled || controller.quitting) return;
      const selected = selection.filePaths[0];
      if (path.basename(selected) !== 'config.json') return notify('Choose the config.json in your existing transfer state directory.');
      const config = readRecord(selected);
      if (config?.schema !== 1 || typeof config.data !== 'string' || !path.isAbsolute(config.data) || path.relative(dataDir,config.data) ||
          typeof config.learning !== 'string' || !path.isAbsolute(config.learning) || !(config.base === null || /^[a-f0-9]{64}$/.test(config.base))) {
        return notify('Choose a machine configuration for this desktop data directory.');
      }
      const repo = readRepo(config.repo);
      if (!path.relative(stateDir,path.dirname(selected))) return notify('This desktop already uses ' + repo + '.');
      if (readRecord(configFile) || markers() || fs.existsSync(path.join(stateDir,'outbox.json'))) {
        return notify('This desktop already has sync state. Keep its configuration, queued snapshots and backups together.');
      }
      const saved = {...prefs,stateDir:path.dirname(selected)};
      writeRecord(localFile,saved);
      await notify('Imported ' + repo + '. Quit and reopen LearnHarness to check the cloud copy before learning.');
    })},
  ]};
  return {controller,menu};
}

module.exports = {runWorker,startDaemon,requestServer,stopServer,createDesktopSync,showBusyWindow,
  authorizeServer,checkPriorServer,clearServerOwner,shutdownFailureChoice};
