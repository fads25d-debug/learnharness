#!/usr/bin/env node
// No dependencies. Requires Node >=20 (or LearnHarness's Electron Node) and Git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';

const MANAGED=['chats','graph','prompts','core-plugin-data'];
const PROFILES=['learner-profile.json','teaching-rules.txt','progress.json','start-english.txt'];
const FILE_LIMIT=90*1024*1024, TOTAL_LIMIT=512*1024*1024;
const SHA=/^[a-f0-9]{64}$/;
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const json=v=>JSON.stringify(sort(v),null,2)+'\n';
function sort(v) {return Array.isArray(v)?v.map(sort):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sort(v[k])])):v;}
function fail(message) {throw new Error(message);}
function exists(p) {try {fs.lstatSync(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
function child(root,relative) {const target=path.resolve(root,relative);const rel=path.relative(path.resolve(root),target);if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))fail('Unsafe path outside selected root');return target;}
function noLinks(root) {
  if(!exists(root))return;
  const stat=fs.lstatSync(root);if(stat.isSymbolicLink())fail('Symbolic link/symlink refused: '+path.basename(root));
  if(stat.isDirectory())for(const item of fs.readdirSync(root))noLinks(child(root,item));
  else if(!stat.isFile())fail('Non-regular file refused');
}
function removeUnder(root,relative) {const target=child(root,relative);noLinks(target);fs.rmSync(target,{recursive:true,force:true});}
function copy(from,to) {noLinks(from);fs.mkdirSync(path.dirname(to),{recursive:true});fs.cpSync(from,to,{recursive:true,errorOnExist:true,force:false});}
export function syncDirectory(directory) {
  // Node cannot open directory handles for fsync on Windows.
  if(process.platform==='win32')return;
  const fd=fs.openSync(directory,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
export function atomic(file,text) {
  const directory=path.dirname(file);
  fs.mkdirSync(directory,{recursive:true});
  const temp=file+'.'+crypto.randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temp,text,{mode:0o600,flag:'wx',flush:true});
    fs.renameSync(temp,file);
    syncDirectory(directory);
  } finally {fs.rmSync(temp,{force:true});}
}
function parseJSON(text,file) {try{return JSON.parse(text);}catch{fail('Invalid JSON: '+file);}}

export function validateRelative(name) {
  if(typeof name!=='string'||!name||name.includes('\\')||name.startsWith('/')||name!==path.posix.normalize(name))fail('Unsafe snapshot path');
  for(const part of name.split('/'))if(!part||part==='.'||part==='..'||/[\x00-\x1f:<>"|?*]/.test(part)||/[. ]$/.test(part)||/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))fail('Unsafe cross-platform path');
  const parts=name.split('/');
  const allowed=(name==='data/settings.json')||(parts[0]==='data'&&MANAGED.includes(parts[1])&&parts.length>=3)||(parts[0]==='learning'&&parts.length===2&&PROFILES.includes(parts[1]));
  if(!allowed)fail('Path is not transferable: '+name);
  if(parts.some(p=>/^(?:\.env(?:\..*)?|auth(?:\.json)?|.*credentials.*|id_rsa|id_ed25519)$/i.test(p)||/\.(?:pem|p12|pfx|key)$/i.test(p)))fail('Credential/secret file refused: '+name);
  if(parts[1]==='chats'&&!name.endsWith('.json'))fail('Unknown chat file path: '+name);
  if(parts[1]==='graph'&&!/\.jsonl?$/.test(name))fail('Unknown graph file path: '+name);
  if(parts[1]==='prompts'&&!name.endsWith('.md'))fail('Unknown prompt file path: '+name);
  return name;
}
function secretCheck(buffer,name) {
  const s=buffer.toString('utf8');
  if(/-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b/.test(s)||/"(?:access_token|refresh_token|id_token|api_key|client_secret|password)"\s*:\s*"[^"\s][^"]{7,}"/i.test(s))fail('Possible credential/secret in '+name+'; nothing uploaded');
}
export function validateFiles(files) {
  const names=new Set();let total=0;
  for(const [name,buffer] of Object.entries(files)) {
    validateRelative(name);const folded=name.normalize('NFC').toLowerCase();if(names.has(folded))fail('Cross-platform filename collision');names.add(folded);
    if(!Buffer.isBuffer(buffer)||buffer.length>FILE_LIMIT||(total+=buffer.length)>TOTAL_LIMIT)fail('Snapshot exceeds GitHub transfer size limits');
    secretCheck(buffer,name);
    if(name.endsWith('.json'))parseJSON(buffer.toString('utf8'),name);
    if(name.endsWith('.jsonl'))for(const line of buffer.toString('utf8').split(/\r?\n/))if(line.trim())parseJSON(line,name);
  }
  if(!Object.hasOwn(files,'data/settings.json'))fail('Portable settings record is required');
  const prefs=parseJSON(files['data/settings.json'].toString('utf8'),'portable settings');
  if(!prefs||Array.isArray(prefs)||prefs.version!==1||Object.keys(prefs).some(k=>!['version','models','agent'].includes(k))||
    (prefs.agent&&(typeof prefs.agent!=='object'||Array.isArray(prefs.agent)||Object.keys(prefs.agent).some(k=>k!=='prompts'))))fail('Invalid portable settings');
}
function mapStrings(v,fn) {return typeof v==='string'?fn(v):Array.isArray(v)?v.map(x=>mapStrings(x,fn)):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,mapStrings(x,fn)])):v;}
function transform(buffer,name,roots,decode=false,names=[]) {
  // Replace only exact known transferable paths, longest first. Never rewrite prose tails.
  const pairs=[];
  for(const [root,token,prefix] of [[roots.data,'@@LEARNHARNESS_DATA@@','data/'],[roots.learning,'@@LEARNING_DIR@@','learning/']]) {
    const suffixes=new Set(['']);
    for(const file of names.filter(n=>n.startsWith(prefix))) {let rel=file.slice(prefix.length);while(rel&&rel!=='.'){suffixes.add(rel);rel=path.posix.dirname(rel);}}
    for(const suffix of suffixes) {
      const local=path.resolve(root,...(suffix?suffix.split('/'):[])),portable=token+(suffix?'/'+suffix:'');
      if(decode)pairs.push([portable,local]);
      else for(const spelling of new Set([local,local.replaceAll('\\','/'),local.replaceAll('/','\\')]))pairs.push([spelling,portable]);
    }
  }
  pairs.sort((a,b)=>b[0].length-a[0].length);
  const replace=s=>{for(const [from,to] of pairs)s=s.split(from).join(to);return s;};
  if(name.endsWith('.json'))return Buffer.from(json(mapStrings(parseJSON(buffer.toString('utf8'),name),replace)));
  if(name.endsWith('.jsonl'))return Buffer.from(buffer.toString('utf8').split(/\r?\n/).filter(x=>x.trim()).map(x=>JSON.stringify(sort(mapStrings(parseJSON(x,name),replace)))).join('\n')+(buffer.length?'\n':''));
  if(/\.(md|txt)$/.test(name))return Buffer.from(replace(buffer.toString('utf8')));
  return buffer;
}
function walk(root,prefix,files) {
  if(!exists(root))return;noLinks(root);
  function visit(dir,rel) {for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {const name=rel+'/'+entry.name;const file=child(dir,entry.name);if(entry.isDirectory())visit(file,name);else {validateRelative(name);if(fs.statSync(file).size>FILE_LIMIT)fail('File too large for transfer: '+name);files[name]=fs.readFileSync(file);}}}
  if(!fs.statSync(root).isDirectory())fail('Expected data directory: '+prefix);visit(root,prefix);
}
function digestFiles(files) {return hash(Object.keys(files).sort().map(name=>name+'\0'+hash(files[name])+'\n').join(''));}
export function capture(roots) {
  checkedRoots(roots);
  noLinks(roots.data);noLinks(roots.learning);
  const files={};for(const name of MANAGED)walk(path.join(roots.data,name),'data/'+name,files);
  const settingsFile=path.join(roots.data,'settings.json');const settings=exists(settingsFile)?parseJSON(fs.readFileSync(settingsFile,'utf8'),'settings.json'):{};
  const portable={version:1};if(settings.models)portable.models=settings.models;if(settings.agent?.prompts)portable.agent={prompts:settings.agent.prompts};
  files['data/settings.json']=Buffer.from(json(portable));
  for(const name of PROFILES){const file=path.join(roots.learning,name);if(exists(file)){if(!fs.statSync(file).isFile())fail('Expected profile file');files['learning/'+name]=fs.readFileSync(file);}}
  for(const name of Object.keys(files))files[name]=transform(files[name],name,roots,false,Object.keys(files));
  validateFiles(files);return {files,digest:digestFiles(files),appVersion:roots.appVersion??null};
}
export function hasLocal(snapshot) {
  if (Object.keys(snapshot.files).length > 1) return true;
  const portable = parseJSON(snapshot.files['data/settings.json'].toString('utf8'), 'portable settings');
  return Object.keys(portable.models ?? {}).length > 0 || Object.keys(portable.agent?.prompts ?? {}).length > 0;
}
export function writeSnapshot(checkout,snapshot,{durable=false}={}) {
  validateFiles(snapshot.files);removeUnder(checkout,'snapshot');const dir=child(checkout,'snapshot');fs.mkdirSync(dir,{recursive:true});
  for(const [name,buffer] of Object.entries(snapshot.files)){const target=child(dir,name);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,buffer,{mode:0o600,flush:durable});}
  atomic(path.join(dir,'manifest.json'),json({schema:1,appVersion:snapshot.appVersion??null,digest:digestFiles(snapshot.files),files:Object.fromEntries(Object.keys(snapshot.files).sort().map(name=>[name,hash(snapshot.files[name])]))}));
  if(durable) {
    const directories=new Set([dir,checkout]);
    for(const name of Object.keys(snapshot.files)) {
      for(let folder=path.dirname(child(dir,name));!directories.has(folder);folder=path.dirname(folder))directories.add(folder);
    }
    for(const folder of Array.from(directories).sort((a,b)=>b.length-a.length))syncDirectory(folder);
  }
}
export function readSnapshot(checkout) {
  const dir=child(checkout,'snapshot');if(!exists(dir))return null;noLinks(dir);
  const manifest=parseJSON(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'),'manifest.json');
  if(manifest.schema!==1||!SHA.test(manifest.digest)||!manifest.files||typeof manifest.files!=='object'||Array.isArray(manifest.files))fail('Invalid snapshot manifest');
  const files={};for(const [name,expected] of Object.entries(manifest.files)){validateRelative(name);if(!SHA.test(expected))fail('Invalid checksum');const file=child(dir,name);if(fs.statSync(file).size>FILE_LIMIT)fail('File too large');files[name]=fs.readFileSync(file);if(hash(files[name])!==expected)fail('Snapshot checksum mismatch: '+name);}
  const actual=[];function list(p,rel=''){for(const entry of fs.readdirSync(p,{withFileTypes:true})){const name=rel?rel+'/'+entry.name:entry.name;if(entry.isDirectory())list(child(p,entry.name),name);else actual.push(name);}}list(dir);
  if(actual.some(x=>x!=='manifest.json'&&!Object.hasOwn(files,x)))fail('Unexpected file in snapshot');
  validateFiles(files);if(digestFiles(files)!==manifest.digest)fail('Snapshot hash mismatch');
  return {files,digest:manifest.digest,appVersion:manifest.appVersion??null};
}
function targets(roots) {return [...MANAGED,'settings.json','jobs'].map(name=>({relative:'data/'+name,root:roots.data,name})).concat(PROFILES.map(name=>({relative:'learning/'+name,root:roots.learning,name})));}

export function checkedDirectory(directory) {
  if (!path.isAbsolute(directory)) fail('Restore directories must be absolute');
  let absolute = path.normalize(directory);
  // macOS exposes two system-owned aliases for its temporary directories.
  const macAlias = process.platform === 'darwin' && absolute.match(/^\/(var|tmp)(?=\/|$)/)?.[0];
  if (macAlias && fs.realpathSync.native(macAlias) === '/private' + macAlias) absolute = '/private' + absolute;
  const {root} = path.parse(absolute);
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const [index, part] of parts.entries()) {
    const next = path.join(current, part);
    if (!exists(next)) return path.join(fs.realpathSync.native(current), ...parts.slice(index));
    if (!fs.lstatSync(next).isDirectory()) fail('Redirected or invalid restore directory');
    current = next;
  }
  return fs.realpathSync.native(current);
}

export function checkedRoots(roots) {
  const physical = {data: checkedDirectory(roots.data), learning: checkedDirectory(roots.learning), state: checkedDirectory(roots.state)};
  const paths = Object.values(physical);
  for (const [index, parent] of paths.entries()) {
    for (const other of paths.slice(index + 1)) {
      if ([path.relative(parent, other), path.relative(other, parent)].some(relative =>
        !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
        fail('Restore directories must be separate');
      }
    }
  }
  return physical;
}

function treeDigest(target, buffer, flush) {
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(target).sort().map(name => [name, treeDigest(child(target, name), buffer, flush)]);
    if (flush) syncDirectory(target);
    return 'directory:' + hash(JSON.stringify(entries));
  }
  if (!stat.isFile()) fail('Symbolic link or non-regular file in restore');
  const fd = fs.openSync(target, flush && process.platform === 'win32' ? 'r+' : 'r');
  try {
    if (flush) fs.fsyncSync(fd);
    const digest = crypto.createHash('sha256');
    let length;
    while ((length = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, length));
    return 'file:' + digest.digest('hex');
  } finally { fs.closeSync(fd); }
}

function describeTargets(items, locate, flush = false) {
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const entries = {};
  for (const item of items) {
    const target = locate(item);
    if (exists(target)) entries[item.relative] = treeDigest(target, buffer, flush);
  }
  return entries;
}

function directoriesToFlush(directories) {
  const changed = new Set();
  for (const directory of directories) {
    let current = directory;
    changed.add(current);
    while (!exists(current)) {
      current = path.dirname(current);
      changed.add(current);
    }
  }
  return [...changed].sort((a, b) => b.length - a.length);
}

function flushDirectories(directories) {
  for (const directory of directories) if (exists(directory)) syncDirectory(directory);
}

function installTargets(roots, source, expected, afterReplace) {
  const items = targets(roots);
  const local = item => child(item.root, item.name);
  const directories = directoriesToFlush([roots.data, roots.learning]);
  // Validate all current targets before the first removal, including later targets in the loop.
  for (const item of items) noLinks(local(item));
  let replaced = 0;
  for (const item of items) {
    removeUnder(item.root, item.name);
    if (Object.hasOwn(expected, item.relative)) copy(child(source, item.relative), local(item));
    afterReplace?.(++replaced);
  }
  if (json(describeTargets(items, local, true)) !== json(expected)) fail('Installed restore data failed verification');
  flushDirectories(directories);
}

function restoreBackup(roots, marker) {
  const current = checkedRoots(roots);
  const relative = typeof marker.backup === 'string' && marker.backup.replaceAll('\\', '/');
  if (!relative || !/^backups\/[\w.-]+$/.test(relative)) fail('Invalid recovery marker');
  const backup = child(roots.state, relative);
  const physicalBackup = checkedDirectory(backup);
  if (path.relative(current.state, physicalBackup).replaceAll('\\', '/') !== relative) {
    fail('Restore backup is outside the sync state');
  }
  noLinks(backup);
  const contents = fs.readFileSync(child(backup, 'backup.json'));
  const record = parseJSON(contents.toString('utf8'), 'backup.json');
  const items = targets(roots);
  const entries = describeTargets(items, item => child(backup, item.relative));
  if (marker.schema === 2) {
    if (json(marker.roots) !== json(current) || marker.backupDigest !== hash(contents) ||
        record.schema !== 2 || json(entries) !== json(record.entries)) fail('Restore backup verification failed');
  } else if (marker.schema !== 1 || record.schema !== 1 || !Array.isArray(record.present) ||
      json(Object.keys(entries).sort()) !== json([...record.present].sort())) {
    fail('Incomplete legacy backup; refusing recovery');
  }
  installTargets(roots, backup, entries);
  return backup;
}

function clearRecoveryMarker(pending) {
  fs.unlinkSync(pending);
  syncDirectory(path.dirname(pending));
}

function stageRestore(snapshot, roots, stage) {
  const settings = path.join(roots.data, 'settings.json');
  const previous = exists(settings) ? parseJSON(fs.readFileSync(settings, 'utf8'), 'local settings') : {};
  const portable = parseJSON(snapshot.files['data/settings.json'].toString('utf8'), 'portable settings');
  const names = Object.keys(snapshot.files);
  for (const [name, buffer] of Object.entries(snapshot.files)) {
    if (name === 'data/settings.json') continue;
    const output = child(stage, name);
    fs.mkdirSync(path.dirname(output), {recursive: true});
    fs.writeFileSync(output, transform(buffer, name, roots, true, names), {mode: 0o600});
  }
  delete previous.models;
  if (portable.models) previous.models = portable.models;
  previous.agent ??= {};
  delete previous.agent.prompts;
  if (portable.agent?.prompts) previous.agent.prompts = portable.agent.prompts;
  previous.version ??= 1;
  atomic(path.join(stage, 'data/settings.json'), json(previous));
}

export function restore(snapshot, roots, options = {}) {
  validateFiles(snapshot.files);
  if (snapshot.digest !== digestFiles(snapshot.files)) fail('Snapshot hash mismatch');
  const physical = checkedRoots(roots);
  const pending = path.join(roots.state, 'pending-restore.json');
  if (exists(pending)) fail('Interrupted restore exists; run recover first');
  noLinks(roots.data);
  noLinks(roots.learning);
  noLinks(roots.state);
  const stateDirectories = directoriesToFlush([roots.state]);
  const backup = child(roots.state, 'backups/' + new Date().toISOString().replaceAll(/[:.]/g, '-') + '-' + crypto.randomUUID());
  fs.mkdirSync(backup, {recursive: true, mode: 0o700});
  const stage = child(roots.state, 'stage-' + crypto.randomUUID());
  fs.mkdirSync(stage, {mode: 0o700});
  try {
    stageRestore(snapshot, roots, stage);
    const items = targets(roots);
    const local = item => child(item.root, item.name);
    const expected = describeTargets(items, local);
    const incoming = describeTargets(items, item => child(stage, item.relative));
    for (const item of items) {
      if (Object.hasOwn(expected, item.relative)) copy(local(item), child(backup, item.relative));
    }
    const copied = describeTargets(items, item => child(backup, item.relative), true);
    if (json(copied) !== json(expected)) fail('Restore backup failed verification');
    flushDirectories([path.join(backup, 'data'), path.join(backup, 'learning')]);
    const manifest = json({schema: 2, entries: copied});
    const backupRecord = child(backup, 'backup.json');
    atomic(backupRecord, manifest);
    if (fs.readFileSync(backupRecord, 'utf8') !== manifest) fail('Restore backup manifest failed verification');
    syncDirectory(path.dirname(backup));
    flushDirectories(stateDirectories);
    if (json(checkedRoots(roots)) !== json(physical)) fail('Restore directories changed');
    const marker = {
      schema: 2, backup: path.relative(roots.state, backup), roots: physical, backupDigest: hash(manifest),
    };
    atomic(pending, json(marker));

    try {
      installTargets(roots, stage, incoming, options.afterReplace);
      options.beforeCommit?.();
    } catch (error) {
      try {
        restoreBackup(roots, marker);
        clearRecoveryMarker(pending);
      } catch {
        fail('Restore interrupted; backup kept. Run recover before opening LearnHarness.');
      }
      throw error;
    }
    clearRecoveryMarker(pending);
  } finally {
    try { removeUnder(roots.state, path.basename(stage)); }
    catch { /* Leave an interrupted stage and preserve the original error. */ }
  }
  return {backup};
}

export function recover(roots) {
  checkedRoots(roots);
  const pending = path.join(roots.state, 'pending-restore.json');
  if (!exists(pending)) fail('No pending restore');
  if (!fs.lstatSync(pending).isFile()) fail('Invalid recovery marker');
  const marker = parseJSON(fs.readFileSync(pending, 'utf8'), 'pending restore');
  const backup = restoreBackup(roots, marker);
  clearRecoveryMarker(pending);
  return backup;
}
export function checkTransfer(direction,base,local,remote,hasLocal,{replaceInitial=false}={}) {
  if(direction==='push'&&remote!==null&&remote!==base&&remote!==local)fail('Remote has progress from another machine. Pull first; automatic merge is disabled.');
  if(direction==='pull'&&remote!==local&&((base===null&&hasLocal&&!replaceInitial)||(base!==null&&local!==base)))fail('Unsent local progress or initial local data. Nothing replaced; first import can explicitly use pull --replace-local after reviewing this machine.');
}
export function checkAppVersion(direction,local,remote) {
  if(!local||!remote||local===remote)return;
  const left=String(local).match(/^(\d+)\.(\d+)\.(\d+)$/),right=String(remote).match(/^(\d+)\.(\d+)\.(\d+)$/);
  if(direction==='push'&&left&&right) {
    for(let i=1;i<=3;i++){if(Number(left[i])>Number(right[i]))return;if(Number(left[i])<Number(right[i]))break;}
  }
  fail('LearnHarness versions differ. Install '+remote+' on both machines first.');
}

export function parseRepo(value) {
  const name=String(value??'').replace(/^https:\/\/github\.com\//,'').replace(/\.git$/,'');
  if(!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)||name.endsWith('/.')||name.endsWith('/..'))fail('Repository must be owner/repo or canonical https://github.com/owner/repo');return name;
}
export function assertStopped(platform=process.platform,run=spawnSync) {
  const result=platform==='win32'?run('tasklist',['/FO','CSV','/NH','/FI','IMAGENAME eq LearnHarness.exe'],{encoding:'utf8',windowsHide:true}):run('ps',['-axo','pid=,comm='],{encoding:'utf8'});
  if(result.error||result.status!==0)fail('Cannot inspect running processes; close LearnHarness and retry.');
  const running=platform==='win32'?result.stdout.split(/\r?\n/).some(line=>{const m=line.match(/^"LearnHarness\.exe","(\d+)"/i);return m&&Number(m[1])!==process.pid;}):result.stdout.split(/\r?\n/).some(line=>{const m=line.match(/^\s*(\d+)\s+(.*)$/);return m&&Number(m[1])!==process.pid&&/^learnharness(?: helper.*)?$/i.test(path.posix.basename(m[2].trim()));});
  if(running)fail('LearnHarness is running. Close it completely on this machine first.');
}
export class TransferFailure extends Error {
  constructor(state, message) {
    super(message);
    this.state = state;
  }
}

export function isNetworkError(error) {
  return ['ETIMEDOUT', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'ENOTFOUND',
    'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(error?.code)
    || error?.name === 'TimeoutError'
    || (error?.cause && isNetworkError(error.cause));
}

function isGitNetworkError(result) {
  return isNetworkError(result.error) || /could not resolve|failed to connect|connection (?:timed out|reset|refused|closed)|network is unreachable|operation timed out|operation too slow|unexpected disconnect|early eof|(?:returned error|HTTP)[ :]+(?:408|429|5\d\d)\b/i.test(result.stderr ?? '');
}

function toolPath(name, explicit) {
  if (explicit) return explicit;
  const {LOCALAPPDATA, ProgramFiles, 'ProgramFiles(x86)': programFilesX86, USERPROFILE} = process.env;
  const known = process.platform === 'win32'
    ? (name === 'git'
      ? [ProgramFiles && path.join(ProgramFiles, 'Git', 'cmd', 'git.exe'),
        programFilesX86 && path.join(programFilesX86, 'Git', 'cmd', 'git.exe'),
        LOCALAPPDATA && path.join(LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')]
      : [ProgramFiles && path.join(ProgramFiles, 'GitHub CLI', 'gh.exe'),
        LOCALAPPDATA && path.join(LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe'),
        LOCALAPPDATA && path.join(LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'gh.exe')])
    : ['/opt/homebrew/bin/' + name, '/usr/local/bin/' + name, '/usr/bin/' + name];
  if (process.platform === 'win32' && USERPROFILE)known.push(path.join(USERPROFILE, 'scoop', 'shims', name + '.exe'));
  return known.find(candidate => candidate && exists(candidate)) ?? name;
}

function commandEnvironment(useCredentialHelper = false) {
  const env = {...process.env};
  for (const key of Object.keys(env)) {
    if (/^(GIT_|GCM_)/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'Never',
    GH_PROMPT_DISABLED: '1',
    LC_ALL: 'C',
  });
  if (!useCredentialHelper) {
    // Keep global Git rewrites, filters, hooks and credential helpers outside the checkout.
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : os.devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
    });
  }
  return env;
}

function git(cwd, args, options = {}) {
  const {gitPath, input, allowFailure = false, token, remaining = () => 30_000, lookup = false, stopOnLowSpeed} = options;
  const env = commandEnvironment(lookup);
  if (token) {
    Object.assign(env, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
    });
  }
  const config = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf',
    '-c', 'core.hooksPath=.git/learnharness-disabled-hooks', '-c', 'http.followRedirects=false',
    '-c', 'credential.interactive=false'];
  if (stopOnLowSpeed) config.push('-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=30');
  const result = spawnSync(toolPath('git', gitPath), [...config, ...args], {
    cwd, input, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: remaining(), env,
  });
  if (isGitNetworkError(result)) throw new TransferFailure('offline', 'GitHub connectivity was interrupted.');
  if (result.error?.code === 'ENOENT') throw new TransferFailure('blocked', 'Git was not found. Configure its local executable.');
  if (args[0] === 'push' && /non-fast-forward|fetch first|stale info|cannot lock ref/i.test(result.stderr ?? '')) {
    throw new TransferFailure('conflict', 'The remote changed during Git push. Pending progress was kept.');
  }
  if (result.error || (!allowFailure && result.status !== 0)) {
    throw new TransferFailure('blocked', 'Git could not complete the transfer. Check GitHub access and the repository.');
  }
  return result;
}

const MAIN = 'refs/heads/main';
function refForMain(refs) {
  return refs.split(/\r?\n/).find(line => line.endsWith('\t' + MAIN))?.split('\t', 1)[0] ?? null;
}

export function openCheckout(remote, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-transfer-git-'));
  try {
    git(root, ['init', '-b', 'main', '--template='], options);
    fs.mkdirSync(path.join(root, '.git', 'info'), {recursive: true});
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'),
      'snapshot/** -text -filter -ident -working-tree-encoding\n');
    git(root, ['remote', 'add', 'origin', remote], options);
    const refs = git(root, ['ls-remote', '--heads', 'origin'], options).stdout.trim();
    if (refs) {
      if (!refForMain(refs)) fail('Repository must be dedicated to this transfer and use main');
      git(root, ['fetch', '--depth=1', 'origin', MAIN], options);
      git(root, ['checkout', '-B', 'main', 'FETCH_HEAD'], options);
    }
    const tracked = git(root, ['ls-files', '-z'], options).stdout.split('\0').filter(Boolean);
    if (tracked.some(name => !name.startsWith('snapshot/') && !name.startsWith('tool/') &&
        !['README.md', '.gitignore', '.gitattributes'].includes(name))) {
      fail('Repository contains unrelated files. Use a separate progress repository.');
    }
    return root;
  } catch (error) {
    closeCheckout(root);
    throw error;
  }
}

function removeWindowsCheckout(file) {
  const stat = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!stat) return;
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const name of fs.readdirSync(file)) removeWindowsCheckout(path.join(file, name));
    fs.rmdirSync(file);
  } else {
    if (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o200)) fs.chmodSync(file, stat.mode | 0o200);
    fs.unlinkSync(file);
  }
}

export function closeCheckout(root) {
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('lh-transfer-git-')) {
    fail('Unsafe temporary cleanup');
  }
  // Windows Electron Node's synchronous recursive rm can fail on both
  // read-only Git objects and junctions. Unlink reparse points directly.
  if (process.platform === 'win32') removeWindowsCheckout(root);
  else fs.rmSync(root, {recursive: true, force: true});
}

export function withCheckout(remote, operation, options = {}) {
  const root = openCheckout(remote, options);
  try { return operation(root); }
  finally { closeCheckout(root); }
}

function currentHead(checkout, options) {
  const {stdout} = git(checkout, ['rev-parse', '--verify', 'HEAD'], {...options, allowFailure: true});
  return stdout.trim() || null;
}

export function assertRemoteHead(checkout, options = {}, expected = currentHead(checkout, options)) {
  const refs = git(checkout, ['ls-remote', '--heads', 'origin'], options).stdout.trim();
  if (refForMain(refs) !== expected || (refs && expected === null)) {
    throw new TransferFailure('conflict', 'The remote changed during the Git transfer. Pending progress was kept.');
  }
  return expected;
}

export function publish(checkout, options = {}) {
  git(checkout, ['add', '--all', '--force', '--', 'snapshot'], options);
  const diff = git(checkout, ['diff', '--cached', '--quiet'], {...options, allowFailure: true});
  if (diff.status === 0) return assertRemoteHead(checkout, options);
  if (diff.status !== 1) fail('Could not inspect staged snapshot');
  const expected = currentHead(checkout, options);
  git(checkout, ['-c', 'user.name=LearnHarness Transfer', '-c',
    'user.email=learnharness-transfer@users.noreply.github.com', 'commit', '-m', 'Save learning progress'], options);
  const publishedHead = currentHead(checkout, options);
  assertRemoteHead(checkout, options, expected);
  git(checkout, ['push', 'origin', 'HEAD:' + MAIN], options);
  return publishedHead;
}

export function credential({gitPath, ghPath, remaining = () => 30_000} = {}) {
  // Consult the user's existing auth tooling noninteractively, without printing or persisting credentials.
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const gh = spawnSync(toolPath('gh', ghPath), ['auth', 'token', '--hostname', 'github.com'], {
    encoding: 'utf8', windowsHide: true, timeout: Math.min(5_000, remaining()), env: commandEnvironment(),
  });
  if (gh.status === 0 && gh.stdout.trim()) return gh.stdout.trim();
  const result = git(os.homedir(), ['credential', 'fill'], {
    gitPath, remaining, lookup: true, input: 'protocol=https\nhost=github.com\n\n', allowFailure: true,
  });
  const token = result.status === 0 && result.stdout.split(/\r?\n/).find(x => x.startsWith('password='))?.slice(9);
  if (!token) throw new TransferFailure('blocked', 'Sign in with Git Credential Manager or GitHub CLI to enable progress sync.');
  return token;
}

export function githubRequest(url, token, {timeout = 15_000} = {}) {
  return fetch('https://api.github.com' + url, {
    redirect: 'manual', signal: AbortSignal.timeout(timeout),
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: 'Bearer ' + token,
      'User-Agent': 'LearnHarness-Transfer',
    },
  });
}

export async function verifyPrivate(repo, {token = credential(), request = githubRequest} = {}) {
  repo = parseRepo(repo);
  const response = await request('/repos/' + repo, token);
  if (response.status >= 500 || [408, 429].includes(response.status) ||
      (response.status === 403 && (response.headers?.get('retry-after') || response.headers?.get('x-ratelimit-remaining') === '0'))) {
    throw new TransferFailure('offline', 'GitHub is temporarily unavailable.');
  }
  if (response.status !== 200) {
    throw new TransferFailure('blocked', 'Cannot verify access to the private GitHub repository.');
  }
  const body = await response.json();
  if (body?.private !== true || (body.visibility && body.visibility !== 'private') ||
      body.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw new TransferFailure('blocked', 'The GitHub repository must be private and match its configured identity.');
  }
  return body;
}
