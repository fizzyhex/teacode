# Dependency surfacing round (brief for Neon, after the magic images round)

Goal: teacode stays easy to spin up on a clean Windows machine. Every dependency is shown to the user, and the user decides what gets installed. A message that only the agent sees doesn't count as telling the user.

Owner decisions (2026-12-18):
- Draw a clear line between **necessary to function** and **nice to have**.
  - Necessary things are found, checked and fixed during setup and in the app, with a clear message when missing.
  - Nice-to-haves are **advertised, never forced**: the user sees what each adds and turns it on themselves. Most users will want things like yt-dlp, but not everyone needs them.
- **Sandbox features are nice-to-haves too.** That covers the sandbox itself and its toolchain: pandoc, ImageMagick, ripgrep, ffmpeg, and uv with its Python packages and yt-dlp. Today the toolchain downloads in the background on the first sandboxed session. It should become something the user opts into.
- **Leave README.md as it is.**
- **Strata** is an open-source model server, not the owner's. The phone/web Approvals sheet names it (`packages/pwa/src/components/ApprovalsSheet.tsx:340`, "model servers (Strata, Ollama, llama-server)"). Either make that mention contextual (name only the servers this device actually has configured) or make it generic.

## Audit findings to act on

These are from the 2026-12-18 audit of origin/main plus the web search branch. Paths are relative to the repo root.

### Necessary to function

1. **Git for Windows / bash.** `packages/daemon/src/tools/shell.ts:102-127` looks in Program Files only, then `bash` on PATH, then `wsl`, then `cmd.exe`. The tool still tells the model it's bash whatever shell it got.
   - Add the per-user install path (`%LOCALAPPDATA%\Programs\Git`).
   - Never present a non-bash shell as bash.
   - Have setup and a tip detect a missing Git and offer a one-click install (winget). The sandbox needs it too: the setup wizard recommends the sandbox without saying so.
2. **Daemon port 4789 already taken.** The only message is an `eprintln` in `crates/teacode-ui/src/daemon_supervisor.rs:258,264`, which the user never sees. Show a visible message instead.
3. **First model.** The desktop picker says "No models detected — check the daemon" (`crates/teacode-ui/src/app.rs:12707`). Point a new user to Providers, as the PWA does (`ModelSheet.tsx:194`).
4. **`git` missing** makes every folder look like "not a git repository" (`packages/daemon/src/git/git.ts:193,303-311`). Say that git is missing instead. Fixing item 1 covers this.

### Nice to have: advertised, user-controlled

Each one gets:
- a short "what this adds" line;
- a way to turn it on (a tip card or a Settings row with an Install button);
- a clear state when it's off;
- no mention to the agent while it can't work. An agent prompt should never advertise a tool that will fail.

5. **Web search backend.** On a fresh install, `tc web_search` is in the prompt but fails with "No web search backend configured…". The Settings row is just an Auto/SearXNG/donsetch/None dropdown with no explanation.
   - Explain the options.
   - Consider an optional "Set up local search", where teacode runs SearXNG through its own uv-managed Python.
   - Until a backend exists, leave `tc web_search` out of the prompt. `tc web_fetch` works without one, so it stays.
6. **Headless browser** (`tc browser` with no desktop app, e.g. Discord). It needs agent-browser, Node and Chrome. Only the agent is told (`packages/daemon/src/browser/agent-browser.ts:96-103`).
   - Offer to install it into `<home>/tools/agent-browser`, the managed path that is looked up but never created (`agent-browser.ts:31-34,55`).
   - Tell the user when it's missing.
7. **uv → sandbox Python packages + yt-dlp** (`packages/daemon/src/sandbox/python.ts`). Nothing installs uv, and the only message goes to the agent (`sandbox/service.ts:815-816`). Advertise it to the user with an install option.
8. **Sandbox toolchain** (`packages/daemon/src/sandbox/toolchain.ts:55-101`, pandoc / ImageMagick / ripgrep). Currently downloaded automatically in the background (`service.ts:441-442`). Make it opt-in and show its state. ffmpeg detection can stay as it is, but show it too.
9. **WebView2** (desktop browser tab). Only a raw "Failed to create browser tab" reaches the agent (`crates/teacode-ui/src/app.rs:5349,5378`). Show something the user understands.
10. **Magic images / Openverse** already follow this pattern (opt-in in Settings). Check that they still do after the magic images round.

### Disclosure

11. Add to PRIVACY.md's "contacts without being asked" table, keeping each entry tied to its opt-in:
    - the sandbox toolchain downloads from GitHub;
    - uv's Python and PyPI downloads;
    - SearXNG's upstream engines, if teacode runs it;
    - Openverse;
    - agent-browser's Chrome download.
12. The demo mesh data ships `cayde@github`, `C:\Users\cayde\orca\…` and `coi-sim.tail8a2f.ts.net` in the bundles (`crates/teacode-ui/src/mesh_demo.rs`, `packages/pwa/src/lib/mesh-demo.ts`). Replace them with neutral placeholders.

## How to tell it's done

- **Fresh-machine walkthrough.** Use a clean Windows user profile, or a VM if one is available. Never touch the real `~/.teacode` or `~/.chat`. With nothing extra installed, record what the user sees at install, in setup, in Settings and in tips, and what the agent is told. Expected:
  - every necessary dependency has a visible check and fix;
  - every nice-to-have has a visible "what it adds" and an opt-in;
  - no tool is advertised to the agent that would fail.
- Then turn each nice-to-have on, one at a time, and confirm it installs, works, and shows as on.
- Unit tests for the detectors and the prompt gating.
- Keep the web search eval passing: rerun the fixed suite on coi-sim, which has search configured, and check for no regression.

Same rules as before:
- commit only on the working branch;
- never merge or push main;
- no guardrail nudges;
- coi-sim's GPU is for Strata only;
- never kill processes by image name;
- test daemons get their own TEACODE_CHAT_DIR, TEACODE_TMP_DIR, TEACODE_HOME and port.
