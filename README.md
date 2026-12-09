<p align="center">
  <img src="assets/icon/app/riso-green-orange-512.png" width="160" alt="teacode icon: a two-colour risograph print of a fluted teacup on a saucer, steam rising, a tea bag tag on its side, in front of an orange sun, in hunter green and orange on cream">
</p>

<h1 align="center">teacode</h1>

<p align="center">Native GPUI desktop client and Bun-based daemon for the teacode agent harness.</p>

## Install

**Windows 10/11 (x64):** download **[teacode-setup-x64.exe](https://github.com/fizzyhex/teacode/releases/latest)** from the latest release, open it and choose **Install**. It installs for you only, needs no admin, and puts teacode in Start. Or, in PowerShell:

```powershell
irm https://github.com/fizzyhex/teacode/releases/latest/download/install.ps1 | iex
```

Releases aren't code-signed yet, so Windows may show *"Windows protected your PC"* for the downloaded setup: choose **More info**, then **Run anyway** (the one-liner checks the download against the release's `SHA256SUMS.txt` first). teacode lives in `%LOCALAPPDATA%\teacode`; your sessions and settings stay in `~/.teacode` and `~/.chat`, so updating or reinstalling keeps them. teacode tells you in chat when a new version is out. Remove it from **Settings > Apps**. A portable zip is on every release too.

macOS and Linux builds aren't released yet: build from source below.

## Prerequisites

- [Bun](https://bun.sh/) (for the daemon, CLI, and protocol packages)
- [Rust / Cargo](https://rustup.rs/) (for the native GPUI desktop UI)

## Setup

Install JavaScript/TypeScript workspace dependencies:

```sh
bun install
```

## All-in-one (Daemon + PWA + UI)

Build, start, and stop the daemon, PWA, and desktop UI together:

```sh
# Build PWA + desktop UI (debug or release)
bun run stack build
bun run stack build --release

# Build, start daemon, wait for /health, and launch UI
bun run stack start
bun run stack start --release
bun run stack start --no-build --foreground

# Check status, inspect logs, restart, or stop everything
bun run stack status
bun run stack logs
bun run stack restart --release
bun run stack stop
```

### Deploy to another Windows machine

`bun run stack deploy <ssh-alias>` puts this checkout on a Windows machine that already
runs teacode (installed by `peer.install`) and restarts it there:

```sh
bun run stack deploy coi-sim                 # daemon + PWA + release teacode-ui
bun run stack deploy coi-sim --no-ui         # daemon + PWA only
bun run stack deploy coi-sim --no-build      # what was last built for coi-sim
bun run stack deploy coi-sim --shot ui.png   # also capture the remote UI (in-app automation)
```

It builds everything here (the remote needs no toolchain; set `CARGO_TARGET_DIR` and
`TEACODE_DEPLOY_DIR` to keep builds off a full disk), copies it to `%LOCALAPPDATA%\teacode\`,
restarts the daemon through its `teacode-daemon` scheduled task and teacode-ui in the
signed-in desktop session, adds a Start menu "teacode" shortcut on first deploy, and waits
for `/health` to report the new `commit`, locally there and on the tailnet. `~/.teacode`
(identity, tokens, peers) and `~/.chat` are left as they are.

## Daemon

The daemon runs the session engine and WebSocket RPC server (`packages/daemon`).

```sh
# Start the daemon
bun run daemon

# Start with auto-reload on file changes
bun run dev:daemon
```

By default, the daemon listens on `127.0.0.1:4789` (with a health check at `http://127.0.0.1:4789/health`). You can override the bind address with:

- `TEACODE_HOST` (default: `127.0.0.1`)
- `TEACODE_PORT` (default: `4789`)

## UI

The desktop UI is a Rust/GPUI crate (`crates/teacode-ui`) that connects to the running daemon.

```sh
# Run in debug mode
cargo run -p teacode-ui

# Build a release binary
cargo build -p teacode-ui --release

# Run the release binary
cargo run -p teacode-ui --release
```

By default, the UI connects to `ws://127.0.0.1:4789`. Set `TEACODE_URL` to point it at a different daemon address.

## Releasing

`bun run release` builds the Windows installer, the portable zip, `install.ps1` and `SHA256SUMS.txt` into `dist/release/`. Pushing a `v*` tag runs `.github/workflows/release.yml`, which checks the tag against the version in `package.json` and `crates/teacode-ui/Cargo.toml`, runs the typecheck and Rust tests, builds, smoke-tests the daemon and the installer (in a sandbox), and publishes the GitHub release.

The installer is teacode-ui itself (`crates/teacode-ui/src/setup/`): `teacode-setup.exe --silent [--no-launch] [--desktop-shortcut] [--launch-at-login]` installs without a window, and `teacode-ui.exe --uninstall [--silent] [--purge]` removes it. `TEACODE_INSTALL_SANDBOX=<folder>` installs into that folder (and a scratch registry key) instead, for tests. A `stack deploy` over a release install turns it into a dev build in place; running the setup again brings the release back.

## Other Commands

```sh
# Run the CLI
bun run cli

# Run tests
bun test

# Type-check TypeScript packages
bun run typecheck
```

## Licence

teacode is released under the [MIT licence](LICENSE), Copyright (c) 2026 fizzyhex. It includes third-party code under its own licences (all OSI-approved): see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
