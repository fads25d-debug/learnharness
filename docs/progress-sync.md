# Desktop progress sync

The personal desktop build checks your private GitHub progress repository before opening a learning session. It saves your latest progress when you quit the app. Windows closes the app when you close its last learning window. On macOS, close a window to keep the session running and reopen it from the Dock. Use **LearnHarness → Quit** or **Cmd+Q** to save and end the session.

## Install the personal build

1. In the fork’s GitHub Actions tab, open the successful **Personal Sync builds** run for the commit you intend to install. Download `LearnHarness-Sync-windows-x64` for Windows or `LearnHarness-Sync-mac-arm64` for Apple Silicon macOS. Extract the download and confirm the commit and installer name in `BUILD-IDENTITY.txt`. [GitHub artifact download instructions](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)
2. Verify the installer against `SHA256SUMS` from the same run. In Windows PowerShell, run `Get-FileHash -Algorithm SHA256 .\LearnHarness-Sync-0.8.0-windows-x64-setup.exe` and compare the reported hash with the file. On macOS, run `shasum -a 256 -c SHA256SUMS` from the extracted download directory and confirm it reports `OK`.
3. Quit the old LearnHarness completely. Back up its profile and existing transfer state to a location on your device. The default profile is `%APPDATA%\LearnHarness` on Windows and `~/Library/Application Support/LearnHarness` on macOS. Include the transfer state directory shown below or the directory you previously imported.
4. On Windows, run the verified `LearnHarness-Sync-0.8.0-windows-x64-setup.exe`. On macOS, open the verified DMG and drag LearnHarness into Applications. Replace the old app if prompted. If macOS blocks first launch of the ad-hoc signed build, open **System Settings → Privacy & Security → Open Anyway** after attempting to open it. [Apple’s first-launch instructions](https://support.apple.com/en-us/102445)
5. Launch LearnHarness and check your saved progress, provider sign-in and **Sync → Sync status**. Quit normally and check Sync status again after relaunch. Check the same progress from the second machine to verify the two-device transfer.

## Connect an existing machine

1. Install Git and sign in to GitHub with your usual Git Credential Manager or GitHub CLI account. The account needs write access to your private progress repository.
2. Start the desktop app. It automatically looks for the existing transfer tool’s machine configuration in `%LOCALAPPDATA%/LearnHarnessTransfer` on Windows or `~/Library/Application Support/LearnHarnessTransfer` on macOS.
3. Open **Sync → Sync status** to check the repository and last operation. On Windows, the Sync menu is visible below the title bar. On macOS, use the application menu bar. If the machine configuration is elsewhere, choose **Import machine configuration**, select that machine’s existing `config.json`, then quit and reopen LearnHarness. Choose a trusted configuration for this machine’s own desktop data directory. Leave its backups, baseline and queued snapshots together in the same folder.
4. **Enable or disable sync** pauses or resumes transfers. Pausing retains already saved snapshots. **Open progress repository** opens the configured GitHub page in your browser.

The desktop and background processes use Git and GitHub CLI from the machine’s saved executable paths, common installation directories (including Homebrew) or the executable search path. For a nonstandard installation, the local `progress-sync.json` in the Electron user-data directory accepts absolute `gitPath` and `ghPath` overrides. Its optional `stateDir` points to the existing transfer state folder. Tokens belong in the machine’s credential manager. No token is needed in these configuration files.

## Offline learning and delivery

When GitHub is unreachable, LearnHarness opens the verified local profile. A startup notice and **Sync status** explain the outcome. After a successful offline checkpoint, a separate local process retries the saved snapshots while the computer is running, including after the desktop app quits. If the computer restarts, the next launch resumes delivery. **Retry saved uploads** requests an immediate attempt from the menu. The helper works from the immutable outbox and can run while you study.

You can read saved learning material and keep progress on the device while offline. New ChatGPT answers require connectivity to the cloud provider. Offline model answers require an already configured local model endpoint that is available on the device.

During quit, the app fences new requests, waits for current learning writes to settle, and waits for its server process to exit before capturing progress. A busy transfer can delay the newest checkpoint. Keep the waiting window open for automatic completion, or close it to request a return to learning. Once the server has stopped, LearnHarness waits for exclusive access, checks the local profile for an interrupted restore, then opens a fresh server with fresh sign-in services. Offline delivery can only include work captured in a completed checkpoint.

A conflict keeps local work and queued snapshots available for inspection. Check **Sync status** and compare the two machines’ progress before deciding which to keep. A quit warning means the app could not confirm the newest checkpoint. **Retry** tries again. **Quit with local files**, when offered, leaves those files for the next launch. If startup cannot verify an interrupted restore, it stops before opening the profile. Keep the transfer state directory and its backups for recovery.

If Sync reports an unavailable source directory, back up any new local work and the transfer state. With the app closed, reconnect the original directory or restore the last checkpoint’s data and learning files from your backup. Use the newest queued checkpoint if one is pending. Reopen LearnHarness so it can verify the restored contents before you reapply newer edits. Keep the local `source-roots.json` record with your transfer state. It remembers a missing source across launches, including when learning locally recreates an empty directory. Older configurations with a shared baseline and no directory record need both configured directories available for the first check.

The fork retains the LearnHarness user-data directory and snapshot compatibility version 0.8.0. Its application menu identifies the personal build. **Settings → General** explains the upstream update policy. Learning records and the progress repository address remain local to the configured machines and their private progress repository.

## Recovery after a desktop process crash

The owned server waits for a one-time IPC permission before running its entry point. LearnHarness flushes a local `progress-sync-server.json` ownership record in its user-data directory before sending permission. The record contains schema version 1, the server PID and a random launch nonce. On parent disconnect, an admitted server fences learning requests, waits for tracked work to finish, then exits. After a reboot, startup proceeds when the recorded PID no longer exists. If the OS has reused that PID or denies the existence check, the app keeps waiting. The nonce identifies the launch for cleanup. It cannot identify an unrelated live process after a reboot. A malformed ownership record or unavailable imported state blocks startup. Preserve the local profile and backups while resolving the cause.

Packaged server launches require the unpacked `progress-sync-ingress.cjs` preloader and `progress-sync-owner.mjs` ownership handshake under Resources. macOS also loads `server-title-guard.cjs`. Workers run from `Resources/progress-sync/worker.mjs` with `engine.mjs` and `transfer.mjs` beside it.

## Build verification

The **Personal Sync builds** workflow runs on pushes to `codex/github-auto-sync` and can be dispatched for that branch once GitHub registers the workflow for manual runs. Its Windows x64 and macOS arm64 jobs build on the corresponding native runners. Artifacts contain the Sync installer, its SHA-256 checksum and build identity for the same commit.

Each job tests the standalone payload with packaged Electron Node and synthetic data before uploading. The server must wait for a matching IPC authorization after the ownership PID and nonce are saved, serve a local HTTP request, acknowledge drain, fence new requests and exit. The unpacked worker must report disabled sync and exit. Installation, first launch and two-machine delivery are verified on the devices separately. Use a disposable profile for a synthetic GUI run and verify Electron resolves its `appData` and `userData` inside that profile before starting the packaged app.
