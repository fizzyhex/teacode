# teacode

Native GPUI desktop client and Bun-based daemon for the teacode agent harness.

## Prerequisites

- [Bun](https://bun.sh/) (for the daemon, CLI, and protocol packages)
- [Rust / Cargo](https://rustup.rs/) (for the native GPUI desktop UI)

## Setup

Install JavaScript/TypeScript workspace dependencies:

```sh
bun install
```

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

## Other Commands

```sh
# Run the CLI
bun run cli

# Run tests
bun test

# Type-check TypeScript packages
bun run typecheck
```
