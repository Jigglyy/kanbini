# Packaging Kanbini

How to produce release builds from the repo. On Windows a release has
two forms (ADR-0071): the NSIS **installer** and a **portable folder**
shipped as a `.zip`. Builds
ship **unsigned**: Windows SmartScreen will warn on first launch,
macOS Gatekeeper will block entirely. See "Shipping unsigned" below
for what that means in practice and how to prepare the Releases page.

## Build commands

From the repo root:

```bash
# Unpacked app (fastest - no zip).
# Output: apps/desktop/release/win-unpacked/Kanbini.exe
pnpm --filter @kanbini/desktop run package:dir

# The release artifacts for the current platform.
# Output (Windows): apps/desktop/release/Kanbini Setup X.Y.Z.exe (installer)
#                   apps/desktop/release/Kanbini-X.Y.Z-win-x64-portable.zip
#                   (portable folder: the same app as win-unpacked/, zipped)
#                   apps/desktop/release/Kanbini-X.Y.Z-win-x64-portable-single-file.exe
#                   (one-file portable: unpacks itself to %TEMP% each run)
pnpm --filter @kanbini/desktop run package
```

Both scripts run `apps/desktop/scripts/prepackage.mjs` first, which:

1. Builds the MCP stdio bundle (`apps/mcp/dist/index.js`) - gets
   copied to `<resources>/mcp/` so Settings → MCP can point users at
   a real bundle path instead of a placeholder.
2. Checks the Drizzle migrations folder is there.
3. Builds main + preload + renderer via electron-vite.

Nothing native is rebuilt: `better-sqlite3` (13+) is a Node-API addon
that ships one prebuilt binary per platform inside its npm package, and
that binary loads under Electron and Node alike. `electron-builder.yml`
sets `npmRebuild: false`, and each platform's package keeps only its own
binaries (`prebuilds/<platform>-<arch>.node`).

After that, `electron-builder` reads `apps/desktop/electron-builder.yml`
to wrap the Windows app as an NSIS installer and zip it as the portable
folder (or build a macOS .dmg / Linux AppImage when run from those
platforms).

**Why the portable form is a zip, not electron-builder's `portable`
.exe:** that single
.exe is an NSIS wrapper that re-extracts the whole ~370 MB app into
`%TEMP%` on every launch and deletes it on exit. Measured: +4.5 s before
the app even starts (the app itself shows its window in ~0.4 s), more
on a cold Defender scan, and the MCP paths it registers go stale every
run. The unpacked folder has none of that.

## Windows: the Developer Mode / elevation gotcha

**electron-builder pre-fetches `winCodeSign-X.Y.Z.7z` on every Windows
build and extracts a few macOS `.dylib` symlinks.** Windows 10/11 only
lets non-elevated processes create symlinks if Developer Mode is on.
First run from a regular PowerShell crashes with:

```
ERROR: Cannot create symbolic link : A required privilege is not held
by the client. : ...\winCodeSign\...\darwin\10.12\lib\libcrypto.dylib
```

Two fixes:

- **Run from an elevated terminal** (right-click PowerShell → "Run as
  administrator", then `cd` to the repo, then `pnpm --filter
  @kanbini/desktop run package`). One-time per session.
- **Enable Windows Developer Mode** (Settings → Privacy & security →
  For developers → Developer Mode on). Persistent across reboots, no
  admin needed afterward. **Recommended for repeat builds.**

The cache directory (`%LOCALAPPDATA%\electron-builder\Cache\winCodeSign`)
ends up populated either way; subsequent builds re-use it without
re-extracting. The Mac dylibs aren't actually used for Windows-target
builds - electron-builder just extracts the whole archive regardless.

## Building for Linux

Linux ships two x64 files (`linux.target` in `electron-builder.yml`):

- **`Kanbini-X.Y.Z-linux-x86_64.AppImage`**: a self-contained binary that
  runs across distros with no install step and no auto-updater pinging
  out, which fits the offline ethos. Needs FUSE 2 (`libfuse2`). It mounts
  itself at a new `/tmp/.mount_*` path on every launch, so main treats it
  like the one-file Windows exe (`runsFromTempFolder`): the MCP bundle is
  staged to `~/.config/Kanbini/mcp-server/` and AIs start it with system
  `node`. On Ubuntu 24.04+ AppArmor blocks the unprivileged user
  namespaces Chromium's sandbox needs, and an AppImage can't install a
  profile, so it has to be started with `--no-sandbox` there.
- **`Kanbini-X.Y.Z-linux-amd64.deb`**: installs to `/opt/Kanbini` (stable
  path, so the MCP snippet uses the app's own Electron like Windows),
  adds a `.desktop` entry, and its post-install script (electron-builder's
  template) installs an AppArmor profile on Ubuntu 24.04+, so the sandbox
  works without flags. The recommended pick on Debian / Ubuntu.

```bash
chmod +x Kanbini-X.Y.Z-linux-x86_64.AppImage
./Kanbini-X.Y.Z-linux-x86_64.AppImage
# or
sudo apt install ./Kanbini-X.Y.Z-linux-amd64.deb
```

**It must be built from a Linux host.** electron-builder cannot
cross-compile the `better-sqlite3` native binding from Windows, so a
Windows machine cannot produce a working Linux build. Any of these hosts
work:

- A native Linux box (x64).
- **WSL2** on the Windows dev machine (a full Linux userland; install the
  build tools the same way as on native Linux).
- A Linux CI runner (GitHub Actions `ubuntu-latest`).
- A Docker image with the toolchain baked in (`electronuserland/builder`).

### Steps (native Linux or WSL2)

```bash
# 1. Python for node-gyp (Debian/Ubuntu shown). better-sqlite3's install
#    runs node-gyp, which only compiles when the package has no prebuilt
#    binary for the host; x64 Linux has one.
sudo apt-get install -y python3

# 2. Install deps.
pnpm install

# 3. Verify the bundle loads. A headless host has no display, so wrap
#    the launch-smoke (and e2e) in a virtual one.
xvfb-run -a pnpm verify

# 4. Package the AppImage + .deb.
pnpm --filter @kanbini/desktop run package
# Output: apps/desktop/release/Kanbini-X.Y.Z-linux-x86_64.AppImage
#         apps/desktop/release/Kanbini-X.Y.Z-linux-amd64.deb
#         apps/desktop/release/linux-unpacked/ (what both are made from)

# 5. Boot the packaged app (loads the native binding, runs migrations,
#    exits 0/1).
KANBINI_LAUNCH_SMOKE=1 xvfb-run -a apps/desktop/release/linux-unpacked/kanbini
```

On Ubuntu 24.04+ the Electron binaries in steps 3-5 hit the AppArmor
user-namespace block described above; either run them with
`--no-sandbox` or, on a throwaway host, `sudo sysctl -w
kernel.apparmor_restrict_unprivileged_userns=0` (what CI does).

`prepackage.mjs` runs the same MCP-build + electron-vite steps it does
on Windows.

The `postpackage` `check-payload.mjs` guard inspects the Windows
installer, portable `.zip` and one-file `.exe` by listing their
payloads. On Linux and macOS it walks the unpacked app those platforms'
files are made from (`release/linux-unpacked/`,
`release/mac-universal/Kanbini.app/`) for the same sentinels and checks
each release file was written (ADR-0077).

> **Status (2026-10):** the release workflow builds Linux on
> `ubuntu-latest` and boots the packaged app before publishing. No one
> has done a manual GUI pass on a real Linux desktop yet; treat issues
> from Linux users as first reports.

## Building for macOS

One universal `.dmg` (`mac.target` in `electron-builder.yml`):
`Kanbini-X.Y.Z-mac-universal.dmg`, runs natively on Apple Silicon and
Intel. electron-builder packages x64 and arm64 separately and merges
them (@electron/universal). Both halves carry better-sqlite3's
`darwin-x64.node` and `darwin-arm64.node` (it picks one at runtime), so
`mac.x64ArchFiles` tells the merge those identical files are meant to be
there. Needs macOS 13 or newer (Electron 44+).
**It must be built on a Mac**; release.yml's macOS job does it on
`macos-latest`.

```bash
pnpm install
pnpm --filter @kanbini/desktop run build:notices
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @kanbini/desktop run package
# Output: apps/desktop/release/Kanbini-X.Y.Z-mac-universal.dmg
KANBINI_LAUNCH_SMOKE=1 apps/desktop/release/mac-universal/Kanbini.app/Contents/MacOS/Kanbini
```

macOS gets a minimal native menu (App, Edit, Window) where Windows and
Linux get none: Chromium routes Cmd+C / V / X / A / Z in text fields
through the app menu on macOS, so without one you couldn't paste into a
card. The page sees each key first, so the board's own Cmd+Z undo still
wins outside text fields.

## Verifying a packaged build

The app's `--launch-smoke` flag boots through migrations + opens the
control channel + exits 0/1 - same path the dev `pnpm test:launch`
uses. Electron's CLI parser eats unknown `--flags` before main runs
on the packaged exe, so the same check goes through an env var:

```powershell
# From the repo root after a successful package:dir
$env:KANBINI_LAUNCH_SMOKE="1"
& "apps/desktop/release/win-unpacked/Kanbini.exe"
Remove-Item Env:KANBINI_LAUNCH_SMOKE
```

Exit 0 = main bundle loads, better-sqlite3 native binding dlopens,
migrations run clean. Exit 1 = something broke; the error is on stderr.

For a manual visual check, just launch `Kanbini.exe` (no flag) - the
boards-home should open and seed the sample board if no `userData`
exists yet.

### The stale-installer trap (now caught automatically)

`apps/desktop/scripts/check-payload.mjs` runs automatically as
`postpackage` after every `pnpm --filter
@kanbini/desktop run package`. It checks ALL THREE Windows artifacts:
the newest `Kanbini Setup *.exe` and `Kanbini-*-portable-single-file.exe`
(both NSIS, so their `$PLUGINSDIR/app-64.7z` payload) and the newest
`Kanbini-*-win-*-portable.zip` (listed directly), via `7z l`, and
asserts every required sentinel file is present in each - `resources/app.asar`,
`NOTICES.md`, `mcp/index.js`,
`drizzle/meta/_journal.json`, the asar-unpacked better-sqlite3 binary
(`prebuilds/win32-x64.node`; both darwin binaries on a Mac,
`linux-x64.node` on Linux).
If anything's missing the script exits non-zero with a "stale-installer
trap" diagnostic and rebuild instructions, so a silently-broken
build can't escape the build machine.

Run standalone any time against the latest builds in `release/`:

```bash
pnpm --filter @kanbini/desktop run check:payload
```

The original-flavour manual mtime + 7z check is still useful when
the guard itself misbehaves or you want to inspect a different file:


The `release/` directory holds BOTH the loose `win-unpacked/` tree
AND the wrapped `.exe`. They can get out of sync if you ran
`package:dir` after `package` (only the unpacked tree updates) or
edited `electron-builder.yml` without rebuilding the `.exe`. Before
trusting a VM test failure as a code bug, confirm the installer's
mtime is at least as new as the most recent `electron-builder.yml`
edit:

```powershell
Get-Item "apps/desktop/release/Kanbini Setup X.Y.Z.exe" |
  Select-Object Name, LastWriteTime
Get-Item "apps/desktop/electron-builder.yml" |
  Select-Object Name, LastWriteTime
```

If the YAML is newer, rebuild (`pnpm --filter @kanbini/desktop run
package`) before re-testing. A quick payload sniff - does the .exe
actually contain `resources\drizzle\meta\_journal.json`? - catches
`extraResources` regressions specifically:

```bash
"/c/Program Files/7-Zip/7z.exe" e -y -o/tmp/peek \
  "apps/desktop/release/Kanbini Setup X.Y.Z.exe" '$PLUGINSDIR/app-64.7z'
"/c/Program Files/7-Zip/7z.exe" l /tmp/peek/app-64.7z | grep -i "_journal"
```

A missing line is a packaging bug; a present line means the failure
is genuinely in the code
that runs after install.

## What's in the output

`apps/desktop/release/win-unpacked/`:

```
Kanbini.exe              - the renamed Electron binary (main entry)
resources/app.asar       - main + preload + renderer + bundled deps
resources/app.asar.unpacked/
  node_modules/better-sqlite3/  - native .node, MUST be outside asar
resources/mcp/index.js   - the MCP stdio server bundle
resources/drizzle/       - committed Drizzle migrations (openDatabase
                            runs them on first launch + on each
                            schema bump; missing = crash on first
                            SQL call)
*.dll, *.pak, locales/   - Electron runtime + Chromium assets
```

The `better-sqlite3` unpack is non-optional: Node can't `dlopen` a
native module from inside an asar archive. `asarUnpack` in the YAML
config keeps it loadable.

The MCP bundle path is resolved in `apps/desktop/src/main/index.ts`
via `process.resourcesPath` (`<install dir>/resources/mcp/index.js`).
Settings → MCP renders this absolute path in the config snippet so
users can paste it directly into their AI client.

## Shipping unsigned

Builds ship without code-signing. What that looks like on each
platform:

### Windows

First-run SmartScreen popup:
> *"Windows protected your PC. Microsoft Defender SmartScreen
> prevented an unrecognized app from starting. Running this app
> might put your PC at risk."*
> `[More info]` → `[Run anyway]`

Two clicks to dismiss. Recommended copy for the Releases page or
README to set expectations:

> **First launch may show a Windows SmartScreen warning** because
> Kanbini isn't yet code-signed. Click **More info** → **Run anyway**.
> The app runs entirely offline and stores your data locally; you can
> inspect / export everything from inside the app (Settings → Data).

The `release/Kanbini Setup X.Y.Z.exe` installer and `release/Kanbini
X.Y.Z.exe` portable both behave this way. Both are per-user installs
(no UAC needed at install time either).

### macOS

No Apple Developer ID, no notarization. With no identity,
electron-builder falls back to an **ad-hoc** signature for arm64 /
universal builds (Apple Silicon refuses to run a binary with no
signature at all, and reports a modified one as "damaged"). Gatekeeper
still blocks the first launch of a downloaded copy:

> *"Kanbini" Not Opened. Apple could not verify "Kanbini" is free of
> malware...* `[Done]` `[Move to Trash]`

The user clicks Done, then System Settings → Privacy & Security →
"Open Anyway" (once). The release notes and README walk through it.
ADR-0040 originally deferred Mac over this; ADR-0077 ships it anyway
with the instructions, since the alternative was no Mac build at all.
Notarization ($99/yr Apple Developer Program) is the upgrade path, see
below.

### Linux

Neither the AppImage nor the `.deb` is signed, and neither needs to be:
Linux has no SmartScreen / Gatekeeper-style gate. See "Building for
Linux" for the Ubuntu 24.04 sandbox note.

## When / how to add signing later

If signing infra ever materialises, the wire-in points are:

- **`win.signtoolOptions`** in `electron-builder.yml` (or env vars
  `CSC_LINK` / `CSC_KEY_PASSWORD`). Microsoft's **Azure Trusted
  Signing** (~$10/mo, no USB token) or a traditional Windows
  **EV cert** (~$400/yr + USB token, instant SmartScreen trust)
  are the two realistic paths. OV certs (~$200/yr) work but
  SmartScreen still warns until you build download "reputation."
- **`mac.notarize: true`** + `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD`
  env vars. Requires an active Apple Developer Program membership.

Until then, leave both blank - electron-builder will log "signing
with signtool.exe" but the resulting .exe is unsigned (signtool with
no cert is a no-op). All three Windows downloads still work fine.

## What's NOT done yet (other than signing)

- **macOS dmg build from Windows** - not supported by electron-builder;
  it runs on a Mac (release.yml's macOS job).
- **App icon** - `directories.buildResources: build` is configured;
  drop `build/icon.ico` (Windows) + `build/icon.icns` (Mac) +
  `build/icon.png` (Linux, 512x512) and electron-builder picks them
  up automatically. Without them the default Electron icon ships.
- **License audit + NOTICES file** - done.
  `pnpm --filter @kanbini/desktop run build:notices` regenerates
  `NOTICES.md` at repo root from the production dependency closure;
  electron-builder ships it under `<resources>/NOTICES.md`. Rerun
  after any `pnpm install` that adds/removes/bumps a production dep.
- **Auto-update** - none, by design. The app makes zero outbound
  calls for updates; users download a new `Kanbini Setup X.Y.Z.exe`
  from the project's Releases page and double-click. NSIS overwrites
  the program files in place and `%APPDATA%\Kanbini` (DB +
  attachments + mcp-token) is preserved across the upgrade.

## Verifying the "remove my data on uninstall" hook on Windows

The renderer's Settings → Backup & restore → "Remove my data when
uninstalling" toggle writes
`HKCU\Software\Kanbini\RemoveDataOnUninstall` to 0 or 1 via
`reg.exe`. The NSIS `customUnInstall` macro in
`apps/desktop/build/installer.nsh` reads that key during uninstall
and conditionally `RMDir /r`s `%APPDATA%\Kanbini`. None of that
path is reachable in dev mode (NSIS only runs against a packaged
installer), so end-to-end validation needs a one-time install →
toggle → uninstall cycle. The cleanest place to do this is a
disposable Windows 11 VM - snapshot before, throw away after, your
host's `%APPDATA%` stays untouched.

**Setup (host):**

```bash
# From an elevated PowerShell on the build host (winCodeSign needs
# either elevation or Developer Mode - see top of this doc).
pnpm --filter @kanbini/desktop run package

# Copy the installer to the VM. Filename is `Kanbini Setup X.Y.Z.exe`
# where X.Y.Z is from `apps/desktop/package.json`.
ls apps/desktop/release/Kanbini\ Setup*.exe
```

**In the VM (snapshot first!):**

1. **Install.** Double-click `Kanbini Setup X.Y.Z.exe`. The
   installer is per-user (`perMachine: false`), so no UAC prompt;
   it installs to `%LOCALAPPDATA%\Programs\Kanbini\` and registers
   under HKCU. **A Yes/No dialog asks whether to create a desktop
   shortcut** (`installer.nsh` customInstall - electron-builder's
   `createDesktopShortcut` is binary, so the prompt is how we offer
   the choice; default is Yes, silent `/S` installs keep that
   default). The Start-menu shortcut is always created.

2. **Verify install layout.**
   ```powershell
   # Program files:
   ls "$env:LOCALAPPDATA\Programs\Kanbini"
   # User data (created on first launch):
   ls "$env:APPDATA\Kanbini"
   ```

3. **Test path A - leave data (the default).** Launch Kanbini,
   create a board, close it. Open the toggle's location and
   confirm the default is OFF:
   ```powershell
   reg query HKCU\Software\Kanbini /v RemoveDataOnUninstall
   # Expected: RemoveDataOnUninstall    REG_DWORD    0x0
   # (Or no value yet if you never opened Settings.)
   ```
   Uninstall via Add/Remove Programs → confirm
   `%LOCALAPPDATA%\Programs\Kanbini` is gone AND
   `%APPDATA%\Kanbini` still exists with your SQLite + attachments.

4. **Reset the VM snapshot, reinstall, then test path B - opt-in.**
   This time open Settings → Backup & restore → "Remove my data
   when uninstalling", flip it ON, close the app.
   ```powershell
   reg query HKCU\Software\Kanbini /v RemoveDataOnUninstall
   # Expected: RemoveDataOnUninstall    REG_DWORD    0x1
   ```
   Uninstall → confirm `%APPDATA%\Kanbini` is now gone too.
   `reg query HKCU\Software\Kanbini` should also fail
   (our HKCU subtree is cleaned by the same macro).

**Negative checks** (worth a one-time pass to catch the obvious
ways this could go wrong):

- **Mid-uninstall app held lock.** Open the app, then run
  uninstall without closing first. NSIS's `RMDir /r /REBOOTOK`
  queues anything still locked for delete-on-reboot - the
  uninstaller should complete and you'll see one or two files
  re-attempted at next boot.
- **Hand-wiped registry.** Delete `HKCU\Software\Kanbini` by
  hand, then uninstall. The missing key reads back as "" via
  `ReadRegDWORD`, which the `IntCmp $0 1` arm maps to the
  skip-remove branch - userData stays put. Same outcome as
  "user never opened Settings."

If anything diverges from the above, the bug is in
`build/installer.nsh` or in the renderer→main IPC writing the
registry value. The IPC half is dev-testable via `regedit` after
flipping the toggle in `pnpm dev`.

## Verifying upgrade-in-place on Windows

The update strategy is "user downloads a new installer and runs it
on top." NSIS overwrites the program files; everything under
`%APPDATA%\Kanbini` survives. This procedure validates the upgrade
path end-to-end in a disposable VM.

**Setup:** build two installers with different version numbers.

```powershell
# 1. Build v0.0.1 (or whatever apps/desktop/package.json says today).
pnpm --filter @kanbini/desktop run package
Copy-Item "apps\desktop\release\Kanbini Setup*.exe" "<somewhere>\v0.exe"

# 2. Bump the version, rebuild.
#    Edit apps/desktop/package.json "version" to e.g. 0.0.2.
pnpm --filter @kanbini/desktop run package
Copy-Item "apps\desktop\release\Kanbini Setup*.exe" "<somewhere>\v1.exe"

# 3. Revert the version bump so it doesn't sneak into a commit.
git checkout apps/desktop/package.json
```

**In the VM (snapshot first):**

1. **Install v0.exe.** Accept the desktop-shortcut prompt either
   way (doesn't matter for this test). Launch Kanbini, create a
   board called "Upgrade canary" with one card. Open Settings →
   Backup & restore, flip "Remove my data when uninstalling" ON.
   Close the app.

2. **Snapshot the things that must survive.**
   ```powershell
   # The mcp-token's first 8 chars - it MUST stay identical
   # across the upgrade, or every AI client config breaks.
   (Get-Content "$env:APPDATA\Kanbini\mcp-token").Substring(0,8)
   # The registry value - must also survive.
   reg query HKCU\Software\Kanbini /v RemoveDataOnUninstall
   # The DB exists.
   ls "$env:APPDATA\Kanbini\kanbini.sqlite"
   # Note the current version shown in Settings → About.
   ```

3. **Run v1.exe.** Same per-user installer, no UAC. Accept
   whatever the customInstall prompt asks. The installer should
   complete WITHOUT asking you to uninstall the prior version
   first (NSIS one-click upgrade-in-place).

4. **Verify everything survived.**
   ```powershell
   # mcp-token unchanged (compare the 8 chars to step 2).
   (Get-Content "$env:APPDATA\Kanbini\mcp-token").Substring(0,8)
   # Registry value still 0x1.
   reg query HKCU\Software\Kanbini /v RemoveDataOnUninstall
   # DB still there.
   ls "$env:APPDATA\Kanbini\kanbini.sqlite"
   ```
   Launch Kanbini. **Expected:**
   - Settings → About shows the new version (0.0.2 or whatever).
   - The "Upgrade canary" board is in the boards list with its
     one card intact.
   - The Remove-data toggle is still ON.
   - The MCP bundle path under Settings → AI integration still
     resolves (the install dir is stable across NSIS upgrades).

5. **If the migration count changed between versions**, also
   confirm the Drizzle migrations applied cleanly on launch (no
   error toast, no console error in the dev tools attached to
   the packaged app - `KANBINI_LAUNCH_SMOKE=1` is the cleanest
   way to assert this if you want it scripted).

**What FAILS this test (regressions to watch for):**

- `mcp-token` changed across the upgrade → every Claude Desktop /
  Claude Code config the user pasted now silently fails auth.
  Check that nothing in `apps/desktop/src/main/index.ts` writes
  the token unconditionally on startup.
- Registry value reset to 0 → the toggle persistence is broken;
  upgrade somehow ran the customUnInstall macro's cleanup branch.
  Check that NSIS isn't running customUnInstall on overwrite-
  installs (it shouldn't - but worth confirming).
- `%APPDATA%\Kanbini` wiped → the NSIS recipe lost track of the
  data-vs-program-files distinction. This would be a major bug,
  not a polish task.

## CI integration

GitHub Actions runs typecheck + the unit-test suite on pull requests
(see `.github/workflows/ci.yml`). Releases are built by
`.github/workflows/release.yml` (ADR-0077): one job per platform
(`windows-latest`, `macos-latest`, `ubuntu-latest`), each running
typecheck + tests, `package` (with its postpackage payload check) and
a launch smoke of the PACKAGED app (`KANBINI_LAUNCH_SMOKE=1`; on macOS
the Intel half of the universal app runs under Rosetta too). A tag push
then publishes one Release with the Windows and Linux files, and the
`.dmg` is added when the Mac build is done, so a slow Mac runner doesn't
hold up the rest; a manual
`workflow_dispatch` run (`gh workflow run release.yml --ref <branch>`)
builds everything as run artifacts without publishing. The e2e suite
is still local-only; a commented-out job in ci.yml shows how to add it.

The same `v*` tag also runs `.github/workflows/docker.yml`, which builds
the web edition's image (root `Dockerfile`, see `apps/web/README.md`)
and publishes it to `ghcr.io/jigglyy/kanbini` as `X.Y.Z`, `X.Y` and
`latest` (amd64). A manual run (`gh workflow run docker.yml --ref
<branch>`) publishes the branch name as the tag, never `latest`. Pull
requests that touch the image or the desktop sources it's built from
only build it.
