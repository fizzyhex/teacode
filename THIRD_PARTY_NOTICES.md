# Third-party notices

Other notices: provider logos, `crates/teacode-ui/assets/providers/NOTICE.md`.

## DuckDuckGo autoconsent (bundled)

- Version: **18.20.0** (`@duckduckgo/autoconsent` on npm)
- Licence: Mozilla Public License 2.0. The full text is in
  `crates/teacode-ui/assets/autoconsent/LICENSE`.
- Source: https://github.com/duckduckgo/autoconsent (the npm package also
  contains the full source).

The desktop app injects `crates/teacode-ui/assets/autoconsent/autoconsent.js`
into every browser tab, so consent popups are answered with "reject". That file
is the unmodified library and its rules, bundled with teacode's own entry point
(`assets/autoconsent/entry.ts`, which is not MPL code). To update it, run
`bun run scripts/update-autoconsent.ts [version]` and change the version above.

## uBlock Origin Lite (downloaded at runtime, not distributed)

teacode doesn't include uBlock Origin Lite (GPL-3.0). On Windows the desktop app
downloads the official Chromium release zip from
https://github.com/uBlockOrigin/uBOL-home/releases into
`~/.teacode/browser/ubol/<version>/` (or `$TEACODE_HOME/browser/ubol/`). It
checks the download against the SHA-256 that GitHub publishes for the release
(or a pinned hash if GitHub's API can't be reached), unpacks it unchanged, and
loads it into the browser tabs' WebView2 profile. It checks for a newer release
at most once a day. Its licence (`LICENSE.txt`) and source come with each
release: https://github.com/uBlockOrigin/uBOL-home.
