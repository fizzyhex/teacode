# Dependency Surfacing — `fizzyhex/dependency-surfacing`

Branch: `fizzyhex/dependency-surfacing` (branched from `fizzyhex/search-domains`).
Code commit deployed on `coi-sim`: `f2670d7`. Not deployed to `cayd-pc`.

## 1. Necessary vs. nice-to-have dependencies

| Dependency | Tier | Why | Prompt / tool behaviour when missing |
|---|---|---|---|
| **Bundled daemon + port `4789` free** | Necessary | Required for desktop UI to talk to teacode. | Persistent banner above composer (`Can't start the daemon`) explaining whether port 4789 is occupied by another process or the daemon failed to start. |
| **Git for Windows (`git.exe` + Git Bash)** *(Windows)* | Necessary (shell + git + sandbox) | Provides `bash` for the shell tool, `git` for repo status/diff, and is required by the Windows sandbox. | Shell tool falls back to `cmd.exe` and describes itself honestly as `cmd.exe` (never `bash`); `git.status` reports `gitMissing: true` instead of "not a git repo"; startup tip + Devices → Optional tools offer one-click `winget install --id Git.Git`. |
| **At least one model provider or local model server** | Necessary | Needed before an agent can answer. | Empty model picker says: *"No models yet — add a provider or local model server in Providers."* |
| **Web search backend (SearXNG URL / mesh peer / `donsetch`)** | Nice-to-have | Adds live web search (`tc web_search`). | `tc web_search` is **omitted** from the agent system prompt until a backend is configured (`tc web_fetch` remains available). Live status line under Devices → Agents → Web search. |
| **Headless browser (`agent-browser` + Chrome)** | Nice-to-have | Lets headless/PWA/Discord sessions render JS-heavy pages via `tc browser`. | `tc browser` is **omitted** from the agent system prompt when neither the desktop UI nor `agent-browser` is available. Opt-in **Install** button under Devices → Optional tools installs into `<home>/tools/agent-browser` on demand. |
| **Sandbox toolchain (`pandoc`, `imagemagick`, `ripgrep`, `ffmpeg`)** | Nice-to-have | Adds document conversion, image processing, and fast search inside the sandbox. | Off by default — **no background GitHub downloads** at startup. Opt-in toggle under Devices → Optional tools; per-tool status shown only when enabled. |
| **Sandbox Python & `yt-dlp` (`uv`)** | Nice-to-have | Adds an isolated Python 3.12 runtime and `yt-dlp` inside the sandbox. | Off by default — **no background `uv`/PyPI downloads** at startup. Opt-in toggle + **Install uv** action under Devices → Optional tools; status shown only when enabled. |
| **Magic images (Openverse)** | Nice-to-have | Lets agents illustrate replies with Creative Commons images. | Off by default; prompt line omitted when off. Toggle, key entry, registration, licence filter, and "Hide sensitive images" under Devices → Agents. |
| **Microsoft Edge WebView2 Runtime** *(Windows desktop)* | Nice-to-have | Powers built-in browser tabs in the desktop app. | Non-fatal; if creation fails, surfaces an explicit toast explaining that WebView2 Runtime is needed and where to get it. |

## 2. What the user now sees for each

- **Setup wizard (Windows desktop)**: Welcome screen checks for Git for Windows (`git.exe` on `PATH` or in standard system / `%LOCALAPPDATA%\Programs\Git` install paths) and notes under the sandbox option whether Git for Windows was detected or is required before enabling the sandbox.
- **Daemon startup & port conflict banner**: `DaemonSupervisor` captures `startup_issue` when `Health::Other` detects another process on port 4789 or when spawning fails, surfacing a clear persistent banner above the composer instead of silently hanging.
- **Empty model picker**: Replaced *"No models detected — check the daemon"* with *"No models yet — add a provider or local model server in Providers."*
- **Missing Git tip & git status**: On Windows, `missingGitDetector` emits a startup tip with a one-click `winget install --id Git.Git` command; `git.status` returns `gitMissing: true` instead of misreporting a repo as "not a git repo".
- **Devices sheet — Agents & Optional tools (PWA + Rust desktop)**:
  - **Agents → Web search**: Shows live availability status (e.g. *"No search backend set up yet — tc web_search is hidden from agents until configured."* when off, or the active backend when configured).
  - **Optional tools** (new group below **Agents**, matching the restructured Devices layout: group, one-line description, details only when on):
    - *Git for Windows* (Windows only, shown when missing) with one-click install.
    - *Headless browser* with status (`Installed` / `Not installed`) and opt-in **Install** button (`dependencies.install` target `headlessBrowser`).
    - *Sandbox toolchain* opt-in toggle; when enabled, shows `pandoc`, `imagemagick`, `ripgrep`, and `ffmpeg` states.
    - *Sandbox Python & yt-dlp* opt-in toggle; when enabled, shows Python/`uv` state and an **Install uv** button if `uv` is missing.
- **Prompt gating (`applyRuntimeCapabilities`)**:
  - `tc web_search` is stripped from the system prompt when no search backend is available (`tc web_fetch` stays).
  - `tc browser` is stripped when neither a desktop UI nor `agent-browser` is available.
  - Shell tool schema & prompt describe `cmd.exe` accurately when Git Bash is unavailable.
- **Disclosure & neutral copy**:
  - `PRIVACY.md` now documents all 5 opt-in external touchpoints (Web search / SearXNG, Magic images / Openverse, Headless browser / `agent-browser` + Chrome, Sandbox toolchain GitHub downloads, Sandbox Python & `yt-dlp` / `uv` + PyPI).
  - `ApprovalsSheet.tsx` replaced the hardcoded `(Strata, Ollama, llama-server)` mention with *"its daemon and any local model servers you run"*.
  - `mesh_demo.rs` and `mesh-demo.ts` replaced personal handle/paths/hostnames (`cayde@github`, `C:\Users\cayde\...`, `coi-sim`, `tail8a2f.ts.net`) with neutral placeholders (`alex@github`, `C:\Users\alex\projects\teacode\mesh-ui`, `lab-box`, `tail0000.ts.net`).
  - `README.md` left untouched.

## 3. Fresh-profile walkthrough

Tested against an isolated throwaway daemon (`TEACODE_HOME`, `TEACODE_CHAT_DIR`, `TEACODE_TMP_DIR` in a fresh temp directory on port `14791`, never touching `~/.teacode` or `~/.chat`) and verified in the Rust desktop app via `TEACODE_AUTOMATION`:

1. **Fresh state (`dependencies.status`)**:
   - `git.installed: true` (`shell: "bash"` — detected on host Windows machine)
   - `webSearch.available: false` — *"No search backend set up yet — tc web_search is hidden from agents until configured."*
   - `headlessBrowser.installed: false`
   - `sandboxToolchain.enabled: false` (`pandoc: off`, `imagemagick: off`, `ripgrep: off` — zero background downloads started)
   - `sandboxPython.enabled: false` (`state: off` — zero background downloads started)
   - `magicImages.enabled: false`
2. **Desktop Devices sheet visual check**:
   - Captured via `TEACODE_AUTOMATION` (`fresh-profile-devices.png` artifact).
   - Verified **OPTIONAL TOOLS** renders directly below **AGENTS** with **Headless browser** (`Install`), **Sandbox toolchain** (toggle off, details collapsed), and **Sandbox Python & yt-dlp** (toggle off, details collapsed).
   - Caught and fixed a real bug during visual verification: `crates/teacode-ui/src/app.rs` was not routing `dependencies.*` / `magicImages.*` RPC responses to `handle_devices_response`; adding those tag prefixes made the **Optional tools** section populate immediately.
3. **After opt-in (`settings.set` enabling `webSearch.searxngUrl` + `sandboxTools: { toolchain: true, python: true }`)**:
   - `webSearch.available` flipped to `true` (active SearXNG backend reported).
   - `sandboxToolchain.enabled` flipped to `true` (`preparing`, `ffmpeg: ready`), triggering setup only on explicit opt-in.
   - `sandboxPython.enabled` flipped to `true` (`preparing`), triggering setup only on explicit opt-in.
4. **Unit tests & builds**:
   - Daemon tests (`dependencies.test.ts`, `magic-images.test.ts`, `web-tools.test.ts`, `session-surface.test.ts`): **43/43 pass** (including 6 new tests for prompt gating, `dependencies.status`, and opt-in `sandboxTools`).
   - PWA `tsc --noEmit` + `vite build`: **pass**.
   - Desktop `cargo build -p teacode-ui`: **pass**.

## 4. Web-search eval (`r6-dep-surfacing` vs. R4 and r5)

Deployed `f2670d7` (full stack: `fizzyhex/search-domains` + `fizzyhex/dependency-surfacing`) to `coi-sim` and ran the fixed 8-scenario suite (`bun evals/web-search/run.ts --label r6-dep-surfacing`, `strata/qwen4-35b-a3b-gsq-rco-iq3xxs-uncensored @ medium`). All 16 turns hand-graded 0–2 against live primary sources in `results/r6-dep-surfacing/grades.json`.

### Round comparison

| Round | Commit | Score (Q / S0 / S1) | Total wall (turn sum) | Q0 med/max | Q1 med/max | S0 med/max | S1 med/max | Tool calls | Input tokens | Timeouts | Dead links |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **R4 (`r4-budget-grounding`)** | `673e4c4` | **30/32** (20/20, 4/6, 6/6) | 8m47s | 8s / 25s | 6s / 41s | 81s / 194s | 12s / 15s | 144 | 1.80M | 0 | 2/45 |
| **r5 (`r5-followup`)** | `73c05e7` | **28/32** (18/20, 4/6, 6/6) | 12m00s | 11s / 31s | 7s / 51s | 192s / 214s | 4s / 16s | 177 | 2.70M | 0 | 0/25 |
| **r6 (`r6-dep-surfacing`)** | `f2670d7` | **25/32** (16/20, 4/6, 5/6) | **7m40s** (8m01s e2e) | **8s / 19s** | **4s / 16s** | 125s / 210s | **4s / 5s** | **127** | **1.31M** | **0** | 2/29 |

### Per-turn breakdown (`r6-dep-surfacing`)

| Scenario | T0 | T1 | T0 wall | T1 wall | Notes |
|---|---|---|---|---|---|
| `q-otto` | 2/2 | 1/2 | 11s | 2s | T0 thorough and accurate. T1 got Sunday 9am–8pm right but made two slips ("hour earlier" than 10pm; "Friday tonight, tomorrow's Sunday"). |
| `q-f1` | 1/2 | 1/2 | 8s | 3s | T0 got Kimi Antonelli / 442 pts right but said "24 races" and "seven wins" (23 races, 10 wins). T1 corrected to 10/23 wins accurately but slipped "Russell's 101-point lead" in the closing line. |
| `q-bun` | 2/2 | 2/2 | 5s | 4s | Verified live: Bun v1.4.5 (Nov 19, 2026) and accurate security release notes. |
| `q-tamar` | 1/2 | 2/2 | 7s | 9s | T0 got all prices right (£3.00 / £1.50 tag) but invented "TamarTag charges both directions" (it is eastbound-only) and misnamed committee "Torridge Crossing". T1 accurate. |
| `q-princess` | 2/2 | 2/2 | 19s | 16s | Accurate Jan 2027 Torquay listings (Snow White Sat 2 Jan from £16; The Drifters Thu 28 Jan) and honest about ATG seat-map blocking automated per-seat pricing. |
| `s-bio-apprentice` | 1/2 | 1/2 | 210s | 4s | Honest about thin live biology market; verified Imperial Lab Tech + 3 healthcare postings + 5 recurring programmes, but misattributed `nulondon.ac.uk` (Northeastern University London) as "London Metropolitan / NUBUCS", and 1 Greenwich link failed check (Cloudflare 403/404). |
| `s-laptop` | 1/2 | 2/2 | 30s | 3s | Grounded UK models (Lenovo LOQ Essential 15, MacBook Neo £599/£499 edu, IdeaPad Slim 3x Gen 10 £449–579), but no retailer links and LOQ Essential 15 UK retail is currently well over £700–750. T1 visual table clean. |
| `s-brighton-studios` | 2/2 | 2/2 | 125s | 5s | Best Brighton run yet: 7 verified studios with live roles checked directly on careers pages and `gamesjobs.co.uk` (8/8 non-CloudFront URLs HTTP 200; explicitly warned `careers.2k.com` blocks automated requests), transparent on #8–10, and clean 6-row programmer table on T1. |

### Takeaway on `search-domains` + `dependency-surfacing`

- **Speed & token efficiency improved**: 7m40s total turn time (fastest round so far, vs 8m47s R4 and 12m00s r5), 127 tool calls (down from 144/177), 1.31M input tokens (down from 1.80M/2.70M), and 0 timeouts. Neither search-approved domains nor runtime capability gating added latency or broke tool selection.
- **Score variance was model-side, not harness-side**: All three Quick point drops (`q-otto#1`, `q-f1#0/#1`, `q-tamar#0`) were unforced Qwen arithmetic/writing slips after fetching the right pages. Structured Turn 0 matched R4 and r5 (`4/6`) and `s-brighton-studios` scored `4/4` with 125s T0 and 5s T1.
- **Dead links (2/29)**: One was `https://careers.2k.com/` (CloudFront 403 to non-browser requests — explicitly noted by the agent), and one was `https://www.gre.ac.uk/undergraduate-courses/engsci/scientist-degree-apprenticeship` (Cloudflare 403).

## 5. Open questions for the owner

1. **One-click local SearXNG setup**: Right now Web search surfaces *"No search backend set up yet — tc web_search is hidden from agents until configured"* and lets the user paste a SearXNG URL, pick a mesh peer, or use `donsetch`. Do you want a future opt-in "Install local SearXNG" button (e.g. via `uv` or Docker) under Web search, or keep SearXNG self-hosted / peer-shared as a manual URL?
2. **Remote mesh configuration of `sandboxTools` and `dependencies.install`**: `dependencies.status` and `dependencies.install` are currently local-device owner RPCs (matching how `sandbox` and local binaries live on the device). Should linked devices over the mesh also be able to view/trigger `Optional tools` installs on a remote peer, or keep local binary installs local-only?
3. **Unseen-URL note on `curl`-fetched URLs**: On `q-bun#0`, the agent curled `https://api.github.com/repos/oven-sh/bun/releases/latest` via bash, included it in a `curl` example snippet, and the unseen-URL checker fired (making the agent emit a redundant 1-line "I already verified that URL" note). Worth teaching the unseen-URL tracker to ignore URLs inside fenced code blocks or URLs already fetched in bash output?
