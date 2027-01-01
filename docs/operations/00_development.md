# Development

## First checkout

Install [Vite+](https://viteplus.dev/guide/) (`vp` provides the pinned Node version from `package.json`):

```sh
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
```

On Windows, clone with long paths enabled so `.repos/` checks out cleanly:

```powershell
git clone -c core.longpaths=true https://github.com/pingdotgg/t3code.git
```

From the repository root:

```sh
vp i
vp run dev
```

Open the pairing URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Linked Windows worktrees

Outside CI, read and edit files without running package commands. For tests, builds and development,
use PowerShell at the worktree root. The launcher looks for the Node version in `package.json`
in the Vite+ runtime directory and on PATH without launching the downloader. If it cannot find
the pinned runtime, stop. Even asking the Vite+ fallback for a version can trigger a download.

Keep the slash quoted in the Dev and Setup Worktree commands in `t3.json`. Otherwise cmd.exe
reads the slash as a switch. In PowerShell, read `$LASTEXITCODE` at the next prompt after Ctrl+C.
An `exit $LASTEXITCODE` on the interrupted command line won't run.

```powershell
& (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts test run scripts/check-changed.test.ts
& (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts run dev
& (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts --dir apps/mobile run dev:client
& (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts --dir apps/mobile-nitro run start
```

The runner checks this checkout and waits for a running setup. If packages are missing, put
`--allow-install` before the task (before `--dir` if present), as in
`& (./scripts/worktree.cmd node) scripts/run-with-dependencies.ts --allow-install run dev`.
This has standing approval in a linked worktree when all of these hold:

- `.t3/shared-dependencies` exists.
- `pnpm-lock.yaml` matches `main` (`git diff --quiet main -- pnpm-lock.yaml`).
- `.t3` has no `setup-failed` and no stale `setup-running`.

Stop and ask for main, a checkout without the shared store, a lockfile edit, a nested install, or a failed
or stale setup. Never run bare `vp i` here.

An install from the shared store runs beside tests and checks, and such installs take turns on the store. An
install into a checkout's own store runs alone. Cancelling a queued
install leaves nothing to repair. Stopping one that has started, including when memory runs low, needs an
authorized repair. pnpm keeps temporary files in shared packages while it works, so a readiness check that
fails in a shared checkout waits for the store and checks once more before it reports a problem.
For failed, interrupted or stale setups, check the setup output and request an authorized repair
or use a fresh worktree. Keep the markers and dependency directories intact. A receipt is bound to
one checkout and branch. Switching branches can require a fresh checkout even when the lockfile matches.
If a commit stops because its checks are missing,
run an authorized test or build through the runner and retry the commit after it passes.
Use a separately authorized ordinary clone to update dependencies and regenerate the lockfile.

New checkouts can share package folders through a private store in `%LOCALAPPDATA%\JeonGu\pnpm-store`.
To turn this on, create the store folder and set `JEONGU_SHARED_DEPENDENCIES=1` for the Setup Worktree action. Setup records the choice in
`.t3/shared-dependencies` before the first install. Delete that file to go back, but only while nothing
is installed. Existing checkouts keep their own packages, and neither kind falls back to the other.
In a shared checkout a direct `pnpm run` or `pnpm exec` stops with a settings mismatch. Use the runner.

Prune `%LOCALAPPDATA%\JeonGu\pnpm-store` only manually with owner approval once old lockfile
generations build up (roughly 12 GiB unique is a prompt to check, not a hard gate). Stop before
pruning if any install is actively running (check whether the PID in any worktree's `.t3/setup-running`
file is alive rather than blocking on a stale marker, plus any running `pnpm`/`vp` install), if any
live shared worktree (`.t3/shared-dependencies` and `node_modules`) is missing from `v11/projects`, or
if no live registered shared worktree is ready with `pnpm-lock.yaml` matching `main` (otherwise pnpm
wipes the warm store). Before the first real prune, verify on a disposable `%TEMP%` store that pinned
`pnpm store prune` preserves `directory:` local packages, hoisted links under
`node_modules/.pnpm/node_modules`, and post-prune readiness. Always pass `--store-dir
%LOCALAPPDATA%\JeonGu\pnpm-store`, `pnpm_config_enable_global_virtual_store=true`, and a separate
private `pnpm_config_cache_dir` so pruning does not clear `%LOCALAPPDATA%\pnpm-cache\v12`, then confirm
every surviving shared worktree still passes readiness checks afterwards.

Do not use the runner's install flag to authorize installs inside other tasks. Scenario proof,
changed-file patch checks and release smoke refuse nested installs in linked Windows worktrees
outside CI (so `check:changed` fails its patch check whenever a change here affects what gets installed). Run
changed-file patch checks and release smoke from an ordinary checkout or CI, and run scenario
proof on macOS, Linux, or CI. The first-checkout instructions still apply to main, other
platforms and CI.

## Forge mirror (optional)

GitHub is the source of truth; [source.tanstack.com/@pingdotgg/t3code](https://source.tanstack.com/@pingdotgg/t3code) is a two-way mirror for parallel agent work:

```sh
git remote set-url origin https://source.tanstack.com/@pingdotgg/t3code.git
git remote add github https://github.com/pingdotgg/t3code.git
src auth login --web && src auth setup-git
```

With `origin` on the mirror, use `src` instead of `gh`. PRs into `main` still merge on GitHub, and numbers can differ between forges—use the GitHub number in text that reaches GitHub.

## Running dev servers

- `vp run dev` (server + web), `vp run dev:desktop` (Electron), `vp run dev:server`, `vp run dev:web`. See [apps/mobile/README.md](../../apps/mobile/README.md) for mobile.
- To hot reload a trusted worktree in the desktop app you already have open, run `vp run dev:web` in that worktree and paste its **Local** URL into **View → Use Custom Frontend…**. This starts only Vite. The checkout needs the desktop frontend plugin in its Vite config and a compatible desktop bridge and server API. Leave T3 Connect settings unset to inherit the desktop build’s public configuration. See [custom frontends](../user/custom-frontends.md) for LAN and Tailscale setup, verification and recovery.
- Pass flags after the task name. Use `vp run dev --help` for options and `vp run dev --dry-run` to check the selected ports and base directory without starting a server. Read actual ports from the running server's `[dev-runner]` output (`T3CODE_PORT_OFFSET` / `T3CODE_DEV_INSTANCE` override).
- **Resource monitor:** First start builds `native/resource-monitor` via Cargo when missing; without Rust, dev starts without process telemetry.
- **Sharing:** `vp run dev --share` exposes the web port over Tailscale and prints a pairing URL. Add `--built` to serve `apps/web/dist` via `vp build --watch` (no HMR, faster over slow links). Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev—Vite proxies `/api` and `/ws` single-origin.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.t3/startup-profiles/<timestamp>`.

### Dev state

Never serve from `~/.t3/userdata`. The [dev runner](../../scripts/dev-runner.ts) selects the home.
The [server](../../apps/server/src/config.ts) chooses the state directory inside it.
An isolated `--home-dir <home>` overrides both defaults and uses `<home>/userdata`. Only the linked worktree’s own `.t3` home seeds automatically.

- **Linked worktree** — the default `<worktree>/.t3/userdata` takes precedence over `T3CODE_HOME`. First start seeds an empty worktree from a read-only snapshot of the live database if it is at most 500 MiB. Use `--no-seed` or `T3CODE_DEV_SEED=0` to skip.
- **Plain clone or main checkout** — the default is `~/.t3/dev`. Passing `~/.t3/dev` as the home would add an extra directory.
- **Manual refresh** — follow [Dev servers and test data](../../AGENTS.md#dev-servers-and-test-data). The [migration](../../apps/server/scripts/migrate-dev-db.ts) replaces the destination and needs room for the full snapshot before pruning. Its `--base-dir` and the runner's `--home-dir` must name the same isolated home.

### Measure history reads locally

Set `T3CODE_DEBUG_HISTORY_READS=1` in the **server process** environment and restart that server. For a managed service, put the line in `service.env` under its T3 home. Only the exact value `1` enables the probe. Unset it and restart to stop. Existing files remain on disk.

Each minute and on clean shutdown, the server appends one aggregate to `debug/history-reads.ndjson` next to the database, with up to three numbered backups at 4 MiB per file. The probe has no upload path. It keeps source thread IDs in memory for a batched read-only lookup. It writes no IDs, titles, search terms, commands, tool names or content.

- `requests` counts calls by route. `open` counts accepted client open signals and skips receipt replays and plain read marks. Windows, snapshots, history and work pages can load automatically.
- `groups` counts rows by route, item kind, source thread (root, fork or subagent), item age and thread inactivity. Both ages use last update time. Inherited rows count against their source. Tasks delegated from a linked environment count as subagents. If the thread changed after the first read in a group, inactivity is unknown.
- `outputs` counts command and tool rows with output present on detail requests, completed command subscriptions and exports. Completed command subscriptions include guest reads and count the text returned. Results can be clipped. Keep exports separate. Agent rows count after response limits, task result lookups count internal reads, and handoffs count selected rows before delivery.
- Check `droppedRows`, `lostIntervals`, missing time ranges and unknown groups before using a low count. The probe limits each batch to 4,096 distinct counter keys. It cannot see local cache hits, prove a person read an output, or establish that deletion is safe.

### Replay provider

`vp run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

Subagents and background shells only exist on ACP v2. To see them, add another local ACP agent in Settings → Providers with command `node` and arguments `apps/server/scripts/dev-replay-agent.ts --acp-v2` (absolute path), then pick its `Subagents` or `Background shell` model.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the main checkout's gitignored `.env` (which `t3.json` links into worktrees):

```sh
openssl rand -hex 32
# Add to .env: T3CODE_DEV_AUTH_TOKEN=<value>
```

Restart `vp run dev --share` and open its printed pairing URL once per browser profile. Never commit or publish the token or startup URLs. Desktop and non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `vp run check:changed` — CI's fast checks for your branch (format, lint, knip, i18n catalogs, lint and type check of the affected packages, nearby tests, and React Compiler coverage).
- Focused iteration: `vp test run <files>`, `vp run test:cached <files or folders>` for several server test files (repeats only those that failed or whose inputs changed), `vp run check <paths>`, `vp run knip:check`, `vp run lint:mobile`.
- `apps/web` uses real Chromium (`*.browser.test.{ts,tsx}`) for DOM/React tests (no jsdom) and Node for `*.test.ts`.
- `vp run check` is the one static check: format, lint, type errors and the Effect rules in Oxlint's type-aware pass, plus `astro check` for `apps/marketing`. Pass paths to check part of the workspace; `astro check` then runs only for a root-level path or one under `apps/marketing`, `apps/docs` or `packages/shared`. It runs `effect-tsgo vp check`, the Effect build of Oxlint; stock `vp lint` and `vp check` reject the config's `effecttsgo` plugin. On Windows, open the workspace through WSL for VS Code's `.vscode/tsdk/tsgo`.

### Windows worktree memory checks

On Windows, root test runs, changed checks, checks and builds are scheduled per user across both the primary checkout and linked worktrees. Four jobs (tests, checks and shared-store installs) can run at once if they come from different checkouts. Each one after the first waits until at least `12 GiB` physical RAM and `16 GiB` Windows commit are available, then keeps the next overlapping start waiting for up to 15 seconds so its own memory use shows up first. A checkout runs one job at a time. Builds and installs into a checkout's own store run alone, and no other job starts while one is waiting. Checkouts on commits from before these rules do not follow them until rebased. Every managed start requires at least `4 GiB` available physical RAM and `5 GiB` available Windows commit, and a 500 ms monitor stops the process if live headroom falls to `<= 3 GiB` RAM or `<= 4 GiB` commit. A waiting command names what is busy and gives up after 10 minutes. Press Ctrl+C to cancel. CI, custom test configs, manual installs, package-directory commands and raw test binaries are outside this scheduling path.

Ordinary local commands (`vp test run`, `vp run check`, `vp run check:changed`, `vp run build`) fall back to `1` worker when `.t3/workload-budgets.json` is absent or lacks a matching entry after edits, provided live headroom meets the `4 GiB` / `5 GiB` start floor. Two workers and routed `repositoryCheck` tests (`measuredTest`) still require matched local measurements: in a separately authorized baseline run, use a Windows Job Object to measure peak job commit and sample the sum of private working sets across its processes. Match the machine, arguments and inputs. Use `workloadKey` from `scripts/lib/workload-memory.ts` with the stage name, its argument list and checkout root. Append `/1` or `/2` for the worker count. Keep the results in the checkout's ignored `.t3/workload-budgets.json` with these fields.

- `machine` is the local Node hostname. Never copy measurements to another PC.
- `hold` stops work when true. Set `pressure` to true to restrict tests to one worker and decline routed `repositoryCheck` tests. Keep external workload holds in force.
- `samples` maps each key to its array of successful measurements. Each entry has numeric `privateMiB` for peak aggregate process-tree private working set and `commitMiB` for peak job commit. Keep every matched peak. Refresh the readings if dependencies or workload scope change.

If `.t3/workload-budgets.json` exists, malformed JSON, a machine mismatch, or `hold !== false` fails closed. Routed `repositoryCheck` tests fail closed without a matching `pressure: false` 1-worker entry. The runner never calibrates automatically, and the `check:changed` dependency patch check (`install`) remains on hold pending separate setup clearance in both primary and linked checkouts.

## Desktop artifacts

Unsigned local builds write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
# Linux ARM64: vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64
```

Run `vp run dist:desktop:artifact --help` for `--arch`, `--signed`, and `--keep-stage`.

### Linux AppImage prerequisites

Build on Linux (the browser-secret helper links against `libsecret`). Install Rust stable (`rustup`), C/C++ build tools, `libsecret` dev headers, `pkg-config`, ImageMagick, and Electron runtime libs (`gtk3`, `nss`, `alsa`, `gbm`):

```sh
# Ubuntu 24.04 / Debian 13 (on 22.04/Debian 12 use libgtk-3-0 and libasound2)
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1

# Fedora
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm

# Arch
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

### macOS DMG prerequisites

Install Xcode Command Line Tools (`xcode-select --install`) and Rust. For cross-arch/universal builds:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools (**Desktop development with C++**, Windows SDK, MSVC build tools, Spectre-mitigated libraries), then add the Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc   # or aarch64-pc-windows-msvc
```

WSL support also requires passing the Linux CLI archive via `--wsl-runtime`; see [release runbook](./03_release.md#windows-payload-topology-and-update-validation). For signing and macOS passkeys, see [release](./03_release.md) and [Connect setup](./02_connect-setup.md#desktop-passkeys).
