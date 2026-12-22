import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { findGitExecutable } from "../tools/shell.ts";

// --- folders a sandbox can write -------------------------------------------------
//
// A sandboxed session can write its folders, so it can `git init` there and
// set what git runs by itself: core.fsmonitor, hooks, core.pager, aliases,
// diff.external, filter drivers (run by `status` too, to re-hash a file whose
// stat changed), a submodule's own config. The daemon runs git for the UI's
// branch switcher (git.status) and Discord's /branch and its autocomplete,
// outside the sandbox and as the user. So in such a folder it runs only
// commands that never touch the working tree (rev-parse, for-each-ref,
// symbolic-ref, worktree list: no fsmonitor, filters, hooks or submodules),
// with every config-driven program switched off and no user or system config,
// and it reports no dirty count. Commands that change the checkout (switch,
// new branch, worktrees) would run hooks and filters, so there they are
// refused: the session's agent runs git inside its sandbox instead.

const untrustedProviders = new Set<() => string[]>();

/**
 * Registers where sandboxed sessions can write (the sandbox service does,
 * for its kept write grants and its own root). Returns the unregister.
 */
export function addUntrustedGitRoots(provider: () => string[]): () => void {
  untrustedProviders.add(provider);
  return () => void untrustedProviders.delete(provider);
}

function pathKey(p: string): string {
  let real = resolve(p);
  try {
    real = realpathSync.native(real);
  } catch {
    // Not there (yet): as spelled.
  }
  const n = normalize(real).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
}

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * Whether `dir` lies in a folder a sandboxed session can write, or (with
 * `orHolds`) holds one: a repository with a sandbox's folder inside it runs
 * that folder's config when `status` recurses into it as a submodule.
 */
export function isSandboxWritable(dir: string, opts: { orHolds?: boolean } = {}): boolean {
  if (untrustedProviders.size === 0) return false;
  const d = pathKey(dir);
  for (const provider of untrustedProviders) {
    let roots: string[];
    try {
      roots = provider();
    } catch {
      return true;
    }
    if (roots.some((r) => within(d, pathKey(r)) || (opts.orHolds === true && within(pathKey(r), d)))) return true;
  }
  return false;
}

export const SANDBOX_GIT_REFUSAL =
  "This folder can be written from a sandboxed session, so teacode won't run git there for you (git would run what the folder's repository says). Run git in the session's own shell, inside its sandbox.";

let hardenedFiles: { config: string; hooks: string; home: string } | null = null;

function hardenedPaths(): { config: string; hooks: string; home: string } {
  if (hardenedFiles && existsSync(hardenedFiles.config) && existsSync(hardenedFiles.hooks)) return hardenedFiles;
  const dir = mkdtempSync(join(tmpdir(), "teacode-git-"));
  const config = join(dir, "empty.gitconfig");
  writeFileSync(config, "");
  const hooks = join(dir, "hooks");
  const home = join(dir, "home");
  mkdirSync(hooks);
  mkdirSync(home);
  hardenedFiles = { config, hooks, home };
  return hardenedFiles;
}

/** `-c` settings that switch off every program a repository's config could make git run. */
export function hardenedGitArgs(hooksDir: string): string[] {
  const settings = [
    "core.fsmonitor=false",
    `core.hooksPath=${hooksDir}`,
    "core.pager=cat",
    "core.editor=:",
    "core.askPass=",
    "core.sshCommand=",
    "core.gitProxy=",
    "core.alternateRefsCommand=",
    "core.untrackedCache=false",
    "core.useBuiltinFSMonitor=false",
    "credential.helper=",
    "diff.external=",
    "protocol.allow=never",
    "submodule.recurse=false",
    "gc.auto=0",
    "maintenance.auto=false",
    "gpg.program=",
    "sequence.editor=:",
    // Owned by the sandbox account on Windows: allowed, as nothing above can run anything.
    "safe.directory=*",
  ];
  return settings.flatMap((s) => ["-c", s]);
}

/** The environment hardened git runs with: no user or system config, nothing of the daemon's own. */
export function hardenedGitEnv(paths: { config: string; home: string }): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? process.env.Path ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: paths.config,
    GIT_CONFIG_SYSTEM: paths.config,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    HOME: paths.home,
    XDG_CONFIG_HOME: paths.home,
  };
  for (const k of ["SYSTEMROOT", "SystemRoot", "windir"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/** A worktree of the repository, as `git worktree list` reports it. */
export interface GitWorktree {
  path: string;
  /** Short branch name, or null when the worktree has a detached HEAD. */
  branch: string | null;
  head: string;
  isMain: boolean;
  /** The worktree that contains the queried directory. */
  isCurrent: boolean;
  locked: boolean;
  prunable: boolean;
}

export interface GitBranch {
  name: string;
  isCurrent: boolean;
  /** Set when the branch is checked out in some worktree. */
  worktreePath: string | null;
  upstream: string | null;
  /** Unix seconds of the tip commit. */
  committedAt: number;
  subject: string;
}

export interface GitStatus {
  /** The directory that was asked about, echoed back unchanged. */
  cwd: string | null;
  isRepo: boolean;
  /** Top level of the worktree that contains `cwd`. */
  root?: string;
  /** Path of `cwd` inside `root`, with a trailing slash, or "" at the root. */
  prefix?: string;
  mainRoot?: string;
  isLinkedWorktree?: boolean;
  /** Short branch name, or null when HEAD is detached. */
  branch?: string | null;
  head?: string;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  /** Number of changed or untracked paths. */
  dirty?: number;
  worktrees?: GitWorktree[];
  branches?: GitBranch[];
  /** True when `git` is not installed on this machine (distinct from a folder not being a repo). */
  gitMissing?: boolean;
}

interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function git(cwd: string, args: string[], opts: { hardened?: boolean; timeoutMs?: number } = {}): Promise<RunResult> {
  try {
    let argv: string[];
    let env: Record<string, string | undefined>;
    const bin = findGitExecutable();
    if (!bin) return { ok: false, stdout: "", stderr: "git not found" };
    if (opts.hardened) {
      // By full path from the daemon's PATH or standard Git install, never a git.exe planted in the folder.
      const paths = hardenedPaths();
      argv = [bin, ...hardenedGitArgs(paths.hooks), "--no-optional-locks", ...args];
      env = hardenedGitEnv(paths);
    } else {
      argv = [bin, ...args];
      env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
    }
    const proc = Bun.spawn(argv, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      windowsHide: true,
      env,
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: code === 0, stdout, stderr };
  } catch (err) {
    // git missing, or cwd does not exist.
    return { ok: false, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Output of a git command that only reads a repository's history, run hardened
 * wherever it is (see the top of this file): nothing the repository's config
 * names is started, nothing is fetched and nothing asks. Null when it fails,
 * takes longer than `timeoutMs`, or git isn't installed.
 */
export async function readGitHistory(root: string, args: string[], timeoutMs: number): Promise<string | null> {
  const r = await git(root, args, { hardened: true, timeoutMs });
  return r.ok ? r.stdout : null;
}

async function gitOrThrow(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (!r.ok) throw new Error(cleanGitError(r.stderr) || `git ${args[0]} failed`);
  return r.stdout;
}

/** First meaningful line of git's stderr, without the `fatal:` / `error:` prefix. */
export function cleanGitError(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("hint:"));
  const line = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? "";
  return line.replace(/^(fatal|error):\s*/, "");
}

/** Git prints forward slashes everywhere; hand back the platform's own form. */
function nativePath(p: string): string {
  return normalize(p.trim()).replace(/[\\/]+$/, "") || p.trim();
}

function samePath(a: string, b: string): boolean {
  const na = nativePath(a);
  const nb = nativePath(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function parseWorktreeList(porcelain: string, currentRoot: string): GitWorktree[] {
  const out: GitWorktree[] = [];
  for (const block of porcelain.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) continue;
    let path = "";
    let head = "";
    let branch: string | null = null;
    let locked = false;
    let prunable = false;
    let bare = false;
    for (const line of lines) {
      if (line.startsWith("worktree ")) path = nativePath(line.slice(9));
      else if (line.startsWith("HEAD ")) head = line.slice(5, 12);
      else if (line.startsWith("branch ")) branch = line.slice(7).replace(/^refs\/heads\//, "");
      else if (line === "bare") bare = true;
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
    }
    if (!path || bare) continue;
    out.push({
      path,
      branch,
      head,
      isMain: out.length === 0,
      isCurrent: samePath(path, currentRoot),
      locked,
      prunable,
    });
  }
  return out;
}

const SEP = "\u001f";

export function parseBranches(raw: string, currentBranch: string | null): GitBranch[] {
  const out: GitBranch[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name = "", date = "0", upstream = "", wt = "", ...rest] = line.split(SEP);
    if (!name) continue;
    out.push({
      name,
      isCurrent: name === currentBranch,
      worktreePath: wt ? nativePath(wt) : null,
      upstream: upstream || null,
      committedAt: Number(date) || 0,
      subject: rest.join(SEP),
    });
  }
  return out;
}

/** Everything the branch switcher needs, in one call. Never throws. */
export async function gitStatus(cwd: string | null, resolvedCwd: string): Promise<GitStatus> {
  const notRepo: GitStatus = { cwd, isRepo: false };
  if (!findGitExecutable()) return { cwd, isRepo: false, gitMissing: true };
  if (!existsSync(resolvedCwd)) return notRepo;
  if (isSandboxWritable(resolvedCwd)) return sandboxedGitStatus(cwd, resolvedCwd);

  const top = await git(resolvedCwd, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  if (!top.ok) return notRepo;
  const [rootLine = "", prefixLine = ""] = top.stdout.split(/\r?\n/);
  const root = nativePath(rootLine);
  if (!root) return notRepo;
  if (isSandboxWritable(root, { orHolds: true })) return sandboxedGitStatus(cwd, resolvedCwd);

  const [status, worktrees, refs] = await Promise.all([
    git(root, ["status", "--porcelain=v2", "--branch"]),
    git(root, ["worktree", "list", "--porcelain"]),
    git(root, [
      "for-each-ref",
      "--sort=-committerdate",
      `--format=%(refname:short)${SEP}%(committerdate:unix)${SEP}%(upstream:short)${SEP}%(worktreepath)${SEP}%(contents:subject)`,
      "refs/heads",
    ]),
  ]);

  let branch: string | null = null;
  let head = "";
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let dirty = 0;
  for (const line of status.stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice(13);
      // "(initial)" in a repository with no commits yet.
      head = oid.startsWith("(") ? "" : oid.slice(0, 7);
    }
    else if (line.startsWith("# branch.head ")) {
      const h = line.slice(14);
      branch = h === "(detached)" ? null : h;
    } else if (line.startsWith("# branch.upstream ")) upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (!line.startsWith("#")) dirty++;
  }

  const wts = worktrees.ok ? parseWorktreeList(worktrees.stdout, root) : [];
  const main = wts.find((w) => w.isMain);
  return {
    cwd,
    isRepo: true,
    root,
    prefix: prefixLine.trim(),
    mainRoot: main?.path ?? root,
    isLinkedWorktree: main ? !samePath(main.path, root) : false,
    branch,
    head,
    upstream,
    ahead,
    behind,
    dirty,
    worktrees: wts,
    branches: refs.ok ? parseBranches(refs.stdout, branch) : [],
  };
}

/**
 * gitStatus in a folder a sandbox can write: hardened git, and only commands
 * that leave the working tree alone (see the top of this file). No dirty count.
 */
async function sandboxedGitStatus(cwd: string | null, resolvedCwd: string): Promise<GitStatus> {
  const notRepo: GitStatus = { cwd, isRepo: false };
  const run = (dir: string, args: string[]) => git(dir, args, { hardened: true });
  const top = await run(resolvedCwd, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  if (!top.ok) return notRepo;
  const [rootLine = "", prefixLine = ""] = top.stdout.split(/\r?\n/);
  const root = nativePath(rootLine);
  if (!root) return notRepo;
  const [sym, oid, worktrees, refs] = await Promise.all([
    run(root, ["symbolic-ref", "-q", "--short", "HEAD"]),
    run(root, ["rev-parse", "-q", "--verify", "HEAD"]),
    run(root, ["worktree", "list", "--porcelain"]),
    run(root, [
      "for-each-ref",
      "--sort=-committerdate",
      `--format=%(refname:short)${SEP}%(committerdate:unix)${SEP}%(upstream:short)${SEP}%(worktreepath)${SEP}%(contents:subject)`,
      "refs/heads",
    ]),
  ]);
  const branch = sym.ok && sym.stdout.trim() ? sym.stdout.trim() : null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  if (branch) {
    const track = await run(root, ["for-each-ref", `--format=%(upstream:short)${SEP}%(upstream:track,nobracket)`, `refs/heads/${branch}`]);
    const [up = "", tr = ""] = track.stdout.trim().split(SEP);
    upstream = up || null;
    ahead = Number(/ahead (\d+)/.exec(tr)?.[1] ?? 0);
    behind = Number(/behind (\d+)/.exec(tr)?.[1] ?? 0);
  }
  const wts = worktrees.ok ? parseWorktreeList(worktrees.stdout, root) : [];
  const main = wts.find((w) => w.isMain);
  return {
    cwd,
    isRepo: true,
    root,
    prefix: prefixLine.trim(),
    mainRoot: main?.path ?? root,
    isLinkedWorktree: main ? !samePath(main.path, root) : false,
    branch,
    head: oid.ok ? oid.stdout.trim().slice(0, 7) : "",
    upstream,
    ahead,
    behind,
    worktrees: wts,
    branches: refs.ok ? parseBranches(refs.stdout, branch) : [],
  };
}

/** Refuses a command that changes the checkout where a sandbox can write (see the top of this file). */
function refuseSandboxWritable(...dirs: string[]): void {
  if (dirs.some((d) => isSandboxWritable(d))) throw new Error(SANDBOX_GIT_REFUSAL);
}

async function assertBranchName(cwd: string, name: string): Promise<string> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Branch name is empty");
  const r = await git(cwd, ["check-ref-format", "--branch", trimmed]);
  if (!r.ok) throw new Error(`“${trimmed}” is not a valid branch name`);
  return trimmed;
}

async function branchExists(cwd: string, name: string): Promise<boolean> {
  return (await git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`])).ok;
}

/** Folder-safe form of a branch name: `feat/login` becomes `feat-login`. */
export function branchSlug(name: string): string {
  return (
    name
      .trim()
      .replace(/[\\/:*?"<>|\s]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .replace(/-{2,}/g, "-") || "worktree"
  );
}

/**
 * Where a new worktree goes when no path is given: a `<repo>.worktrees` folder
 * beside the main checkout, so worktrees never land inside the repository.
 */
export function defaultWorktreePath(mainRoot: string, branch: string): string {
  const parent = dirname(mainRoot);
  const base = join(parent, `${basename(mainRoot)}.worktrees`, branchSlug(branch));
  let candidate = base;
  for (let n = 2; existsSync(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

async function repoRoot(cwd: string): Promise<string> {
  if (!existsSync(cwd)) throw new Error(`Folder not found: ${cwd}`);
  refuseSandboxWritable(cwd);
  const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!r.ok) throw new Error("Not a git repository");
  const root = nativePath(r.stdout);
  if (isSandboxWritable(root, { orHolds: true })) throw new Error(SANDBOX_GIT_REFUSAL);
  return root;
}

/** Check out an existing branch in place. */
export async function gitSwitch(cwd: string, branch: string): Promise<void> {
  const root = await repoRoot(cwd);
  await gitOrThrow(root, ["switch", "--no-guess", branch]);
}

/** Create a branch and check it out in place. */
export async function gitCreateBranch(cwd: string, branch: string, base?: string | null): Promise<string> {
  const root = await repoRoot(cwd);
  const name = await assertBranchName(root, branch);
  if (await branchExists(root, name)) throw new Error(`Branch “${name}” already exists`);
  await gitOrThrow(root, ["switch", "-c", name, ...(base ? [base] : [])]);
  return name;
}

/**
 * Add a worktree for `branch`. An existing branch that is not checked out
 * anywhere is reused; otherwise a new branch is cut from `base` (or HEAD).
 */
export async function gitCreateWorktree(opts: {
  cwd: string;
  branch: string;
  base?: string | null;
  path?: string | null;
}): Promise<{ path: string; branch: string; created: boolean }> {
  const root = await repoRoot(opts.cwd);
  const name = await assertBranchName(root, opts.branch);
  const list = parseWorktreeList(await gitOrThrow(root, ["worktree", "list", "--porcelain"]), root);
  const mainRoot = list.find((w) => w.isMain)?.path ?? root;

  const holder = list.find((w) => w.branch === name);
  if (holder) throw new Error(`“${name}” is already checked out at ${holder.path}`);

  let target = opts.path?.trim()
    ? isAbsolute(opts.path.trim())
      ? opts.path.trim()
      : resolve(root, opts.path.trim())
    : defaultWorktreePath(mainRoot, name);
  target = nativePath(target);
  if (existsSync(target)) throw new Error(`Folder already exists: ${target}`);

  const exists = await branchExists(root, name);
  const args = exists
    ? ["worktree", "add", target, name]
    : ["worktree", "add", "-b", name, target, ...(opts.base ? [opts.base] : [])];
  await gitOrThrow(root, args);
  return { path: target, branch: name, created: !exists };
}

/** Remove a linked worktree. The main checkout is never removed. */
export async function gitRemoveWorktree(cwd: string, path: string, force = false): Promise<void> {
  const root = await repoRoot(cwd);
  const list = parseWorktreeList(await gitOrThrow(root, ["worktree", "list", "--porcelain"]), root);
  const wt = list.find((w) => samePath(w.path, path));
  if (!wt) throw new Error(`Not a worktree of this repository: ${path}`);
  if (wt.isMain) throw new Error("The main worktree can't be removed");
  if (wt.locked) throw new Error("Worktree is locked");
  // Run from the main checkout so removing the worktree we stand in still works.
  const main = list.find((w) => w.isMain)?.path ?? root;
  await gitOrThrow(main, ["worktree", "remove", ...(force ? ["--force"] : []), wt.path]);
}
