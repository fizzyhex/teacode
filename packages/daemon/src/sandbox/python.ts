// The shared Python sandboxed sessions get: a uv-managed CPython with common
// packages, installed by the daemon (outside the sandbox) into
// <sandbox root>\python\, read-only inside the sandbox.
//
// It is provisioned lazily, once, the first time a sandboxed session starts,
// with the uv already on PATH. No uv: nothing is downloaded, and the agent
// note says Python packages aren't available. uv itself fetches the Python
// build (python-build-standalone, checked against the hashes in uv's own
// pinned manifest) and the packages from PyPI.
//
// Extra packages go in a per-folder venv: `uv venv --system-site-packages`
// (the shared packages stay visible) then `uv pip install …` from PyPI, which
// the default allowlist lets through.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PYTHON_VERSION = "3.12";
export const SHARED_PYTHON_PACKAGES = [
  "numpy",
  "pandas",
  "matplotlib",
  "requests",
  "pillow",
  "beautifulsoup4",
  "lxml",
  "scipy",
  "openpyxl",
  "pyyaml",
  // Its console script lands beside the interpreter (Scripts\ on Windows), which pythonPathDirs puts on PATH.
  "yt-dlp",
] as const;

export type PythonState =
  | { state: "ready"; python: string; installDir: string }
  | { state: "preparing" }
  | { state: "failed"; reason: string }
  | { state: "no-uv" };

const MARKER = ".teacode-python.json";

function markerFor(packages: readonly string[]): string {
  return JSON.stringify({ version: PYTHON_VERSION, packages: [...packages].sort() });
}

type Run = (argv: string[], env: Record<string, string>) => Promise<{ code: number; out: string }>;

const realRun: Run = async (argv, env) => {
  const proc = Bun.spawn(argv, { env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: `${out}\n${err}`.trim() };
};

/** Provisions <root>/python once per process (and once per package list on disk). */
export class SharedPython {
  private current: PythonState;
  private job: Promise<PythonState> | null = null;

  constructor(
    private readonly root: string,
    private readonly uv: () => string | null = () => Bun.which("uv"),
    private readonly run: Run = realRun,
  ) {
    this.current = this.readReady() ?? (this.uv() ? { state: "preparing" } : { state: "no-uv" });
  }

  get installDir(): string {
    return join(this.root, "python");
  }

  /** What is there now, without waiting. */
  get state(): PythonState {
    return this.current;
  }

  private readReady(): PythonState | null {
    try {
      const marker = join(this.installDir, MARKER);
      if (!existsSync(marker)) return null;
      const saved = JSON.parse(readFileSync(marker, "utf8")) as { python?: string; key?: string };
      if (saved.key !== markerFor(SHARED_PYTHON_PACKAGES) || !saved.python || !existsSync(saved.python)) return null;
      return { state: "ready", python: saved.python, installDir: this.installDir };
    } catch {
      return null;
    }
  }

  /** Starts provisioning if it isn't done or running; resolves with how it ended. */
  ensure(): Promise<PythonState> {
    if (this.current.state === "ready" || this.current.state === "no-uv") return Promise.resolve(this.current);
    this.job ??= this.provision().then((s) => {
      this.current = s;
      this.job = null;
      return s;
    });
    return this.job;
  }

  private async provision(): Promise<PythonState> {
    const uv = this.uv();
    if (!uv) return { state: "no-uv" };
    const dir = this.installDir;
    mkdirSync(dir, { recursive: true });
    const env = {
      UV_PYTHON_INSTALL_DIR: dir,
      UV_CACHE_DIR: join(this.root, "uv-cache-provision"),
      UV_PYTHON_PREFERENCE: "only-managed",
      UV_NO_PROGRESS: "1",
    };
    const step = async (argv: string[]) => {
      const r = await this.run([uv, ...argv], env);
      if (r.code !== 0) throw new Error(`uv ${argv[0]} ${argv[1] ?? ""} failed: ${r.out.split(/\r?\n/).slice(-3).join(" ").slice(0, 400)}`);
      return r.out;
    };
    try {
      await step(["python", "install", PYTHON_VERSION]);
      const python = (await step(["python", "find", PYTHON_VERSION])).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
      if (!python || !existsSync(python)) throw new Error(`uv found no Python ${PYTHON_VERSION} under ${dir}`);
      await step(["pip", "install", "--python", python, "--break-system-packages", ...SHARED_PYTHON_PACKAGES]);
      writeFileSync(join(dir, MARKER), JSON.stringify({ key: markerFor(SHARED_PYTHON_PACKAGES), python }), "utf8");
      return { state: "ready", python, installDir: dir };
    } catch (err) {
      return { state: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
  }
}

/** Folders to put on a sandboxed PATH for the shared Python (its own and its Scripts). */
export function pythonPathDirs(python: string): string[] {
  const dir = python.replace(/[\\/][^\\/]+$/, "");
  return process.platform === "win32" ? [dir, join(dir, "Scripts")] : [dir];
}
