<p align="center">
  <img src="assets/icon/app/riso-green-orange-512.png" width="160" alt="teacode icon: a two-colour risograph print of a fluted teacup on a saucer, steam rising, a tea bag tag on its side, in front of an orange sun, in hunter green and orange on cream">
</p>

<h1 align="center">teacode</h1>

<p align="center">Native GPUI desktop client and Bun-based daemon for the teacode agent harness.</p>

## Install

**Windows 10/11 (x64)**, in PowerShell:

```powershell
irm https://github.com/fizzyhex/teacode/releases/latest/download/install.ps1 | iex
```

It downloads the latest setup from GitHub Releases, checks it against the release's `SHA256SUMS.txt` and opens teacode's installer. It installs for you only (no admin) and puts teacode in Start. Run the same line again to update; `$env:TEACODE_VERSION = '0.0.1'` first installs a particular version, and `$env:TEACODE_SILENT = '1'` installs without the window. Because it downloads outside a browser, Windows doesn't show the SmartScreen prompt for it (Smart App Control, if you've turned it on, may still block unsigned apps).

Or download from the [latest release](https://github.com/fizzyhex/teacode/releases/latest):

- **`teacode-setup-<version>-x64.exe`**: open it and choose **Install**. Releases aren't code-signed, so Windows may show *"Windows protected your PC"* for a setup downloaded in a browser: choose **More info**, then **Run anyway**.
- **`teacode-<version>-windows-x64.zip`**: portable; unzip anywhere and run `teacode-ui.exe`.

teacode lives in `%LOCALAPPDATA%\teacode`; your sessions and settings stay in `~/.teacode` and `~/.chat`, so updating or reinstalling keeps them. teacode tells you in chat when a new version is out. Remove it from **Settings > Apps**.

macOS and Linux builds aren't released yet: build from source below.

**Privacy:** teacode collects no data and sends nothing to its authors; it only checks GitHub for updates and talks to the services you set up. Details: [PRIVACY.md](PRIVACY.md).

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

`--stage binaries|package|checksums` runs one part (the default runs all three): `binaries` builds and gathers `teacode-ui.exe` and `teacode-daemon.exe` into `dist/release/stage/bin/`, `package` packs the setup, zip and `install.ps1` from there, and `checksums` writes `SHA256SUMS.txt` over what's in `dist/release/` at that moment.

**Signing later.** Releases are unsigned for now. `release.yml` runs the stages separately with two empty signing steps between them (after `binaries`: our two exes; after `package`: the setup), so a signer drops in without touching the build: SignPath, Azure Artifact Signing, or a cloud-HSM certificate (Certum, SSL.com eSigner) through `signtool`. Each step is skipped while the repository variable `SIGNING` isn't `true`; the workflow has a commented example. Checksums are computed after the last signature, so installed apps keep verifying updates. Signing has been tried with a throwaway certificate: the signed teacode-ui.exe, the Bun-compiled teacode-daemon.exe and the signed setup all run, and the signed setup still finds its payload (a signer pads the file before the signature; `payload.rs` looks past it, and clears the setup's signature entry from the teacode-ui.exe it installs). A signed teacode-ui.exe goes into the setup without its own signature, so the copy the setup installs is unsigned (the zip's is signed). Both exes carry the same product name ("teacode") and version in their version resource, as signing services ask.

To try `install.ps1` against a local build, serve `dist/release/` over HTTP and set `TEACODE_INSTALL_URL` to it (with `TEACODE_INSTALL_SANDBOX`, below, to keep the install off your real one).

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
