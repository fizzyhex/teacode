// Remotion in the sandbox's toolchain (sandbox/remotion.ts), with a fake npm
// and a fake Chrome download: what is installed, that the edits must fit, the
// `remotion` command's links, and where it isn't offered. Rendering inside the
// real sandbox was checked by hand (it needs srt installed and 550 MB).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installRemotion,
  REMOTION_CHROME,
  REMOTION_CHROME_PORTS,
  REMOTION_PAGE_PORTS,
  REMOTION_VERSION,
  remotionFolder,
  type RemotionKitOptions,
  remotionReady,
  remotionUnavailable,
  type RunNpm,
} from "../sandbox/remotion.ts";
import kitLock from "../sandbox/remotion-kit/package-lock.json";
import kitPackage from "../sandbox/remotion-kit/package.json";
import { SandboxToolchain, tarExe } from "../sandbox/toolchain.ts";

const scratch = mkdtempSync(join(tmpdir(), "teacode-remotion-"));
const newRoot = () => mkdtempSync(join(scratch, "root-"));
const RENDERER: Record<string, string> = {
  "dist/open-browser.js": "args: ['--mute-audio', '--remote-debugging-port=0', x]",
  "dist/serve-static.js": "getDesiredPort({\n  from: 3000,\n  to: 3100,\n})",
  "dist/browser/get-download-destination.js": "const getDownloadsCacheDir = () => {\n  const cwd = process.cwd();\n};",
  "dist/esm/index.mjs": 'var getDownloadsCacheDir = () => {\n  const cwd = 1;\n};\nargs: ["--remote-debugging-port=0"];\nport({ from: 3000,\n  to: 3100 });',
};
let chromeZip: Uint8Array;
let npmCalls: string[][] = [];

/** What `npm ci` would leave, in miniature. */
const fakeNpm =
  (renderer = RENDERER): RunNpm =>
  async (_npm, args, cwd) => {
    npmCalls.push(args);
    const modules = join(cwd, "node_modules");
    for (const name of Object.keys(kitPackage.dependencies)) {
      mkdirSync(join(modules, name), { recursive: true });
      writeFileSync(join(modules, name, "package.json"), JSON.stringify({ name }));
    }
    for (const [file, text] of Object.entries(renderer)) {
      mkdirSync(join(modules, "@remotion", "renderer", file, ".."), { recursive: true });
      writeFileSync(join(modules, "@remotion", "renderer", file), text);
    }
    writeFileSync(join(modules, "@remotion", "cli", "remotion-cli.js"), "console.log('cli', process.argv.slice(2).join(' '));");
  };

const options = (over: RemotionKitOptions = {}): RemotionKitOptions => ({
  platform: "win32",
  arch: "x64",
  profile: "C:\\Users\\someone",
  which: (n) => `C:\\Program Files\\nodejs\\${n}`,
  runNpm: fakeNpm(),
  fetch: (async () => new Response(chromeZip.slice())) as unknown as typeof fetch,
  chrome: { ...REMOTION_CHROME, sha256: createHash("sha256").update(chromeZip).digest("hex") },
  ...over,
});

beforeAll(() => {
  const src = join(scratch, "chrome", "chrome-headless-shell-win64");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "chrome-headless-shell.exe"), "chrome");
  const zip = join(scratch, "chrome.zip");
  const r = Bun.spawnSync([tarExe(), "-cf", zip, "-C", join(scratch, "chrome"), "chrome-headless-shell-win64"], { stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  chromeZip = readFileSync(zip);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the kit's pins", () => {
  test("every package comes from npm with an integrity hash, at the versions package.json names", () => {
    const packages = Object.entries(kitLock.packages as Record<string, { version?: string; resolved?: string; integrity?: string }>).filter(([k]) => k);
    expect(packages.length).toBeGreaterThan(200);
    for (const [name, p] of packages) {
      expect(p.resolved, name).toStartWith("https://registry.npmjs.org/");
      expect(p.integrity, name).toStartWith("sha512-");
    }
    const locked = kitLock.packages as Record<string, { version?: string }>;
    for (const [name, version] of Object.entries(kitPackage.dependencies)) expect(locked[`node_modules/${name}`]?.version, name).toBe(version);
    expect(kitPackage.dependencies.remotion).toBe(REMOTION_VERSION);
  });

  test("its ports are inside the range srt lets a sandboxed command connect to, and don't overlap", () => {
    for (const [lo, hi] of [REMOTION_PAGE_PORTS, REMOTION_CHROME_PORTS]) {
      expect(lo).toBeGreaterThanOrEqual(60080);
      expect(hi).toBeLessThanOrEqual(60089);
    }
    expect(REMOTION_PAGE_PORTS[1]).toBeLessThan(REMOTION_CHROME_PORTS[0]);
  });
});

describe("where it can be set up", () => {
  test("Windows x64 with Node.js outside the user's profile", () => {
    expect(remotionUnavailable(options())).toBeNull();
    expect(remotionUnavailable(options({ platform: "linux" }))).toContain("Windows");
    expect(remotionUnavailable(options({ arch: "arm64" }))).toContain("Windows");
    expect(remotionUnavailable(options({ which: () => null }))).toBe("needs Node.js");
  });

  test.if(process.platform === "win32")("a Node.js in the user's profile is out of the sandbox's reach", () => {
    expect(remotionUnavailable(options({ which: (n) => `C:\\Users\\someone\\scoop\\${n}.exe` }))).toBe("needs Node.js installed for all users");
  });
});

describe("installRemotion", () => {
  test("installs from the lock without scripts, moves the ports, puts Chrome where Remotion looks, and is done once", async () => {
    const root = newRoot();
    npmCalls = [];
    expect(remotionReady(root)).toBeNull();
    const bin = await installRemotion(root, options());
    expect(npmCalls).toEqual([["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"]]);
    expect(remotionReady(root)).toBe(bin);
    const kit = remotionFolder(root);
    expect(bin).toBe(join(kit, "bin"));
    expect(readdirSync(bin).sort()).toEqual(["remotion", "remotion.cjs", "remotion.cmd"]);
    const chrome = join(kit, "node_modules", ".remotion", "chrome-headless-shell", REMOTION_CHROME.folder);
    expect(readFileSync(join(chrome, "VERSION"), "utf8")).toBe(REMOTION_CHROME.folder);
    expect(existsSync(join(chrome, "win64", "chrome-headless-shell-win64", "chrome-headless-shell.exe"))).toBe(true);
    expect(existsSync(join(chrome, "chrome.zip"))).toBe(false);
    for (const file of Object.keys(RENDERER)) {
      const text = readFileSync(join(kit, "node_modules", "@remotion", "renderer", file), "utf8");
      expect(text).not.toContain("remote-debugging-port=0");
      expect(text).not.toContain("3000");
    }
    expect(readFileSync(join(kit, "node_modules", "@remotion", "renderer", "dist", "serve-static.js"), "utf8")).toContain("from: 60084,\n  to: 60086");
    await installRemotion(root, options());
    expect(npmCalls).toHaveLength(1);
  });

  test("a Remotion the edits don't fit, a wrong Chrome or a failed npm install nothing", async () => {
    const cases: Array<[RemotionKitOptions, RegExp]> = [
      [{ runNpm: fakeNpm({ ...RENDERER, "dist/open-browser.js": "changed" }) }, /isn't as expected \(dist\/open-browser\.js: 0 matches\)/],
      [{ chrome: { ...REMOTION_CHROME, sha256: "0".repeat(64) } }, /pinned checksum/],
      [{ runNpm: () => Promise.reject(new Error("npm ci failed: offline")) }, /offline/],
    ];
    for (const [over, message] of cases) {
      const root = newRoot();
      await expect(installRemotion(root, options(over))).rejects.toThrow(message);
      expect(remotionReady(root)).toBeNull();
      expect(existsSync(remotionFolder(root))).toBe(false);
    }
  });
});

describe("the toolchain", () => {
  test("Remotion joins PATH and the note once installed; a failure is told and tried again later", async () => {
    const root = newRoot();
    let now = 0;
    let fail = true;
    const logs: string[] = [];
    const kit = options({ runNpm: (...a) => (fail ? Promise.reject(new Error("offline")) : fakeNpm()(...a)) });
    const make = () => new SandboxToolchain(root, { releases: [], findFfmpeg: () => null, platform: "win32", arch: "x64", remotion: kit, now: () => now });
    const tc = make();
    await tc.ensure((m) => logs.push(m));
    expect(tc.state("remotion")).toMatchObject({ state: "failed", reason: "offline" });
    expect(logs).toEqual([`remotion ${REMOTION_VERSION}: offline`]);
    fail = false;
    await tc.ensure();
    expect(tc.state("remotion")?.state).toBe("failed");
    now = 31 * 60_000;
    await tc.ensure();
    expect(tc.pathDirs()).toEqual([join(remotionFolder(root), "bin")]);
    expect(tc.readyLabels()).toEqual([`Remotion (\`remotion\`) ${REMOTION_VERSION}`]);
    expect(make().state("remotion")?.state).toBe("ready");
  });

  test("absent where it can't run", async () => {
    const tc = new SandboxToolchain(newRoot(), { releases: [], findFfmpeg: () => null, platform: "linux", arch: "x64", remotion: options({ platform: "linux" }) });
    await tc.ensure();
    expect(tc.state("remotion")).toEqual({ state: "absent", reason: "Windows x64 only so far" });
  });
});

describe.if(Bun.which("node") !== null)("the `remotion` command", () => {
  const run = (bin: string, cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["node", join(bin, "remotion.cjs"), ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
  };

  test("links the kit's packages into the project (making one if there is none), and passes its arguments on", async () => {
    const bin = await installRemotion(newRoot(), options());
    const project = mkdtempSync(join(scratch, "project-"));
    expect(run(bin, project, "render", "src/index.ts", "T")).toMatchObject({ code: 0, out: "cli render src/index.ts T" });
    expect(existsSync(join(project, "package.json"))).toBe(true);
    for (const name of ["remotion", "react", join("@remotion", "transitions")]) {
      expect(lstatSync(join(project, "node_modules", name)).isSymbolicLink()).toBe(true);
      expect(realpathSync(join(project, "node_modules", name))).toBe(realpathSync(join(bin, "..", "node_modules", name)));
    }
    expect(existsSync(join(project, "node_modules", ".bin", "remotion.cmd"))).toBe(true);
    // From a subfolder, again: the same project.
    mkdirSync(join(project, "src"));
    expect(run(bin, join(project, "src"), "still").code).toBe(0);
    expect(existsSync(join(project, "src", "node_modules"))).toBe(false);
  });

  test("another project further up is left alone", async () => {
    const bin = await installRemotion(newRoot(), options());
    const above = mkdtempSync(join(scratch, "above-"));
    writeFileSync(join(above, "package.json"), "{}");
    const project = join(above, "video");
    mkdirSync(project);
    expect(run(bin, project, "render").code).toBe(0);
    expect(readdirSync(above).sort()).toEqual(["package.json", "video"]);
    expect(readdirSync(project).sort()).toEqual(["node_modules", "package.json"]);
  });

  test("a project with its own copy is refused, untouched, with what to do", async () => {
    const bin = await installRemotion(newRoot(), options());
    const project = mkdtempSync(join(scratch, "project-"));
    writeFileSync(join(project, "package.json"), "{}");
    mkdirSync(join(project, "node_modules", "react"), { recursive: true });
    const r = run(bin, project, "render");
    expect(r.code).toBe(1);
    expect(r.err).toContain("its own copy of react in node_modules");
    expect(readdirSync(join(project, "node_modules"))).toEqual(["react"]);
  });
});
