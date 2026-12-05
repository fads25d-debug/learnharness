# Native GitHub progress synchronization

Status: approved by the user on 2026-12-05, including offline learning and automatic deferred upload.

## Intent

The learner uses the desktop app on Windows x64 and an Apple Silicon Mac. Restore the latest saved progress before teaching starts and publish newly saved progress when the app exits, without recurring terminal commands or a separate launcher. Continue using the learner's existing, separate private progress repository.

## Approach

The user chose a source fork with native desktop integration. A separate launcher was considered; native integration was selected so the ordinary application entry point owns synchronization. A background watcher was rejected because it notices launch after the server may already have read or written the learning data.

The application-code fork is public, matching upstream. No learning records, private repository address, local personal paths, credentials or real test fixtures are committed to it. Progress continues to live in a separate private repository.

## Proposed behavior

1. A desktop Sync setting imports the existing machine transfer configuration where available and shows the configured private repository and last sync status. Credentials remain in the existing system Git/GitHub authentication tooling; the renderer never receives tokens. Resolve Git and GitHub CLI from local settings/PATH and normal platform install locations, including Homebrew on macOS. Report missing tooling without installing it silently.
2. Before starting the owned Next server, inspect remote state. Publish previously unsent local work only when the remote has not diverged, then restore newer remote data with a local backup. Start teaching only after the startup decision completes.
3. Before a normal application quit, block new work, request cancellation and settlement of active operations, wait for persistent writes, stop the owned server, then capture and publish the final snapshot. A bounded shutdown must not present unfinished writes as successfully synchronized. An OS crash or power loss is recovered from the saved local state on the next launch.
4. Preserve macOS window conventions: synchronization on exit means Cmd+Q or Quit, not merely the red window-close button. Reopening from the Dock must not restore data while an owned server is writing.
5. On network failure, retain all local work and a pending-sync marker. Allow offline learning, display that cloud state could not be checked, and automatically retry the immutable pending snapshot when connectivity returns. A lightweight helper may continue delivering an existing snapshot after the GUI quits; it must never capture/restore live app files. After an OS restart, retry on the next app launch. A conflict is never silently merged, overwritten or force-pushed.
6. Transfer the existing allowlisted snapshot: chats, graph, prompts, core-plugin data, portable model/prompt preferences and the four learning-profile files. Exclude credentials, executable plugins, runtime jobs, logs and caches. Preserve local-only settings and authentication. Reuse checksum/path/secret checks and transactional recovery already tested in the transfer tool.
7. Preserve the existing learning profile and shared instructions. Separate snapshot data compatibility from the personal build identifier, so adopting the fork does not incorrectly look like an incompatible data upgrade.
8. Personal builds must not automatically replace themselves with upstream official releases. Keep a distinct fork release/update channel; until that channel exists, disable automatic installation from upstream in the personal build and show the reason in settings.

## Packaging

Base the implementation on stable upstream v0.8.0 in branch `codex/github-auto-sync`. Produce Windows x64 and macOS arm64 builds on their own OS runners. Use synthetic data for CI. Do not copy upstream signing credentials or request secrets in chat. Initial personal macOS builds may be unsigned/ad-hoc; installation requires the user's normal local approval. Keep the upstream license and attribution.

## Validation and completion

- Tests establish pull-before-server, settled-writes-before-push, re-entrant quit protection, bounded failure behavior, crash retry, Mac window reopen behavior and startup offline policy.
- Test conflicts, private-repository checks, path portability, secret exclusions, backups and recovery with two isolated profiles and a local Git remote.
- Build and platform checks must pass before replacing either installed app. Preserve a data backup and the existing working transfer tool throughout the transition.
- Completion requires installable artifacts, verified settings/auth preservation and a real two-machine launch/quit roundtrip. Passing synthetic tests alone is not completion.

## Confirmed decisions

- Allow offline learning and automatic deferred upload; user explicitly approved implementation.
- Native lifecycle workflow and macOS Cmd+Q exit semantics were included in the approved design.
