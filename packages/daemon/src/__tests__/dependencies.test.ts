import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findGitExecutable, resolveBashExecutable } from "../tools/shell.ts";
import { missingGitDetector } from "../tips/detectors.ts";
import { detectWebSearchAvailability } from "../dependencies/dependencies.ts";
import { STATIC_SYSTEM_PROMPT, systemPromptFor } from "../context/system-prompt.ts";
import { buildToolDefinitions } from "../context/prompt-builder.ts";
import { readSettings, settingsInfo, writeSettings } from "../storage/settings.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("necessary dependency detectors (Git / bash)", () => {
  test("finds per-user Git for Windows under %LOCALAPPDATA%\\Programs\\Git", () => {
    const perUserBash = join("C:\\Users\\alex\\AppData\\Local", "Programs", "Git", "usr", "bin", "bash.exe");
    const perUserGit = join("C:\\Users\\alex\\AppData\\Local", "Programs", "Git", "cmd", "git.exe");

    const shell = resolveBashExecutable({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alex\\AppData\\Local" },
      exists: (p) => p === perUserBash,
      which: () => null,
    });
    expect(shell.kind).toBe("bash");
    expect(shell.binary).toBe(perUserBash);

    const gitBin = findGitExecutable({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alex\\AppData\\Local" },
      exists: (p) => p === perUserGit,
      which: () => null,
    });
    expect(gitBin).toBe(perUserGit);
  });

  test("falls back to cmd.exe when no bash or WSL exists on Windows", () => {
    const shell = resolveBashExecutable({
      platform: "win32",
      env: {},
      exists: () => false,
      which: () => null,
    });
    expect(shell.kind).toBe("cmd");
    expect(shell.binary).toBe("cmd.exe");
  });

  test("missingGitDetector surfaces a winget install tip on Windows when Git is absent", async () => {
    const missing = missingGitDetector({
      platform: "win32",
      findGit: () => null,
      whichWinget: () => "C:\\Windows\\System32\\winget.exe",
    });
    const tips = await missing.detect();
    expect(tips).toHaveLength(1);
    expect(tips[0]!.title).toContain("Git for Windows");

    const present = missingGitDetector({
      platform: "win32",
      findGit: () => "C:\\Program Files\\Git\\cmd\\git.exe",
      whichWinget: () => "C:\\Windows\\System32\\winget.exe",
    });
    expect(await present.detect()).toHaveLength(0);
  });
});

describe("web search availability & prompt gating", () => {
  test("detectWebSearchAvailability distinguishes unconfigured, SearXNG, peer, donsetch, and none", () => {
    const noneAvail = detectWebSearchAvailability(undefined, { which: () => null, env: {} });
    expect(noneAvail.available).toBe(false);
    expect(noneAvail.activeBackend).toBe("none");

    const searxng = detectWebSearchAvailability(
      { backend: "auto", searxngUrl: "http://127.0.0.1:8888" },
      { which: () => null, env: {} },
    );
    expect(searxng.available).toBe(true);
    expect(searxng.activeBackend).toBe("searxng");

    const peer = detectWebSearchAvailability(
      { backend: "auto", peerId: "dev-peer-1" },
      { which: () => null, env: {} },
    );
    expect(peer.available).toBe(true);
    expect(peer.activeBackend).toBe("peer");

    const donsetch = detectWebSearchAvailability(
      { backend: "auto" },
      { which: (c) => (c === "donsetch" ? "/usr/bin/donsetch" : null), env: {} },
    );
    expect(donsetch.available).toBe(true);
    expect(donsetch.activeBackend).toBe("donsetch");

    const disabled = detectWebSearchAvailability(
      { backend: "none", searxngUrl: "http://127.0.0.1:8888" },
      { which: () => "/usr/bin/donsetch", env: {} },
    );
    expect(disabled.available).toBe(false);
    expect(disabled.activeBackend).toBe("none");
  });

  test("never advertises unavailable web_search, browser, or bash (when cmd.exe) to the agent", () => {
    expect(systemPromptFor("default")).toBe(STATIC_SYSTEM_PROMPT);

    const noSearch = systemPromptFor("default", undefined, undefined, { webSearch: false });
    expect(noSearch).not.toContain("`tc web_search");
    expect(noSearch).toContain("`tc web_fetch");

    const noBrowser = systemPromptFor("default", undefined, undefined, { browser: false });
    expect(noBrowser).not.toContain("`tc browser");

    const cmdOnly = systemPromptFor("default", undefined, undefined, { shellKind: "cmd" });
    expect(cmdOnly).toContain("Windows `cmd.exe`");
    expect(cmdOnly).not.toContain("Agents have `bash`");

    const cmdTools = buildToolDefinitions({ shellKind: "cmd" });
    expect(cmdTools[0]!.description).toContain("Windows cmd.exe");
    expect(cmdTools[0]!.description).not.toContain("Run a bash command");
  });

  test("sandboxTools defaults to off and persists when opted in", () => {
    const home = makeTempDir("tc-dep-settings-");
    expect(readSettings(home).sandboxTools).toBeUndefined();
    expect(settingsInfo(readSettings(home)).sandboxTools).toBeUndefined();

    writeSettings(home, { sandboxTools: { toolchain: true, python: true } });
    const reread = readSettings(home);
    expect(reread.sandboxTools).toEqual({ toolchain: true, python: true });
    expect(settingsInfo(reread).sandboxTools).toEqual({ toolchain: true, python: true });
  });
});
