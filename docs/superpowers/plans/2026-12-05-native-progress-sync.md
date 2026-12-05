# Native progress synchronization implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Deliver personal Windows x64 and macOS arm64 builds with native startup/quit synchronization and automatic offline-outbox delivery.
**Architecture:** Reuse the tested portable snapshot core in an Electron-only worker. A lifecycle controller synchronizes before server boot and after an IPC drain plus server exit. A detached helper retries only immutable outbox data; it never reads or restores live application data. Local Git/GitHub credentials remain in existing authentication tools.
**Tech stack:** Electron/Node builtins, existing Git/GitHub CLI, TypeScript server instrumentation, GitHub Actions Node 26 builds.
**Spec:** docs/superpowers/specs/2026-12-05-github-progress-sync-design.md

## Global Constraints

- Offline learning is allowed. Automatically retry pending immutable snapshots on connectivity return, including after normal GUI quit. After power loss/reboot, retry at next launch.
- Snapshot/restore only before owned server starts or after it has drained and exited. Never overwrite or capture live server files in background retry.
- Keep existing private progress repo/schema/baseline compatibility. Preserve local-only settings and authentication. Public fork includes no real data, private repo addresses, personal paths, credentials or fixture copies of learner data.
- No automatic merge/force push or public-repository upload. Checksums, secret exclusions, backups, recovery, remote race checks and single-operation locking remain enforced.
- Preserve upstream userData path, license and Cmd+Q semantics; do not install upstream updates over the personal build.
- All platform artifacts require native builds and meaningful tests; never claim Mac installed from CI success alone.

## Review Focus

- GUI/Finder PATH missing Git/GitHub CLI: detect platform paths and save only local executable configuration.
- A pending outbox racing a new GUI launch: same state lock, immutable upload, baseline fencing and bounded startup waiting.
- New work arriving during shutdown: admission barrier, aborted actor settlement and acknowledged drain before child exit/snapshot.
- Quit re-entry, update quit, crash and forced termination: bounded handling, no false sync success, persistent outbox recovery.
- Fork version/update identity: keep data compatibility version 0.8.0 separate from personal build suffix and block upstream auto-install.

## Task 1: Snapshot engine, offline outbox and worker

**Files:** electron/progress-sync/transfer.mjs (vendor tested core); engine.mjs; worker.mjs; tests/progress-sync-engine.test.mjs. Own only these files and task report.
**Interfaces:** engine exports runOperation({mode, stateDir, dataDir, compatibilityVersion='0.8.0', gitPath, ghPath}, dependencies?) → Promise<result>; modes startup/checkpoint/retry; result {state, pending, message?, repository?}, states synced/offline/conflict/blocked/disabled/busy. worker accepts IPC {id, operation: options} and returns {id,result} or sanitized error. CLI daemon mode uses one stateDir and retries immutable outbox only with bounded backoff.
- [x] Write and observe failing tests for startup remote/local cases, offline queue persistence, retry without live capture/restore, divergent remote, stale queue/baseline and concurrent lock.
- [x] Vendor the existing sibling tool `../learnharness-transfer/transfer.mjs` without any learner data; adapt native auth/tool discovery internally, preserving its safety checks.
- [x] Implement transactional outbox/checkpoint handling. Startup: flush safe local changes then pull; checkpoint: capture while stopped, persist immutable outbox before network; retry: upload queued snapshot only. Never advance baseline incorrectly or discard unsent local work.
- [x] Worker uses Electron's Node runtime, no shell interpolation or credentials in argv/logs; noninteractive credential lookup for background retries. Daemon exits when done/disabled/conflicted and is protected against duplicates; transient offline retries continue.
- [x] Run focused tests plus original transfer regressions; commit owned paths and report.

## Task 2: Safe server drain and admission control

**Files:** src/server/progress-sync-shutdown.ts; instrumentation.ts; electron/progress-sync-ingress.cjs; narrowly necessary server/agent admission and settlement paths; tests/progress-sync-shutdown.test.ts and focused ingress tests. Do not edit electron/main.cjs.
**Interfaces:** server consumes parent IPC {type:'lh:progress-sync:drain',id,timeoutMs}; stops new actor admission, aborts live turns/jobs/extractions/plugin workers, waits for settlement, replies {type:'lh:progress-sync:drained',id,ok,error?}. Resume message {type:'lh:progress-sync:resume',id} clears admission gate if user cancels quit. No new public HTTP control surface or renderer token access.
- [x] Write failing tests for active-write settlement, rejected new work, timeout/no-success, resume and IPC validation.
- [x] Install the parent-only handler through instrumentation (read relevant Next docs first); use existing server activity/turn registries and cancellation paths. Register only for the owned desktop child, not ordinary browser/dev servers.
- [x] Ensure late worker/turn admission is fenced; acknowledge only after tracked actors have actually settled, not merely after abort requests.
- [x] Fence HTTP ingress through an owned-server preload and wait for actual async request-listener settlement, including after client disconnect. Fail closed if the preload is unavailable; resume ingress when quit is cancelled.
- [x] Run focused tests/typecheck where dependencies are available; commit/report only owned paths.

## Task 3: Native lifecycle, settings and helper supervision

**Files:** electron/progress-sync/controller.cjs; bridge.cjs; fork-config.json; narrow engine/worker configuration operation; electron/progress-sync-owner.mjs; electron/main.cjs; narrow instrumentation/shutdown ownership hooks; tests/progress-sync-controller.test.mjs; docs/progress-sync.md. Own integration after Tasks 1/2 interfaces exist.
- [x] Test pull-before-start, drain/child-exit-before-checkpoint, quit re-entry, offline launch, crash/outbox retry, disabled behavior and Mac window reopen.
- [x] Resolve existing machine transfer config and Git/gh locations (Homebrew and known Windows paths; local machine paths never committed). Native Sync menu provides enable/status/retry/open-repository and import-config handling; no recurring commands after setup.
- [x] Spawn IPC workers with ELECTRON_RUN_AS_NODE=1; main remains responsive. Detached retry process uploads immutable outbox only; no extra model tokens or desktop API secrets enter worker argv.
- [x] Wire startup before startServer; replace unconditional before-quit kill with bounded drain/exit/checkpoint flow. Keep emergency process-exit fallback and resume when quit is cancelled.
- [x] Keep original data path; mark personal build via fork-config, disable upstream auto-install with visible status. Preserve original installed app until tested artifact ready.
- [x] Record the owned server PID and nonce durably before admitting mutable startup. On GUI death, fence and settle the orphan; a new GUI must prove the old writer dead before restore. Never kill an unknown or reused PID.
- [x] Cancellation after server stop must pass local recovery and lease checks before reopening. Owned readiness is bounded and cancellable, and checkpoint waivers require an affirmative choice.
- [x] Run integrated focused tests, review and commit/report.

## Task 4: Native builds and end-to-end verification

**Files:** .github/workflows/personal-sync-build.yml; minimal personal packaging configuration/script; docs install instructions. No signing secrets.
- [x] Add native Windows x64 / macOS arm64 build matrix on Node 26, with manual dispatch and a narrowly scoped personal-branch push trigger, app/native gates and unsigned/ad-hoc personal packaging; no upstream publication/website notification.
- [x] Package worker modules, ingress preload and owner bootstrap unpacked. Smoke-test the actual packaged Electron and standalone Next handshake, HTTP drain and worker reply/exit with synthetic data on each OS.
- [ ] Run full applicable checks, review entire branch, push feature branch, dispatch workflow and follow it to artifacts (fix actual failures).
- [ ] Download/verify Windows artifact, back up live data, install only after gates; smoke-test real start/quit and remote digest. Give Mac artifact and one-time install steps; require user evidence for actual Mac installation/roundtrip.
- [ ] Record exact verification, build links, remaining user-only steps and update ledger. Do not call incomplete platform deployment complete.
