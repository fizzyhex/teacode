// Finding and running agent-browser (https://github.com/vercel-labs/agent-browser),
// which launches the headless Chrome behind `tc browser` where the desktop app
// can't serve it (headless.ts). Ported from teapilot's web/agent-browser.ts.
//
// Only agent-browser's native executable is run, never npm's `.cmd`/`.js`
// launchers: the first needs a shell, which would interpret characters in URLs.
// It runs in its own session and namespace with an empty config and none of the
// person's AGENT_BROWSER_* settings or proxies, so their own agent-browser use
// neither applies here nor is changed.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

/** The native binary's name inside the npm package, or undefined where no build is published. */
export function nativeName(platform: string = process.platform, arch: string = process.arch, musl = isMusl()): string | undefined {
  if (platform === "win32") return arch === "x64" ? "agent-browser-win32-x64.exe" : undefined;
  if (platform === "darwin") return ["arm64", "x64"].includes(arch) ? `agent-browser-darwin-${arch}` : undefined;
  if (platform === "linux") return ["arm64", "x64"].includes(arch) ? `agent-browser-linux-${musl ? "musl-" : ""}${arch}` : undefined;
  return undefined;
}

function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

/** Where teacode keeps its own copy and agent-browser's config: `<TEACODE_HOME>/tools/agent-browser`. */
export const managedDirectory = (home: string): string => join(home, "tools", "agent-browser");
export const managedBinary = (home: string): string | undefined => {
  const name = nativeName();
  return name && join(managedDirectory(home), name);
};

const exists = async (path: string) => (await stat(path).catch(() => null)) !== null;

async function native(path: string): Promise<string | undefined> {
  const real = await realpath(path).catch(() => undefined);
  if (!real) return undefined;
  if (/\.(cmd|bat|ps1)$/i.test(real)) return undefined;
  if (!/\.js$/i.test(real)) return real;
  const name = nativeName();
  const sibling = name && join(dirname(real), name);
  return sibling && (await exists(sibling)) ? sibling : undefined;
}

/**
 * The native agent-browser executable: `configured` (TEACODE_AGENT_BROWSER), teacode's
 * own copy, then one on PATH (an npm global install's packaged binary included).
 */
export async function findAgentBrowser(home: string, configured?: string, path = process.env.PATH ?? ""): Promise<string | undefined> {
  if (configured) return await native(configured);
  const managed = managedBinary(home);
  if (managed && (await exists(managed))) return managed;
  const name = nativeName();
  if (!name) return undefined;
  for (const directory of path.split(delimiter).filter(Boolean)) {
    if (process.platform === "win32") {
      if (await exists(join(directory, "agent-browser.exe"))) return join(directory, "agent-browser.exe");
      const packaged = join(directory, "node_modules", "agent-browser", "bin", name);
      if ((await exists(join(directory, "agent-browser.cmd"))) && (await exists(packaged))) return packaged;
    } else if (await exists(join(directory, "agent-browser"))) {
      const found = await native(join(directory, "agent-browser"));
      if (found) return found;
    }
  }
  return undefined;
}

// Looked up once per home and setting for the life of the process (a miss is looked up again).
const located = new Map<string, Promise<string | undefined>>();

/** findAgentBrowser, remembered; undefined when there is none. */
export function locateAgentBrowser(home: string, configured = process.env.TEACODE_AGENT_BROWSER?.trim() || undefined): Promise<string | undefined> {
  const id = `${home}\n${configured ?? ""}`;
  let found = located.get(id);
  if (!found) {
    found = findAgentBrowser(home, configured).catch(() => undefined);
    located.set(id, found);
    // Installed meanwhile: the next command looks again.
    void found.then((bin) => {
      if (!bin) located.delete(id);
    });
  }
  return found;
}

/** For tests: forget located binaries. */
export function forgetAgentBrowser(): void {
  located.clear();
}

/** What `tc browser` says where the headless browser is needed and agent-browser isn't there. */
export function agentBrowserMissingText(desktopHint: boolean): string {
  return (
    "This session's browser is a headless Chrome run by agent-browser, which isn't installed on this computer. " +
    "Install it with `npm install -g agent-browser`, then `agent-browser install` if there is no Chrome yet, " +
    "or set TEACODE_AGENT_BROWSER to its executable, then try again." +
    (desktopHint ? " Opening the teacode desktop app also gives this session its browser tabs." : "")
  );
}

export type Runner = (bin: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<string>;

/**
 * Settles when the command exits, not when its output closes: the first command of a session
 * starts agent-browser's daemon, which inherits the output pipe and holds it open while it runs.
 */
export const runAgentBrowser: Runner = (bin, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 1024 * 1024) chunks.push(chunk);
    });
    child.on("error", (error) => {
      if (!size) reject(error);
    });
    child.on("exit", () => {
      const stdout = Buffer.concat(chunks).toString("utf8");
      child.stdout.destroy();
      if (stdout) resolve(stdout);
      else reject(new Error(child.signalCode ? "agent-browser timed out" : "agent-browser exited without output"));
    });
  });

/** One agent-browser command's JSON answer: its data, or an error carrying agent-browser's own message. */
export async function agentBrowserJson<T = Record<string, unknown>>(
  bin: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; run?: Runner },
): Promise<T> {
  const stdout = await (options.run ?? runAgentBrowser)(bin, [...args, "--json"], options);
  let parsed: { success?: boolean; data?: unknown; error?: unknown };
  try {
    parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  } catch {
    throw new Error("agent-browser returned output that is not JSON");
  }
  if (!parsed.success) throw new Error(String(parsed.error ?? "agent-browser failed"));
  return (parsed.data ?? {}) as T;
}

/**
 * Chrome flags every headless browser carries. It still plays sound on the machine's default
 * output, which a remote-desktop host may stream elsewhere, so it is muted.
 */
export const browserLaunchArgs: readonly string[] = ["--mute-audio", "--disable-background-networking"];

/** The environment agent-browser runs in: none of a person's own agent-browser settings or proxies apply. */
export const agentBrowserEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENT_BROWSER_|(HTTPS?|ALL|NO)_PROXY$)/i.test(key)));

/** The empty config file teacode's agent-browser sessions load instead of a person's own. */
export async function agentBrowserConfig(home: string): Promise<string> {
  const dir = managedDirectory(home);
  await mkdir(dir, { recursive: true });
  const config = join(dir, "teacode-config.json");
  if (!existsSync(config)) await writeFile(config, "{}\n");
  return config;
}
