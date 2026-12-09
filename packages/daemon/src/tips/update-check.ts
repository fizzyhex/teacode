import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compareVersions } from "../providers/platform.ts";
import { isCompiled } from "../runtime.ts";
import type { TipCandidate, TipDetector } from "./tip-service.ts";

/**
 * update: a newer teacode release is on GitHub. Only for a daemon the
 * installer put in place (a compiled binary with `install.json`, channel
 * "release", beside it): source runs and `stack deploy` builds never ask.
 *
 * Accepting runs `teacode-daemon update <version>`: it downloads that
 * release's setup, checks it against the release's SHA256SUMS.txt, saves it
 * as `teacode-update-<version>.exe` (the name makes the setup update without
 * asking, then reopen teacode) and opens it through Explorer, so it runs in
 * the desktop session and outside the process that started it (the setup
 * closes teacode, this daemon included). "Not now" puts it off for 3 days.
 */

export const RELEASES_REPO = "fizzyhex/teacode";
/** How often GitHub is asked (detectors run every 10 minutes). */
export const CHECK_EVERY_MS = 12 * 60 * 60_000;
/** Downloading the setup may take a while on a slow link. */
export const UPDATE_RUN_TIMEOUT_MS = 15 * 60_000;

export interface ReleaseInfo {
  version: string;
  setupName: string;
  setupUrl: string;
  sumsUrl: string | null;
  pageUrl: string;
}

interface GithubRelease {
  tag_name?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: Array<{ name?: string; browser_download_url?: string }>;
}

/** The release in GitHub's answer, when it has a Windows setup. */
export function parseRelease(raw: GithubRelease): ReleaseInfo | null {
  if (!raw.tag_name || raw.draft || raw.prerelease) return null;
  const version = raw.tag_name.replace(/^v/, "");
  const assets = raw.assets ?? [];
  const setup = assets.find((a) => a.name === `teacode-setup-${version}-x64.exe` && a.browser_download_url);
  if (!setup) return null;
  const sums = assets.find((a) => a.name === "SHA256SUMS.txt" && a.browser_download_url);
  return {
    version,
    setupName: setup.name!,
    setupUrl: setup.browser_download_url!,
    sumsUrl: sums?.browser_download_url ?? null,
    pageUrl: raw.html_url ?? `https://github.com/${RELEASES_REPO}/releases/tag/${raw.tag_name}`,
  };
}

const GITHUB_HEADERS = { "user-agent": "teacode-update-check", accept: "application/vnd.github+json" };

export async function fetchRelease(tag: "latest" | string, fetchImpl: typeof fetch = fetch): Promise<ReleaseInfo | null> {
  const path = tag === "latest" ? "latest" : `tags/v${tag.replace(/^v/, "")}`;
  const res = await fetchImpl(`https://api.github.com/repos/${RELEASES_REPO}/releases/${path}`, {
    headers: GITHUB_HEADERS,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  return parseRelease((await res.json()) as GithubRelease);
}

/** The installed release next to this daemon (install.json), or null when this isn't one. */
export function installedRelease(execPath = process.execPath, compiled = isCompiled()): { version: string } | null {
  if (!compiled) return null;
  try {
    const marker = JSON.parse(readFileSync(join(dirname(execPath), "install.json"), "utf8")) as { channel?: string; version?: string };
    return marker.channel === "release" && marker.version ? { version: marker.version } : null;
  } catch {
    return null;
  }
}

export function updateTip(info: ReleaseInfo, execPath = process.execPath): TipCandidate {
  return {
    key: `update:${info.version}`,
    title: `teacode ${info.version} is out`,
    why: "Updating takes a moment. Your sessions and settings stay as they are.",
    action: { label: "Update", command: `teacode-daemon update ${info.version}` },
    run: { argv: [execPath, "update", info.version], timeoutMs: UPDATE_RUN_TIMEOUT_MS },
  };
}

export function updateDetector(deps: {
  installed?: () => { version: string } | null;
  latest?: () => Promise<ReleaseInfo | null>;
  now?: () => number;
  platform?: string;
} = {}): TipDetector {
  const installed = deps.installed ?? (() => installedRelease());
  const latest = deps.latest ?? (() => fetchRelease("latest"));
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  let cache: { at: number; info: ReleaseInfo | null } | null = null;
  return {
    id: "update",
    async detect() {
      if (platform !== "win32") return [];
      const mine = installed();
      if (!mine) return [];
      if (!cache || now() - cache.at >= CHECK_EVERY_MS) {
        // A failed check keeps the last answer (the detector throwing keeps its tips).
        cache = { at: now(), info: await latest() };
      }
      const info = cache.info;
      if (!info || compareVersions(info.version, mine.version) <= 0) return [];
      return [updateTip(info)];
    },
  };
}

/** The hash SHA256SUMS.txt gives for `name`. */
export function expectedSha256(sums: string, name: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (m && m[2] === name) return m[1]!.toLowerCase();
  }
  return null;
}

/**
 * `teacode-daemon update <version>`: download, verify and open the setup.
 * Returns the exit code.
 */
export async function runUpdate(
  version: string | undefined,
  deps: { fetchImpl?: typeof fetch; open?: (file: string) => void; dir?: string; log?: (line: string) => void } = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const fetchImpl = deps.fetchImpl ?? fetch;
  if (!version) {
    log("usage: teacode-daemon update <version>");
    return 2;
  }
  const info = await fetchRelease(version, fetchImpl).catch(() => null);
  if (!info) {
    log(`Couldn't find teacode ${version} on GitHub.`);
    return 1;
  }
  const res = await fetchImpl(info.setupUrl, { headers: { "user-agent": GITHUB_HEADERS["user-agent"] } });
  if (!res.ok) {
    log(`Couldn't download ${info.setupName} (HTTP ${res.status}).`);
    return 1;
  }
  const body = new Uint8Array(await res.arrayBuffer());
  if (info.sumsUrl) {
    const sums = await fetchImpl(info.sumsUrl, { headers: { "user-agent": GITHUB_HEADERS["user-agent"] } }).then((r) => (r.ok ? r.text() : ""));
    const want = expectedSha256(sums, info.setupName);
    const got = createHash("sha256").update(body).digest("hex");
    if (!want || want !== got) {
      log(`The download doesn't match the release's checksum. Nothing was changed.`);
      return 1;
    }
  }
  const file = join(deps.dir ?? tmpdir(), `teacode-update-${info.version}.exe`);
  if (existsSync(file)) rmSync(file, { force: true });
  writeFileSync(file, body);
  (deps.open ?? openThroughShell)(file);
  log(`Opening the teacode ${info.version} update.`);
  return 0;
}

/** Explorer starts it in the signed-in desktop session, outside this process tree. */
function openThroughShell(file: string): void {
  Bun.spawn(["explorer.exe", file], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
}
