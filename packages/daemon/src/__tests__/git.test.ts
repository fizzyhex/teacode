import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchSlug,
  cleanGitError,
  gitCreateBranch,
  gitCreateWorktree,
  gitRemoveWorktree,
  gitStatus,
  gitSwitch,
} from "../git/git.ts";

function run(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
}

describe("git switcher", () => {
  let root: string;
  let repo: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "teacode-git-")));
    repo = join(root, "proj");
    await mkdir(join(repo, "src"), { recursive: true });
    run(repo, "init", "-q", "-b", "main");
    run(repo, "config", "user.email", "t@example.com");
    run(repo, "config", "user.name", "T");
    run(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "src", "a.txt"), "a");
    run(repo, "add", ".");
    run(repo, "commit", "-q", "-m", "first");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("reports non-repos without throwing", async () => {
    const s = await gitStatus(root, root);
    expect(s.isRepo).toBe(false);
    expect((await gitStatus("nope", join(root, "missing"))).isRepo).toBe(false);
  });

  test("status from a subfolder: branch, prefix, dirty count, worktrees", async () => {
    await writeFile(join(repo, "src", "b.txt"), "b");
    const s = await gitStatus("x", join(repo, "src"));
    expect(s.isRepo).toBe(true);
    expect(s.cwd).toBe("x");
    expect(s.branch).toBe("main");
    expect(s.prefix).toBe("src/");
    expect(s.dirty).toBe(1);
    expect(s.head?.length).toBe(7);
    expect(s.isLinkedWorktree).toBe(false);
    expect(s.worktrees?.length).toBe(1);
    expect(s.worktrees?.[0]?.isCurrent).toBe(true);
    expect(s.branches?.map((b) => b.name)).toEqual(["main"]);
    expect(s.branches?.[0]?.subject).toBe("first");
  });

  test("creates and switches branches in place", async () => {
    await gitCreateBranch(repo, "feat/one");
    expect((await gitStatus(repo, repo)).branch).toBe("feat/one");
    await gitSwitch(repo, "main");
    expect((await gitStatus(repo, repo)).branch).toBe("main");
    await expect(gitCreateBranch(repo, "feat/one")).rejects.toThrow("already exists");
    await expect(gitCreateBranch(repo, "bad..name")).rejects.toThrow("not a valid branch name");
  });

  test("creates a worktree beside the repo, then removes it", async () => {
    const wt = await gitCreateWorktree({ cwd: repo, branch: "agent/task-1" });
    expect(wt.created).toBe(true);
    expect(wt.path).toBe(join(root, "proj.worktrees", "agent-task-1"));
    expect(existsSync(join(wt.path, "src", "a.txt"))).toBe(true);

    const inWt = await gitStatus(wt.path, wt.path);
    expect(inWt.branch).toBe("agent/task-1");
    expect(inWt.isLinkedWorktree).toBe(true);
    expect(inWt.worktrees?.length).toBe(2);
    expect(inWt.branches?.find((b) => b.name === "main")?.worktreePath).toBe(repo);

    await expect(gitCreateWorktree({ cwd: repo, branch: "main" })).rejects.toThrow("already checked out");
    await gitRemoveWorktree(repo, wt.path);
    expect(existsSync(wt.path)).toBe(false);
    await expect(gitRemoveWorktree(repo, repo)).rejects.toThrow("main worktree");
  });

  test("reuses an existing branch for a new worktree", async () => {
    run(repo, "branch", "existing");
    const wt = await gitCreateWorktree({ cwd: repo, branch: "existing" });
    expect(wt.created).toBe(false);
    expect((await gitStatus(wt.path, wt.path)).branch).toBe("existing");
  });

  test("helpers", () => {
    expect(branchSlug("feat/login page")).toBe("feat-login-page");
    expect(cleanGitError("hint: x\nfatal: bad thing\n")).toBe("bad thing");
  });
});
