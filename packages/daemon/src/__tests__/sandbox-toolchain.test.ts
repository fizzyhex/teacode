// The sandbox's command-line toolchain (sandbox/toolchain.ts) with fake
// releases served locally: checksum refusal, install + PATH, idempotence,
// and what happens to the system's ffmpeg.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IMAGEMAGICK, PANDOC, RIPGREP, ffmpegPlan, installTool, SandboxToolchain, tarExe, toolFolder, type ToolRelease } from "../sandbox/toolchain.ts";
import { SHARED_PYTHON_PACKAGES } from "../sandbox/python.ts";

const scratch = mkdtempSync(join(tmpdir(), "teacode-toolchain-"));
const key = `${process.platform}-${process.arch}`;
const exe = (n: string) => (process.platform === "win32" ? `${n}.exe` : n);
let server: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
const files = new Map<string, Buffer>();

function makeArchive(name: string, tree: Record<string, string>): { file: string; sha256: string } {
  const src = mkdtempSync(join(scratch, "src-"));
  for (const [rel, content] of Object.entries(tree)) {
    mkdirSync(join(src, rel, ".."), { recursive: true });
    writeFileSync(join(src, rel), content);
  }
  const out = join(scratch, name);
  const top = [...new Set(Object.keys(tree).map((k) => k.split("/")[0]!))];
  const r = Bun.spawnSync([tarExe(), "-czf", out, "-C", src, ...top], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const bytes = readFileSync(out);
  files.set(name, bytes);
  return { file: name, sha256: createHash("sha256").update(bytes).digest("hex") };
}

let single: ToolRelease;
let kit: ToolRelease;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const name = decodeURIComponent(new URL(req.url).pathname.slice(1));
      requests.push(name);
      const body = files.get(name);
      return body ? new Response(new Uint8Array(body)) : new Response("no", { status: 404 });
    },
  });
  const url = (file: string) => `http://127.0.0.1:${server.port}/${file}`;
  const a = makeArchive("fake-1.0.tar.gz", { [`fake-1.0/bin/${exe("fake")}`]: "fake binary", "fake-1.0/README": "docs" });
  single = { name: "fake", label: "fake", command: "fake", version: "1.0", url, assets: { [key]: { ...a, binary: `fake-1.0/bin/${exe("fake")}` } } };
  const b = makeArchive("kit-2.0.tar.gz", { [`kit-2.0/bin/${exe("kit")}`]: "kit binary", "kit-2.0/etc/config.xml": "<config/>" });
  kit = { name: "kit", label: "kit (`kit`)", command: "kit", version: "2.0", url, keepFolder: true, assets: { [key]: { ...b, binary: `kit-2.0/bin/${exe("kit")}` } } };
});

afterAll(() => {
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

describe("pinned releases", () => {
  test("every asset is a GitHub release download with a sha256", () => {
    for (const r of [PANDOC, RIPGREP, IMAGEMAGICK]) {
      for (const a of Object.values(r.assets)) {
        expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(r.url(a.file)).toStartWith("https://github.com/");
        expect(r.url(a.file)).toContain(`/releases/download/${r.version}/`);
      }
    }
    expect(PANDOC.assets["win32-x64"]!.sha256).toBe("2ab72baf2399450e148ddf7a2a8689806c42e1bba71862b57e220fd9b8456d3d");
    expect(IMAGEMAGICK.assets["win32-x64"]!.file).toEndWith(".7z");
  });

  test("yt-dlp is one of the shared Python's packages", () => {
    expect(SHARED_PYTHON_PACKAGES).toContain("yt-dlp");
  });
});

describe("installTool", () => {
  test("a download that doesn't match its checksum is refused and nothing is installed", async () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const bad: ToolRelease = { ...single, assets: { [key]: { ...single.assets[key]!, sha256: "0".repeat(64) } } };
    await expect(installTool(root, bad)).rejects.toThrow(/pinned checksum/);
    expect(existsSync(toolFolder(root, bad))).toBe(false);
    // No half-made folder left behind either.
    expect(readdirSync(join(root, "tools", "fake"))).toEqual([]);
  });

  test("an HTTP error fails with its status", async () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const missing: ToolRelease = { ...single, assets: { [key]: { ...single.assets[key]!, file: "nope.tar.gz" } } };
    await expect(installTool(root, missing)).rejects.toThrow(/HTTP 404/);
  });

  test("no build for this system: refused before downloading", async () => {
    requests = [];
    await expect(installTool(mkdtempSync(join(scratch, "root-")), single, { platform: "aix" as NodeJS.Platform })).rejects.toThrow(/no build/);
    expect(requests).toEqual([]);
  });

  test("a single-binary tool keeps only its binary; a folder tool keeps its folder", async () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const dir = await installTool(root, single);
    expect(dir).toBe(join(root, "tools", "fake", "1.0"));
    expect(readFileSync(join(dir, exe("fake")), "utf8")).toBe("fake binary");
    expect(readdirSync(dir).sort()).toEqual([".complete", exe("fake")].sort());

    const kitDir = await installTool(root, kit);
    expect(kitDir).toBe(join(root, "tools", "kit", "2.0", "kit-2.0", "bin"));
    expect(readFileSync(join(kitDir, exe("kit")), "utf8")).toBe("kit binary");
    expect(readFileSync(join(root, "tools", "kit", "2.0", "kit-2.0", "etc", "config.xml"), "utf8")).toBe("<config/>");
    expect(existsSync(join(root, "tools", "kit", "2.0", "kit-2.0.tar.gz"))).toBe(false);
  });
});

describe("SandboxToolchain", () => {
  test("installs in the background, then the tools are on PATH and named in the note; a second daemon finds them ready", async () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const ff = join(scratch, "pf", "ffmpeg", "bin");
    mkdirSync(ff, { recursive: true });
    writeFileSync(join(ff, exe("ffmpeg")), "ff");
    const logs: string[] = [];
    const tc = new SandboxToolchain(root, { remotion: false, releases: [single, kit], findFfmpeg: () => join(ff, exe("ffmpeg")), profile: join(scratch, "profile") });
    expect(tc.pathDirs()).toEqual([]);
    expect(tc.readyLabels()).toEqual([]);
    requests = [];
    await tc.ensure((m) => logs.push(m));
    expect(logs).toEqual([]);
    expect(requests.sort()).toEqual(["fake-1.0.tar.gz", "kit-2.0.tar.gz"]);
    expect(tc.pathDirs()).toEqual(expect.arrayContaining([join(root, "tools", "fake", "1.0"), join(root, "tools", "kit", "2.0", "kit-2.0", "bin"), ff]));
    expect(tc.readyLabels()).toEqual(["fake 1.0", "kit (`kit`) 2.0", "ffmpeg and ffprobe"]);

    // Idempotent: ensuring again downloads nothing, and a new toolchain (a restarted daemon) is ready at once.
    requests = [];
    await tc.ensure();
    const again = new SandboxToolchain(root, { remotion: false, releases: [single, kit], findFfmpeg: () => null });
    expect(again.state("fake")?.state).toBe("ready");
    expect(again.state("kit")?.state).toBe("ready");
    await again.ensure();
    expect(requests).toEqual([]);
    expect(again.state("ffmpeg")).toEqual({ state: "absent", reason: "no ffmpeg on this device" });
    expect(again.readyLabels()).toEqual(["fake 1.0", "kit (`kit`) 2.0"]);
  });

  test("a failed tool is absent and logged, the others still install, and it is retried only after a while", async () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const bad: ToolRelease = { ...single, name: "bad", assets: { [key]: { ...single.assets[key]!, sha256: "f".repeat(64) } } };
    let now = 1_000_000;
    const logs: string[] = [];
    const tc = new SandboxToolchain(root, { remotion: false, releases: [bad, kit], findFfmpeg: () => null, now: () => now });
    await tc.ensure((m) => logs.push(m));
    expect(tc.state("bad")?.state).toBe("failed");
    expect(logs.join("\n")).toMatch(/bad 1\.0: .*pinned checksum/);
    expect(tc.readyLabels()).toEqual(["kit (`kit`) 2.0"]);
    expect(tc.pathDirs()).toEqual([join(root, "tools", "kit", "2.0", "kit-2.0", "bin")]);

    requests = [];
    await tc.ensure();
    expect(requests).toEqual([]);
    now += 31 * 60_000;
    await tc.ensure();
    expect(requests).toEqual(["fake-1.0.tar.gz"]);
  });
});

describe("ffmpeg", () => {
  test("outside the profile (or off Windows) its folder goes on PATH; inside it on Windows it is copied with ffprobe and its DLLs", () => {
    const profile = join(scratch, "home-a");
    const inProfile = join(profile, "scoop", "apps", "ffmpeg", "current", "bin");
    mkdirSync(inProfile, { recursive: true });
    for (const f of ["ffmpeg.exe", "ffprobe.exe", "ffplay.exe", "avcodec-61.dll", "readme.txt"]) writeFileSync(join(inProfile, f), f);
    expect(ffmpegPlan("C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe", { platform: "win32", profile: "C:\\Users\\someone" })).toEqual({
      kind: "path",
      dir: "C:\\Program Files\\ffmpeg\\bin",
    });
    expect(ffmpegPlan(join(inProfile, "ffmpeg"), { platform: "linux", profile })).toEqual({ kind: "path", dir: inProfile });
    const plan = ffmpegPlan(join(inProfile, "ffmpeg.exe"), { platform: "win32", profile });
    expect(plan.kind).toBe("copy");
    expect(plan.kind === "copy" && [...plan.files].sort()).toEqual(["avcodec-61.dll", "ffmpeg.exe", "ffprobe.exe"]);
  });

  test("a profile ffmpeg is copied into the tools folder, and copied again when it changes", async () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const profile = join(scratch, "home-b");
    const src = join(profile, "ffmpeg", "bin");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "ffmpeg.exe"), "v1");
    writeFileSync(join(src, "ffprobe.exe"), "probe");
    const tc = new SandboxToolchain(root, { remotion: false, releases: [], platform: "win32", findFfmpeg: () => join(src, "ffmpeg.exe"), profile });
    await tc.ensure();
    const first = tc.state("ffmpeg");
    expect(first?.state).toBe("ready");
    const dir1 = first?.state === "ready" ? first.binDir : "";
    expect(dir1.startsWith(join(root, "tools", "ffmpeg"))).toBe(true);
    expect(readFileSync(join(dir1, "ffmpeg.exe"), "utf8")).toBe("v1");
    expect(readFileSync(join(dir1, "ffprobe.exe"), "utf8")).toBe("probe");

    // Unchanged: the same copy.
    await tc.ensure();
    expect(tc.state("ffmpeg")).toEqual(first!);

    // Changed (size and mtime): a new copy, the old one removed.
    writeFileSync(join(src, "ffmpeg.exe"), "version 2");
    utimesSync(join(src, "ffmpeg.exe"), new Date(), new Date(Date.now() + 5000));
    await tc.ensure();
    const second = tc.state("ffmpeg");
    const dir2 = second?.state === "ready" ? second.binDir : "";
    expect(dir2).not.toBe(dir1);
    expect(readFileSync(join(dir2, "ffmpeg.exe"), "utf8")).toBe("version 2");
    expect(existsSync(dir1)).toBe(false);
    expect(tc.readyLabels()).toEqual(["ffmpeg and ffprobe"]);
  });
});
