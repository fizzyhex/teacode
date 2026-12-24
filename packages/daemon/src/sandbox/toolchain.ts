// The command-line tools sandboxed sessions get beside the shared Python:
// pandoc, ImageMagick and ripgrep, pinned releases the daemon downloads from
// GitHub (outside the sandbox, so its network allowlist doesn't apply) and
// checks against their published sha256, and the system's ffmpeg.
//
//   <root>/tools/pandoc/3.11/pandoc[.exe]
//   <root>/tools/ripgrep/14.1.1/rg[.exe]
//   <root>/tools/imagemagick/7.1.2-36/…            the portable build whole (magick and its config)
//   <root>/tools/remotion/<version>-<kit>/…        Remotion and its Chrome (remotion.ts)
//   <root>/tools/ffmpeg/<stamp hash>/ffmpeg[.exe]  Windows: a copy of an ffmpeg inside the user's profile
//
// Like the shared Python they are set up lazily, in the background, the
// first time a sandboxed session starts, and join PATH once ready: a command
// never waits on them. A failed one is simply absent (the reason is logged)
// and is tried again by a later session after a while.
//
// Each folder is filled under a temporary name inside its final parent and
// renamed into place once complete (stageDir), so its files are created
// fresh there and inherit the sandbox root's ACL (Windows: readable by
// srt-sandbox).
//
// Releases and checksums are teapilot's (packages/teapilot/src/workspace/toolchain.ts).

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { chmod, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { installRemotion, REMOTION_VERSION, remotionReady, remotionUnavailable, type RemotionKitOptions } from "./remotion.ts";
import { renameSettled, stageDir } from "./staging.ts";

export interface ToolAsset {
  file: string;
  sha256: string;
  /** The binary's path inside the archive. */
  binary: string;
}

export interface ToolRelease {
  /** Folder name under `<root>/tools`. */
  name: string;
  /** What the agent note calls it. */
  label: string;
  /** The command's name (without .exe). */
  command: string;
  version: string;
  /** Download URL of a release asset. */
  url: (file: string) => string;
  /** By `${platform}-${arch}`. */
  assets: Record<string, ToolAsset>;
  /** Keep the archive's whole folder (ImageMagick's config sits beside magick), not just the binary. */
  keepFolder?: boolean;
}

export const PANDOC: ToolRelease = {
  name: "pandoc",
  label: "pandoc",
  command: "pandoc",
  version: "3.11",
  url: (file) => `https://github.com/jgm/pandoc/releases/download/3.11/${file}`,
  assets: {
    "win32-x64": { file: "pandoc-3.11-windows-x86_64.zip", sha256: "2ab72baf2399450e148ddf7a2a8689806c42e1bba71862b57e220fd9b8456d3d", binary: "pandoc-3.11/pandoc.exe" },
    "linux-x64": { file: "pandoc-3.11-linux-amd64.tar.gz", sha256: "37edb3bbcf722f921a009941bf5874e2e0c09263226c9b4a2d980788cb062ab6", binary: "pandoc-3.11/bin/pandoc" },
    "linux-arm64": { file: "pandoc-3.11-linux-arm64.tar.gz", sha256: "56ed5566ec41d22ec9ee0704e6ac0b98ba102e92384efd5306173a22d314c79a", binary: "pandoc-3.11/bin/pandoc" },
    "darwin-x64": { file: "pandoc-3.11-x86_64-macOS.zip", sha256: "3b1c1b57f160112c821d02f23d946ede8b7f57a6ccf4632a25a512d334a9291f", binary: "pandoc-3.11-x86_64/bin/pandoc" },
    "darwin-arm64": { file: "pandoc-3.11-arm64-macOS.zip", sha256: "15806bedf9517bfead72e88fe6a6696635c3691efbb6e152173440e9c5bb50b4", binary: "pandoc-3.11-arm64/bin/pandoc" },
  },
};

export const RIPGREP: ToolRelease = {
  name: "ripgrep",
  label: "ripgrep (`rg`)",
  command: "rg",
  version: "14.1.1",
  url: (file) => `https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/${file}`,
  assets: {
    "win32-x64": { file: "ripgrep-14.1.1-x86_64-pc-windows-msvc.zip", sha256: "d0f534024c42afd6cb4d38907c25cd2b249b79bbe6cc1dbee8e3e37c2b6e25a1", binary: "ripgrep-14.1.1-x86_64-pc-windows-msvc/rg.exe" },
    "linux-x64": { file: "ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz", sha256: "4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e", binary: "ripgrep-14.1.1-x86_64-unknown-linux-musl/rg" },
    "linux-arm64": { file: "ripgrep-14.1.1-aarch64-unknown-linux-gnu.tar.gz", sha256: "c827481c4ff4ea10c9dc7a4022c8de5db34a5737cb74484d62eb94a95841ab2f", binary: "ripgrep-14.1.1-aarch64-unknown-linux-gnu/rg" },
    "darwin-x64": { file: "ripgrep-14.1.1-x86_64-apple-darwin.tar.gz", sha256: "fc87e78f7cb3fea12d69072e7ef3b21509754717b746368fd40d88963630e2b3", binary: "ripgrep-14.1.1-x86_64-apple-darwin/rg" },
    "darwin-arm64": { file: "ripgrep-14.1.1-aarch64-apple-darwin.tar.gz", sha256: "24ad76777745fbff131c8fbc466742b011f925bfa4fffa2ded6def23b5b937be", binary: "ripgrep-14.1.1-aarch64-apple-darwin/rg" },
  },
};

/** ImageMagick's portable builds; the Windows one is flat (magick.exe at the top). */
export const IMAGEMAGICK: ToolRelease = {
  name: "imagemagick",
  label: "ImageMagick (`magick`)",
  command: "magick",
  version: "7.1.2-36",
  url: (file) => `https://github.com/ImageMagick/ImageMagick/releases/download/7.1.2-36/${file}`,
  keepFolder: true,
  assets: {
    "win32-x64": { file: "ImageMagick-7.1.2-36-portable-Q16-HDRI-x64.7z", sha256: "e7c705840e2d989eb9fdbd5c2ac87c5b7a9f95b97daee1a1e6e66aa152548ae5", binary: "magick.exe" },
    "linux-x64": { file: "ImageMagick-7.1.2-36-portable-Q16-HDRI-linux-x64.tar.xz", sha256: "72c8dd0268f824f621e1628737b79d8e80bc63a5d46a69950dabb13c5de80c91", binary: "ImageMagick-7.1.2-36-portable-Q16-HDRI-linux-x64/bin/magick" },
    "linux-arm64": { file: "ImageMagick-7.1.2-36-portable-Q16-HDRI-linux-arm64.tar.xz", sha256: "456146795540708e3fe67af4847f3aeb23c614593572f8d65a50b9bb663ee2db", binary: "ImageMagick-7.1.2-36-portable-Q16-HDRI-linux-arm64/bin/magick" },
    "darwin-arm64": { file: "ImageMagick-7.1.2-36-portable-Q16-HDRI-macos-arm64.tar.xz", sha256: "224157488f2863a834c979607fe6666d749075279c12a2d01c41917d4acd561e", binary: "ImageMagick-7.1.2-36-portable-Q16-HDRI-macos-arm64/bin/magick" },
  },
};

export const SANDBOX_TOOL_RELEASES: readonly ToolRelease[] = [PANDOC, IMAGEMAGICK, RIPGREP];

export type ToolState =
  | { state: "ready"; binDir: string }
  | { state: "preparing" }
  | { state: "failed"; reason: string; at: number }
  /** Nothing to install here (no build for this system, no ffmpeg found). */
  | { state: "absent"; reason: string };

/** A failed install is tried again by a session starting this long after. */
const RETRY_AFTER_MS = 30 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const EXTRACT_TIMEOUT_MS = 5 * 60_000;

export const execFileAsync = promisify(execFile);

/** bsdtar: Windows' own (System32, libarchive: zip, tar.*, 7z), the system's elsewhere. */
export function tarExe(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "tar.exe") : "tar";
}

export function failure(error: unknown): string {
  const e = error as { stderr?: string; message?: string };
  return (e.stderr?.trim().split(/\r?\n/).slice(-3).join(" ") || e.message || String(error)).slice(0, 400);
}

const exe = (name: string, platform: NodeJS.Platform) => (platform === "win32" ? `${name}.exe` : name);

/** The folder a release goes in. */
export function toolFolder(root: string, release: ToolRelease): string {
  return join(root, "tools", release.name, release.version);
}

/** The folder on PATH for an installed release. */
export function toolBinDir(root: string, release: ToolRelease, asset: ToolAsset): string {
  const folder = toolFolder(root, release);
  return release.keepFolder && asset.binary.includes("/") ? join(folder, ...dirname(asset.binary).split("/")) : folder;
}

function toolBinary(root: string, release: ToolRelease, asset: ToolAsset, platform: NodeJS.Platform): string {
  return release.keepFolder ? join(toolBinDir(root, release, asset), basename(asset.binary)) : join(toolFolder(root, release), exe(release.command, platform));
}

/** Downloads `url` and checks it against the pinned sha256; refuses anything else. */
export async function download(url: string, sha256: string, get: typeof fetch): Promise<Uint8Array> {
  const res = await get(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== sha256) throw new Error(`the download did not match its pinned checksum (got ${got})`);
  return bytes;
}

/**
 * Downloads, checks and unpacks a pinned release into `<root>/tools/<name>/<version>`
 * (skipped when it is already there); returns the folder to put on PATH.
 */
export async function installTool(
  root: string,
  release: ToolRelease,
  opts: { fetch?: typeof fetch; platform?: NodeJS.Platform; arch?: string } = {},
): Promise<string> {
  const platform = opts.platform ?? process.platform;
  const asset = release.assets[`${platform}-${opts.arch ?? process.arch}`];
  if (!asset) throw new Error(`${release.name} publishes no build for ${platform} ${opts.arch ?? process.arch}`);
  const folder = toolFolder(root, release);
  await stageDir(dirname(folder), basename(folder), async (dir) => {
    const bytes = await download(release.url(asset.file), asset.sha256, opts.fetch ?? fetch);
    const archive = join(dir, asset.file);
    await writeFile(archive, bytes);
    const tar = (args: string[]) => execFileAsync(tarExe(platform), ["-xf", archive, "-C", dir, ...args], { timeout: EXTRACT_TIMEOUT_MS, windowsHide: true });
    try {
      if (release.keepFolder) {
        await tar([]);
        await rm(archive, { force: true });
        // The Windows build repeats magick under each legacy command name (convert.exe…): `magick convert` runs those.
        if (!asset.binary.includes("/")) {
          for (const name of readdirSync(dir)) {
            if (/\.exe$/i.test(name) && name.toLowerCase() !== asset.binary.toLowerCase()) rmSync(join(dir, name), { force: true });
          }
        }
      } else {
        await tar([asset.binary]);
        await renameSettled(join(dir, ...asset.binary.split("/")), join(dir, exe(release.command, platform)));
        await rm(archive, { force: true });
        if (asset.binary.includes("/")) rmSync(join(dir, asset.binary.split("/")[0]!), { recursive: true, force: true });
      }
    } catch (err) {
      throw new Error(`couldn't unpack ${asset.file}: ${failure(err)}`);
    }
    const binary = release.keepFolder ? join(dir, ...asset.binary.split("/")) : join(dir, exe(release.command, platform));
    if (!existsSync(binary)) throw new Error(`${asset.file} has no ${asset.binary}`);
    if (platform !== "win32") await chmod(binary, 0o755);
  });
  if (!existsSync(toolBinary(root, release, asset, platform))) throw new Error(`${release.name} is incomplete in ${folder}`);
  return toolBinDir(root, release, asset);
}

// --- ffmpeg ---------------------------------------------------------------------------

export function isInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string) => {
    const r = resolve(p);
    return platform === "win32" ? r.toLowerCase() : r;
  };
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** A scoop shim (`ffmpeg.exe` + `ffmpeg.shim`) points at the real binary. */
function unshim(path: string): string {
  const shim = path.replace(/\.exe$/i, ".shim");
  if (shim !== path && existsSync(shim)) {
    const m = /^\s*path\s*=\s*"?([^"\r\n]+)"?/m.exec(readFileSync(shim, "utf8"));
    if (m && existsSync(m[1]!)) return m[1]!;
  }
  return path;
}

function globOne(base: string, parts: string[]): string | null {
  if (!parts.length) return existsSync(base) ? base : null;
  const [head, ...rest] = parts;
  if (!head!.includes("*")) return globOne(join(base, head!), rest);
  const re = new RegExp(`^${head!.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
  let names: string[];
  try {
    names = readdirSync(base).filter((n) => re.test(n)).sort().reverse();
  } catch {
    return null;
  }
  for (const n of names) {
    const hit = globOne(join(base, n), rest);
    if (hit) return hit;
  }
  return null;
}

/**
 * The system's ffmpeg: the first on the daemon's PATH, else the usual
 * winget/Chocolatey/Scoop/Program Files (Windows) or Homebrew/system
 * (elsewhere) places. Links and Scoop shims are followed to the real binary.
 */
export function findFfmpeg(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const name = exe("ffmpeg", platform);
  const candidates: (string | null)[] = [Bun.which("ffmpeg", { PATH: env.PATH ?? env.Path ?? "" })];
  if (platform === "win32") {
    const local = env.LOCALAPPDATA;
    const profile = env.USERPROFILE;
    const programData = env.ProgramData || env.PROGRAMDATA || "C:\\ProgramData";
    if (local) {
      candidates.push(join(local, "Microsoft", "WinGet", "Links", name));
      candidates.push(globOne(join(local, "Microsoft", "WinGet", "Packages"), ["*FFmpeg*", "*", "bin", name]));
    }
    candidates.push(globOne(join(programData, "chocolatey", "lib"), ["ffmpeg*", "tools", "ffmpeg*", "bin", name]));
    if (profile) candidates.push(globOne(join(profile, "scoop", "apps"), ["ffmpeg*", "current", "bin", name]));
    candidates.push(globOne(join(programData, "scoop", "apps"), ["ffmpeg*", "current", "bin", name]));
    for (const pf of [env.ProgramFiles, env["ProgramFiles(x86)"]]) if (pf) candidates.push(join(pf, "ffmpeg", "bin", name));
    candidates.push("C:\\ffmpeg\\bin\\ffmpeg.exe");
  } else {
    candidates.push("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg");
  }
  for (const c of candidates) {
    if (!c || !isAbsolute(c) || !existsSync(c)) continue;
    try {
      const real = unshim(realpathSync(c));
      if (statSync(real).isFile()) return real;
    } catch {
      // A dangling link: try the next.
    }
  }
  return null;
}

export type FfmpegPlan =
  /** Readable where it is: its folder goes on PATH. */
  | { kind: "path"; dir: string }
  /** Inside the user's profile, which srt-sandbox can't read (Windows): copied into the tools folder. */
  | { kind: "copy"; dir: string; files: string[] };

/** What to do with the ffmpeg at `binary`: on Windows, one inside the profile is copied (with ffprobe and any DLLs beside it). */
export function ffmpegPlan(binary: string, opts: { platform?: NodeJS.Platform; profile?: string } = {}): FfmpegPlan {
  const platform = opts.platform ?? process.platform;
  const dir = dirname(binary);
  if (platform !== "win32" || !isInside(dir, opts.profile ?? homedir(), platform)) return { kind: "path", dir };
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    // Only ffmpeg itself.
  }
  const files = [basename(binary), ...names.filter((n) => /^ffprobe\.exe$/i.test(n) || /\.dll$/i.test(n))];
  return { kind: "copy", dir, files: files.filter((f, i) => files.findIndex((g) => g.toLowerCase() === f.toLowerCase()) === i) };
}

/**
 * Copies a profile ffmpeg into `<root>/tools/ffmpeg/<stamp>` as fresh files
 * (a new folder whenever a source file's size or mtime changes; older copies
 * are removed); returns the copy's folder.
 */
export async function stageFfmpegCopy(root: string, plan: Extract<FfmpegPlan, { kind: "copy" }>): Promise<string> {
  const stamps = plan.files.map((f) => {
    const st = statSync(join(plan.dir, f));
    return `${f.toLowerCase()}:${st.size}:${Math.floor(st.mtimeMs)}`;
  });
  const name = createHash("sha256").update([resolve(plan.dir).toLowerCase(), ...stamps].join("\u0000")).digest("hex").slice(0, 12);
  const parent = join(root, "tools", "ffmpeg");
  const dir = await stageDir(parent, name, async (tmp) => {
    for (const f of plan.files) await Bun.write(join(tmp, f), Bun.file(join(plan.dir, f)));
  });
  for (const old of readdirSync(parent)) {
    // Dot names are copies another daemon is still making.
    if (old === name || old.startsWith(".")) continue;
    try {
      rmSync(join(parent, old), { recursive: true, force: true });
    } catch {
      // In use by a running command: removed another time.
    }
  }
  return dir;
}

// --- the toolchain ---------------------------------------------------------------------

export interface SandboxToolchainOptions {
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  releases?: readonly ToolRelease[];
  /** Where the system's ffmpeg is (null: none). Default: findFfmpeg(). */
  findFfmpeg?: () => string | null;
  profile?: string;
  /** Remotion's test seams (remotion.ts). False: leave it out. */
  remotion?: RemotionKitOptions | false;
  now?: () => number;
}

/** What the sandbox's commands get beside the shared Python, set up lazily per process. */
export class SandboxToolchain {
  private readonly states = new Map<string, ToolState>();
  private job: Promise<void> | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly releases: readonly ToolRelease[];
  private readonly now: () => number;

  constructor(
    private readonly root: string,
    private readonly opts: SandboxToolchainOptions = {},
  ) {
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.releases = opts.releases ?? SANDBOX_TOOL_RELEASES;
    this.now = opts.now ?? Date.now;
    // What an earlier run installed is ready at once.
    for (const r of this.releases) {
      const asset = r.assets[`${this.platform}-${this.arch}`];
      if (!asset) this.states.set(r.name, { state: "absent", reason: `no ${r.name} build for ${this.platform} ${this.arch}` });
      else if (existsSync(join(toolFolder(root, r), ".complete")) && existsSync(toolBinary(root, r, asset, this.platform))) {
        this.states.set(r.name, { state: "ready", binDir: toolBinDir(root, r, asset) });
      } else this.states.set(r.name, { state: "preparing" });
    }
    if (opts.remotion !== false) this.states.set("remotion", this.remotionNow());
    this.states.set("ffmpeg", { state: "preparing" });
  }

  private remotionOptions(): RemotionKitOptions {
    return { fetch: this.opts.fetch, platform: this.platform, arch: this.arch, profile: this.opts.profile, ...(this.opts.remotion || {}) };
  }

  private remotionNow(): ToolState {
    const no = remotionUnavailable(this.remotionOptions());
    if (no) return { state: "absent", reason: no };
    const binDir = remotionReady(this.root);
    return binDir ? { state: "ready", binDir } : { state: "preparing" };
  }

  /** The tools folder (read-only inside the sandbox). */
  get toolsDir(): string {
    return join(this.root, "tools");
  }

  /** Each tool's state now, without waiting. */
  state(name: string): ToolState | undefined {
    return this.states.get(name);
  }

  /** Folders to put on a sandboxed PATH: the ready tools'. */
  pathDirs(): string[] {
    const dirs: string[] = [];
    for (const s of this.states.values()) if (s.state === "ready" && !dirs.includes(s.binDir)) dirs.push(s.binDir);
    return dirs;
  }

  /** What the agent note lists: the ready tools only. */
  readyLabels(): string[] {
    const out: string[] = [];
    for (const r of this.releases) if (this.states.get(r.name)?.state === "ready") out.push(`${r.label} ${r.version}`);
    if (this.states.get("remotion")?.state === "ready") out.push(`Remotion (\`remotion\`) ${REMOTION_VERSION}`);
    if (this.states.get("ffmpeg")?.state === "ready") out.push("ffmpeg and ffprobe");
    return out;
  }

  /**
   * Installs what is missing (and re-checks ffmpeg), in the background;
   * resolves once this round ends. Failures are reported through `log`.
   */
  ensure(log: (msg: string) => void = () => {}): Promise<void> {
    this.job ??= this.round(log).finally(() => {
      this.job = null;
    });
    return this.job;
  }

  private async round(log: (msg: string) => void): Promise<void> {
    const due = this.releases.filter((r) => {
      const s = this.states.get(r.name)!;
      return s.state === "preparing" || (s.state === "failed" && this.now() - s.at >= RETRY_AFTER_MS);
    });
    await Promise.all([
      this.remotion(log),
      ...due.map(async (r) => {
        try {
          const binDir = await installTool(this.root, r, { fetch: this.opts.fetch, platform: this.platform, arch: this.arch });
          this.states.set(r.name, { state: "ready", binDir });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          this.states.set(r.name, { state: "failed", reason, at: this.now() });
          log(`${r.name} ${r.version}: ${reason}`);
        }
      }),
      this.ffmpeg(log),
    ]);
  }

  private async remotion(log: (msg: string) => void): Promise<void> {
    const s = this.states.get("remotion");
    if (!s || s.state === "ready" || (s.state === "failed" && this.now() - s.at < RETRY_AFTER_MS)) return;
    // Node.js may have been installed since.
    const now = this.remotionNow();
    this.states.set("remotion", now);
    if (now.state !== "preparing") return;
    try {
      this.states.set("remotion", { state: "ready", binDir: await installRemotion(this.root, this.remotionOptions()) });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.states.set("remotion", { state: "failed", reason, at: this.now() });
      log(`remotion ${REMOTION_VERSION}: ${reason}`);
    }
  }

  private async ffmpeg(log: (msg: string) => void): Promise<void> {
    try {
      const found = (this.opts.findFfmpeg ?? (() => findFfmpeg(process.env, this.platform)))();
      if (!found) {
        this.states.set("ffmpeg", { state: "absent", reason: "no ffmpeg on this device" });
        return;
      }
      const plan = ffmpegPlan(found, { platform: this.platform, profile: this.opts.profile });
      const binDir = plan.kind === "path" ? plan.dir : await stageFfmpegCopy(this.root, plan);
      this.states.set("ffmpeg", { state: "ready", binDir });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.states.set("ffmpeg", { state: "failed", reason, at: this.now() });
      log(`ffmpeg: ${reason}`);
    }
  }
}
