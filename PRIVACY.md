# Privacy

**teacode collects no data.** It has no telemetry, analytics, crash reporting or
accounts, and it sends nothing to its authors. Your sessions, settings and keys
stay on your devices (`~/.teacode`, `~/.chat` and the folders you work in).

teacode talks to the model providers, agent CLIs, MCP servers and other services
you set up, and to your own linked devices. Everything else it connects to by
itself is listed below, so you can see exactly what leaves your machine.

## What teacode contacts without being asked

| What | Where | What is sent | How often |
|---|---|---|---|
| **Update check** (installed releases on Windows only; not builds from source) | `api.github.com/repos/fizzyhex/teacode/releases/latest` | A plain GET with the `User-Agent: teacode-update-check` header. No identifier, token or installed version. | Once when the daemon starts, then at most every 12 hours. |
| **uBlock Origin Lite** for the built-in browser (desktop app, Windows) | `api.github.com/repos/uBlockOrigin/uBOL-home/releases/latest`, then the release zip from `github.com` | A plain GET through Windows' `curl.exe` (its default User-Agent). No identifier or token. | At most once a day, from when the desktop app starts. |
| **Agent CLI version check** (for agent CLIs you installed through npm) | `registry.npmjs.org/<package>/latest` | The package name, with `User-Agent: teacode`. | When teacode lists models, at most every 6 hours per CLI. |
| **Favicons of sites your agents open** (the icons beside web search, web fetch and browser cards, and Discord's coloured stand-ins) | The site itself: its `/favicon.ico`, else its home page and the icon that page names. Never a third-party favicon service. | A plain GET with a browser User-Agent. No identifier, token or page address. Only for sites a web search returned or an agent already opened; never an address on your own network. | Once per site, kept in `~/.teacode/favicons/` for 30 days (a site without an icon is tried again after a day). |

To find out what is installed and signed in, teacode also runs the agent CLIs you
have installed (Claude Code, Codex and so on). Those programs may contact their own
vendors while they do; that is the vendor's software, under its own privacy terms.

None of these requests carries anything about you or your work. GitHub, npm and the
sites whose icons are fetched see your IP address, as with any download.

## Only when you use it

- **Models and agents**: your prompts, files and tool output go to the provider you
  picked, under that provider's terms.
- **Installing or updating an agent CLI** downloads it from its vendor (and npm).
- **Updating teacode** (when you choose **Update**) downloads the setup and
  `SHA256SUMS.txt` from GitHub Releases. The one-line installer (`install.ps1`) does
  the same.
- **The built-in browser** loads the pages you or an agent open. Text typed in the
  address bar that isn't an address is searched on DuckDuckGo. Consent pop-ups are
  answered "reject" by DuckDuckGo's autoconsent, which runs inside the page and
  sends nothing anywhere. Microsoft's WebView2 runtime draws the pages; teacode
  turns its SmartScreen URL checks off, but the runtime is Microsoft's.
- **Web fetch** (an agent tool) requests the URL the agent chose.
- **Web search** (when you configure a search backend in Devices -> Web search): queries go to the SearXNG instance you configure (local or on a linked device), which in turn queries the upstream search engines configured on that SearXNG instance, or to `donsetch` if you pick it. No search requests are sent while Web search is off or unconfigured.
- **Magic images** (when you turn it on in Devices -> Magic images): sends your agent's short image search words to Openverse (`api.openverse.org`) and downloads the chosen openly licensed photo (or Openverse's thumbnail proxy) into your session folder. If you use **Get a key**, the app name and email address you type are sent to Openverse's registration endpoint for that purpose only.
- **Headless browser** (when you opt to install `agent-browser` in Devices -> Optional tools): installs `agent-browser` from npm into `~/.teacode/tools/agent-browser` and downloads headless Chrome for Discord and headless sessions.
- **Sandbox toolchain** (when you opt in under Devices -> Optional tools -> Sandbox toolchain): downloads pinned releases of `pandoc`, `ImageMagick`, and `ripgrep` from GitHub Releases (verified against SHA-256 checksums) for use inside sandboxed sessions. On Windows with Node.js it also installs [Remotion](https://www.remotion.dev) (videos written in React): its packages from npm, pinned by a lock file, and the Chrome it renders with from Remotion's own server (`remotion.media`, verified against a SHA-256 checksum). Remotion is free for individuals and organisations of up to three people; larger companies need [its licence](https://www.remotion.dev/license).
- **Sandbox Python & yt-dlp** (when you opt in under Devices -> Optional tools -> Sandbox Python & yt-dlp): uses `uv` to download a managed Python runtime and packages (including `yt-dlp`) from PyPI / Astral's Python builds for use inside sandboxed sessions.
- **Phone notifications**, once you turn them on in the phone app, are sent
  end-to-end encrypted through your phone browser's push service (Google, Mozilla,
  Apple or Microsoft).
- **Linked devices** (Tailscale): teacode uses the `tailscale` program already on
  your machine and never calls Tailscale's servers itself. When you open the
  Devices view, it looks for teacode on the machines in your tailnet by asking each
  for `/health` and checking whether SSH is open.

## Questions

Open an issue at https://github.com/fizzyhex/teacode/issues.
