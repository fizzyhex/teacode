// Remotion (videos written in React) for sandboxed sessions: a pinned set of
// its npm packages and the Chrome it renders with, installed by the daemon
// (outside the sandbox) beside the other tools (toolchain.ts):
//
//   <root>/tools/remotion/<version>-<kit>/node_modules/…            npm ci from remotion-kit/package-lock.json
//   <root>/tools/remotion/<version>-<kit>/node_modules/.remotion/…  its Chrome Headless Shell
//   <root>/tools/remotion/<version>-<kit>/bin/remotion[.cmd]        on PATH (remotion-kit/remotion.cjs)
//
// Installing the packages from inside the sandbox isn't enough. Remotion talks
// to its Chrome over a local port and serves the page to it on another, and on
// Windows a sandboxed command may connect to this computer only on srt's proxy
// port range (its firewall rule is per install, not per session; opening every
// local port would open every service on the machine to every session). So the
// kit's copy picks its ports inside that range. The edits are exact and the
// version is pinned: one that doesn't fit fails the install.
//
// Remotion is free for individuals and organisations of up to three people;
// larger companies need its company licence (remotion.dev/license).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import kitLock from "./remotion-kit/package-lock.json";
import kitPackage from "./remotion-kit/package.json";
import kitCommand from "./remotion-kit/remotion.cjs" with { type: "text" };
import { stageDir } from "./staging.ts";
import { download, execFileAsync, failure, isInside, tarExe } from "./toolchain.ts";

export const REMOTION_VERSION = kitPackage.version;
/** Bumped when the edits below change: a new folder is installed. */
const KIT_REVISION = 1;

/** The Chrome this Remotion version is built and tested with (get-chrome-download-url.js, BrowserFetcher.js). */
export const REMOTION_CHROME = {
  url: "https://remotion.media/chromium-headless-shell-win-x64-158.0.8127.2.zip?clear",
  sha256: "58afb19b136b32c36a9b879cedde3d8a05d0f5cfb2e60b6f17b7c0301e10299a",
  /** The folder (and VERSION marker) Remotion looks for. */
  folder: "158.0.8127.2-remotion-v3",
  binary: "chrome-headless-shell-win64/chrome-headless-shell.exe",
};

/**
 * Ports inside srt's default proxy range (60080-60089). The proxies of the
 * running sessions fill it from the bottom, two each; a render takes one port
 * of each kind here.
 */
export const REMOTION_PAGE_PORTS = [60084, 60086] as const;
export const REMOTION_CHROME_PORTS = [60087, 60089] as const;

const PORT_FILE = `// Added by teacode: a free local port the sandbox lets commands connect to.
const net = require("net");
const free = (port) =>
  new Promise((done) => {
    const s = net.createServer();
    s.once("error", () => done(false));
    s.listen({ port, host: "127.0.0.1", exclusive: true }, () => s.close(() => done(true)));
  });
exports.pick = async () => {
  const ports = [];
  for (let p = ${REMOTION_CHROME_PORTS[0]}; p <= ${REMOTION_CHROME_PORTS[1]}; p++) ports.push(p);
  // Two renders starting together shouldn't try the same one.
  ports.sort(() => Math.random() - 0.5);
  for (const p of ports) if (await free(p)) return p;
  throw new Error("Every local port the sandbox allows is in use (other renders or sandboxed sessions). Try again in a minute.");
};
`;

type Edit = { file: string; find: RegExp; replace: string };

/** What the kit's @remotion/renderer has changed: its ports, and where it looks for Chrome (CommonJS and ES builds). */
export const REMOTION_EDITS: readonly Edit[] = [
  { file: "dist/open-browser.js", find: /'--remote-debugging-port=0'/g, replace: "`--remote-debugging-port=${await require('./teacode-port').pick()}`" },
  { file: "dist/esm/index.mjs", find: /"--remote-debugging-port=0"/g, replace: "`--remote-debugging-port=${await (await import('../teacode-port.js')).default.pick()}`" },
  ...["dist/serve-static.js", "dist/esm/index.mjs"].map((file) => ({
    file,
    find: /from: 3000,(\s+)to: 3100\b/g,
    replace: `from: ${REMOTION_PAGE_PORTS[0]},$1to: ${REMOTION_PAGE_PORTS[1]}`,
  })),
  {
    file: "dist/browser/get-download-destination.js",
    find: /const getDownloadsCacheDir = \(\) => \{/g,
    replace: "$& return node_path_1.default.resolve(__dirname, '../../../../.remotion');",
  },
  {
    file: "dist/esm/index.mjs",
    find: /var getDownloadsCacheDir = \(\) => \{/g,
    replace: "$& return decodeURIComponent(new URL('../../../../.remotion', import.meta.url).pathname).replace(/^\\/(?=[A-Za-z]:)/, '');",
  },
];

/** Applies the edits to an unpacked @remotion/renderer; throws when one doesn't match exactly once. */
export function editRenderer(rendererDir: string, edits: readonly Edit[] = REMOTION_EDITS): void {
  for (const e of edits) {
    const path = join(rendererDir, ...e.file.split("/"));
    const text = readFileSync(path, "utf8");
    const hits = text.match(e.find)?.length ?? 0;
    if (hits !== 1) throw new Error(`Remotion ${REMOTION_VERSION} isn't as expected (${e.file}: ${hits} matches)`);
    writeFileSync(path, text.replace(e.find, e.replace));
  }
  writeFileSync(join(rendererDir, "dist", "teacode-port.js"), PORT_FILE);
}

/** Runs npm in `cwd`; rejects with the end of its output. */
export type RunNpm = (npm: string, args: string[], cwd: string) => Promise<void>;

const runNpm: RunNpm = async (npm, args, cwd) => {
  const proc = Bun.spawn([npm, ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true, timeout: 10 * 60_000 });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`npm ${args[0]} failed: ${err.trim().split(/\r?\n/).filter((l) => !/ warn /.test(l)).slice(-3).join(" ").slice(0, 400)}`);
};

export interface RemotionKitOptions {
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  profile?: string;
  which?: (name: string) => string | null;
  runNpm?: RunNpm;
  chrome?: typeof REMOTION_CHROME;
}

export function remotionFolder(root: string): string {
  const kit = createHash("sha256").update(JSON.stringify([KIT_REVISION, kitLock, kitCommand])).digest("hex").slice(0, 8);
  return join(root, "tools", "remotion", `${REMOTION_VERSION}-${kit}`);
}

/** Why Remotion can't be set up on this device, or null. */
export function remotionUnavailable(opts: RemotionKitOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32" || (opts.arch ?? process.arch) !== "x64") return "Windows x64 only so far";
  const which = opts.which ?? ((n: string) => Bun.which(n));
  const node = which("node");
  if (!node || !which("npm")) return "needs Node.js";
  // Sandboxed commands can't run a Node inside the user's profile (nvm, fnm, Scoop).
  if (isInside(dirname(node), opts.profile ?? homedir(), platform)) return "needs Node.js installed for all users";
  return null;
}

/** The folder on PATH when the kit is installed, else null. */
export function remotionReady(root: string): string | null {
  const folder = remotionFolder(root);
  return existsSync(join(folder, ".complete")) ? join(folder, "bin") : null;
}

/** Installs the kit (skipped when it is there); returns the folder to put on PATH. */
export async function installRemotion(root: string, opts: RemotionKitOptions = {}): Promise<string> {
  const no = remotionUnavailable(opts);
  if (no) throw new Error(no);
  const npm = (opts.which ?? ((n: string) => Bun.which(n)))("npm")!;
  const chrome = opts.chrome ?? REMOTION_CHROME;
  const folder = remotionFolder(root);
  await stageDir(dirname(folder), basename(folder), async (dir) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify(kitPackage, null, 2));
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify(kitLock, null, 2));
    // No install scripts: what the packages need is in them, and nothing of theirs runs outside the sandbox.
    const [bytes] = await Promise.all([
      download(chrome.url, chrome.sha256, opts.fetch ?? fetch),
      (opts.runNpm ?? runNpm)(npm, ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], dir),
    ]);
    editRenderer(join(dir, "node_modules", "@remotion", "renderer"));

    const home = join(dir, "node_modules", ".remotion", "chrome-headless-shell", chrome.folder);
    mkdirSync(join(home, "win64"), { recursive: true });
    const archive = join(home, "chrome.zip");
    writeFileSync(archive, bytes);
    try {
      await execFileAsync(tarExe(opts.platform), ["-xf", archive, "-C", join(home, "win64")], { timeout: 5 * 60_000, windowsHide: true });
    } catch (err) {
      throw new Error(`couldn't unpack Remotion's Chrome: ${failure(err)}`);
    }
    rmSync(archive, { force: true });
    if (!existsSync(join(home, "win64", ...chrome.binary.split("/")))) throw new Error(`Remotion's Chrome download has no ${chrome.binary}`);
    writeFileSync(join(home, "VERSION"), chrome.folder);

    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "remotion.cjs"), kitCommand);
    // By full path: these are copied into a project's node_modules/.bin too.
    const command = join(folder, "bin", "remotion.cjs");
    writeFileSync(join(bin, "remotion"), `#!/bin/sh\nexec node "${command.replace(/\\/g, "/")}" "$@"\n`);
    writeFileSync(join(bin, "remotion.cmd"), `@echo off\r\nnode "${command}" %*\r\n`);
  });
  return join(folder, "bin");
}
