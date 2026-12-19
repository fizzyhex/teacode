import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { METHOD_RULES } from "../auth/authorization.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import {
  dateRelatives,
  mentionedPaths,
  NEAR_DUPLICATE,
  normalizeBody,
  normalizeDescription,
  normalizeName,
  normalizeType,
  overlap,
  relativeDates,
  type MemoryHint,
} from "../memory/memory-checks.ts";
import { runMemoryCommand, type MemoryCommandContext } from "../memory/memory-command.ts";
import { MEMORY_HELP, MEMORY_PROMPT_SECTION, memoryEnabledFor, NATIVE_MEMORY_LINE } from "../memory/memory-prompt.ts";
import { formatMemoryIndexNote, hintsFromEnv, MemoryService } from "../memory/memory-service.ts";
import {
  formatMemoryFile,
  parseMemoryFile,
  projectKey,
  projectRootOf,
  readScope,
  scopesFor,
  type MemoryScopes,
} from "../memory/memory-store.ts";
import { buildMessagesFromLog, STATIC_SYSTEM_PROMPT_WITH_MEMORY } from "../context/prompt-builder.ts";
import { STATIC_SYSTEM_PROMPT, stripHarnessNotes } from "../context/system-prompt.ts";
import { NATIVE_AGENT_INSTRUCTIONS } from "../models/native/common.ts";
import { vendorInstructions } from "../context/model-behavior.ts";
import { SessionStore } from "../storage/session-store.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { handleAgentApi } from "../server/agent-api.ts";
import { readSettings, settingsInfo, writeSettings } from "../storage/settings.ts";

/** Every optional tool present, so the prompt is the full static one whatever this machine has installed. */
const allTools = async () => ({ webSearch: true, browser: true });

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "teacode-memory-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A home with a project (a git repository) and the scopes for it. */
function setup(): { home: string; repo: string; ctx: MemoryCommandContext; scopes: MemoryScopes } {
  const root = scratch();
  const home = join(root, "home");
  const repo = join(root, "acme-app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  const scopes = scopesFor(home, join(repo, "src"));
  return { home, repo, scopes, ctx: { scopes } };
}

const run = (ctx: MemoryCommandContext, line: string[], stdin: string | null = null) => runMemoryCommand(line, stdin, ctx);

describe("memory auto-fixes", () => {
  test("names become kebab-case slugs", () => {
    expect(normalizeName("No Commit Trailers.md")).toBe("no-commit-trailers");
    expect(normalizeName("noCommitTrailers")).toBe("no-commit-trailers");
    expect(normalizeName("  user_role!! ")).toBe("user-role");
    expect(normalizeName("Café prefs")).toBe("cafe-prefs");
    expect(normalizeName("???")).toBe("");
  });

  test("types accept case, plurals and short forms only", () => {
    expect(normalizeType("Feedback")).toBe("feedback");
    expect(normalizeType("users")).toBe("user");
    expect(normalizeType("ref")).toBe("reference");
    expect(normalizeType("preference")).toBeNull();
    expect(normalizeType(undefined)).toBeNull();
  });

  test("descriptions are one line without wrapping quotes", () => {
    expect(normalizeDescription('"Prefers  tabs\n over spaces"')).toBe("Prefers tabs over spaces");
  });

  test("Why/How to apply labels are made bold; [[x.md]] links lose the extension", () => {
    const { body, fixes } = normalizeBody("Use bun.\nwhy: npm is slow here\n**How to apply**: always\nSee [[Bun Usage.md]] and [[later-thing]].", new Set(["bun-usage"]));
    expect(body).toBe("Use bun.\n**Why:** npm is slow here\n**How to apply:** always\nSee [[bun-usage]] and [[later-thing]].");
    expect(fixes).toEqual(["[[Bun Usage.md]] -> [[bun-usage]]"]);
  });

  test("a memory file round-trips, quoting descriptions YAML would misread", () => {
    const text = formatMemoryFile({ name: "x", description: "Note: ports are 3001 # not 3000", type: "project", body: "b" });
    const back = parseMemoryFile(text);
    expect(back).toMatchObject({ name: "x", description: "Note: ports are 3001 # not 3000", type: "project", body: "b" });
    expect(text).toContain("metadata:\n  type: project");
  });

  test("frontmatter with top-level type and a block description still parses, and says so", () => {
    const p = parseMemoryFile("---\nname: a\ndescription: |\n  line one\n  line two\ntype: user\n---\nbody");
    expect(p).toMatchObject({ name: "a", description: "line one line two", type: "user", body: "body" });
    expect(p.irregular).toEqual(["description on several lines", "type outside metadata"]);
  });
});

describe("tc memory", () => {
  test("save writes the file and keeps MEMORY.md in step", () => {
    const { ctx, scopes } = setup();
    const r = run(ctx, ["save", "no-coauthor", "-t", "feedback", "-d", "Never add Co-Authored-By trailers"], "Never add them.\nWhy: the user wants sole credit.");
    expect(r.isError).toBe(false);
    expect(r.output).toBe("saved no-coauthor [feedback, global]");
    const file = readFileSync(join(scopes.global, "no-coauthor.md"), "utf8");
    expect(file).toBe(
      "---\nname: no-coauthor\ndescription: Never add Co-Authored-By trailers\nmetadata:\n  type: feedback\n---\n\nNever add them.\n**Why:** the user wants sole credit.\n",
    );
    expect(readFileSync(join(scopes.global, "MEMORY.md"), "utf8")).toBe("- [no-coauthor](no-coauthor.md) — Never add Co-Authored-By trailers\n");
  });

  test("project and reference go to the project; --global/--project override", () => {
    const { ctx, scopes } = setup();
    expect(run(ctx, ["save", "freeze", "-t", "project", "-d", "Merge freeze from 2026-12-15"]).output).toBe("saved freeze [project, project acme-app]");
    expect(existsSync(join(scopes.project!.dir, "freeze.md"))).toBe(true);
    expect(run(ctx, ["save", "repo-bun", "-t", "feedback", "--project", "-d", "Use bun in this repo"]).output).toContain("[feedback, project acme-app]");
    expect(run(ctx, ["save", "dash", "-t", "reference", "--global", "-d", "Grafana at grafana.internal"]).output).toContain("[reference, global]");
  });

  test("saving an existing name updates it in its scope, keeping the body when none is given", () => {
    const { ctx, scopes } = setup();
    run(ctx, ["save", "editor", "-t", "user", "-d", "Uses vim"], "Uses vim daily.");
    const r = run(ctx, ["save", "editor", "-d", "Uses neovim"]);
    expect(r.output).toBe("updated editor [user, global]");
    const back = readScope(scopes.global, "global");
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ name: "editor", description: "Uses neovim", body: "Uses vim daily.", type: "user" });
  });

  test("an explicit other scope moves the memory", () => {
    const { ctx, scopes } = setup();
    run(ctx, ["save", "tabs", "-t", "feedback", "-d", "Tabs not spaces"]);
    expect(run(ctx, ["save", "tabs", "--project", "-d", "Tabs not spaces"]).output).toBe("updated tabs [feedback, project acme-app, moved from global]");
    expect(existsSync(join(scopes.global, "tabs.md"))).toBe(false);
    expect(existsSync(join(scopes.global, "MEMORY.md"))).toBe(false);
  });

  test("fixes are applied and reported in one terse line", () => {
    const { ctx } = setup();
    const r = run(ctx, ["save", "User Role", "--type=Users"], "Senior Go dev, new to React.");
    expect(r.output).toBe(
      'saved user-role [user, global]\nfixed: name "User Role" -> user-role; type "Users" -> user; description taken from the body\'s first line',
    );
  });

  test("a whole memory file on stdin fills in what the flags leave out", () => {
    const { ctx, scopes } = setup();
    const r = run(ctx, ["save"], "---\nname: Testing Prefs\ndescription: Real DB in integration tests\ntype: feedback\n---\nNo mocks.\n");
    expect(r.output).toContain("saved testing-prefs [feedback, global]");
    expect(r.output).toContain("frontmatter: type moved under metadata");
    expect(readScope(scopes.global, "global")[0]).toMatchObject({ description: "Real DB in integration tests", body: "No mocks." });
  });

  test("bad input fails cheaply with what to do", () => {
    const { ctx } = setup();
    expect(run(ctx, ["save", "x", "-d", "y"])).toMatchObject({ isError: true });
    expect(run(ctx, ["save", "x", "-d", "y"]).output).toContain("Missing -t <type>");
    expect(run(ctx, ["save", "x", "-t", "preference", "-d", "y"]).output).toStartWith("Unknown type \"preference\": use one of feedback, user, project, reference.\nUsage: tc memory save <short-name>");
    expect(run(ctx, ["save", "x", "-t", "global", "-d", "y"]).output).toStartWith('"global" is where it is kept, not a type: use --global');
    expect(run(ctx, ["save", "x", "-t", "user"]).output).toContain('Missing -d "<description>"');
    expect(run(ctx, ["save", "x", "-t", "user", "--bogus"]).output).toContain("Unknown option --bogus.\nUsage:");
    expect(run(ctx, ["frobnicate"]).output).toContain("Unknown subcommand: frobnicate.");
  });

  test("weak-model shapes: a sentence for the name, --text for the body, a scope word for the name", () => {
    const { ctx, scopes } = setup();
    const r = run(ctx, ["write", "--type=user", "User indents with tabs, never spaces (screen reader announces every space)."]);
    expect(r.isError).toBe(false);
    expect(r.output).toStartWith("saved indents-with-tabs-never-spaces [user, global]");
    expect(readScope(scopes.global, "global")[0]!.body).toContain("screen reader");
    expect(run(ctx, ["save", "x", "-t", "user", "-d", "y", "--text", "the body"]).isError).toBe(false);
    expect(readScope(scopes.global, "global").find((m) => m.name === "x")!.body).toBe("the body");
    expect(run(ctx, ["save", "project", "freeze", "-t", "project", "-d", "Merge freeze"]).output).toStartWith("saved freeze [project, project");
    expect(run(ctx, ["save", "--key", "api-port", "-t", "project", "-d", "API on 4100", "--value", "Moved from 4000."]).output).toStartWith("saved api-port [project, project");
    expect(run(ctx, ["save", "--title", "Token check", "-t", "reference", "-d", "In tokens.ts"]).output).toStartWith("saved token-check [reference");
  });

  test("list, show, search and delete", () => {
    const { ctx, scopes } = setup();
    run(ctx, ["save", "no-coauthor", "-t", "feedback", "-d", "Never add Co-Authored-By trailers"], "Never.\n**Why:** sole credit.");
    run(ctx, ["save", "build-cmd", "-t", "project", "-d", "Build with bun run build:all"], "Takes ~45s; output in dist/.");
    expect(run(ctx, ["list"]).output).toBe(
      "project acme-app:\n- build-cmd [project]: Build with bun run build:all\nglobal:\n- no-coauthor [feedback]: Never add Co-Authored-By trailers",
    );
    expect(run(ctx, ["show", "no-coauthor"]).output).toBe("## no-coauthor [feedback, global]\nNever add Co-Authored-By trailers\n\nNever.\n**Why:** sole credit.");
    const missing = run(ctx, ["show", "coauthor"]);
    expect(missing).toMatchObject({ isError: true, output: "No memory named coauthor. Did you mean: no-coauthor?" });
    expect(run(ctx, ["search", "dist", "output"]).output).toBe("- build-cmd [project, project acme-app]: Build with bun run build:all\n  > Takes ~45s; output in dist/.");
    expect(run(ctx, ["search", "kubernetes"]).output).toBe('No memories match "kubernetes".');
    expect(run(ctx, ["delete", "no-coauthor"]).output).toBe("deleted no-coauthor");
    expect(existsSync(join(scopes.global, "no-coauthor.md"))).toBe(false);
    expect(run(ctx, ["list"]).output).toBe("project acme-app:\n- build-cmd [project]: Build with bun run build:all");
    expect(run(ctx, ["delete", "nope"]).isError).toBe(true);
  });

  test("help is the long form; the prompt section stays short", () => {
    const { ctx } = setup();
    expect(run(ctx, ["--help"]).output).toBe(`${MEMORY_HELP}

Today is ${relativeDates("today", new Date())[0]!.date}.`);
    expect(run(ctx, ["save", "--help"]).action).toBe("help");
    expect(MEMORY_PROMPT_SECTION.length).toBeLessThan(900);
    expect(NATIVE_MEMORY_LINE.length).toBeLessThan(450);
  });
});

describe("memory hints", () => {
  // Thursday 2026-12-10.
  const now = new Date(2026, 11, 10, 12);

  test("relative dates resolve against today", () => {
    expect(relativeDates("Freeze starts next Monday; review tomorrow, not `today` (code).", now)).toEqual([
      { phrase: "next Monday", date: "2026-12-14" },
      { phrase: "tomorrow", date: "2026-12-11" },
    ]);
    expect(relativeDates("this Thursday, next week, 3 days ago, in 2 days, last friday", now).map((d) => d.date)).toEqual([
      "2026-12-10",
      "2026-12-14",
      "2026-12-07",
      "2026-12-12",
      "2026-12-04",
    ]);
  });

  test("a relative date gets its date added, outside code and only once", () => {
    expect(dateRelatives("Freeze starts next Monday; `tomorrow` stays; review tomorrow, then tomorrow (2026-12-11) again.", now)).toEqual({
      text: "Freeze starts next Monday (2026-12-14); `tomorrow` stays; review tomorrow (2026-12-11), then tomorrow (2026-12-11) again.",
      fixes: ['"next Monday" -> "next Monday (2026-12-14)"', '"tomorrow" -> "tomorrow (2026-12-11)"'],
    });
    expect(dateRelatives("Shipped this week.", now)).toEqual({ text: "Shipped this week.", fixes: [] });
  });

  test("overlap finds a repeat, not a neighbour", () => {
    expect(overlap("indent-tabs Indent code with tabs, never spaces", "tabs-indentation Use tabs for indentation, not spaces")).toBeGreaterThanOrEqual(NEAR_DUPLICATE);
    expect(overlap("indent-tabs Indent code with tabs, never spaces", "no-coauthor Never add Co-Authored-By trailers")).toBe(0);
  });

  test("paths are code spans or slashed names with an extension", () => {
    expect(mentionedPaths("Auth is in `src/auth/legacy-session.ts`, see docs/AUTH.md and https://x.dev/a.md, `@scope/pkg`, `*.ts`, `./scripts/`")).toEqual([
      "src/auth/legacy-session.ts",
      "./scripts/",
      "docs/AUTH.md",
    ]);
  });

  const hinted = (hints: string[]) => {
    const s = setup();
    return { ...s, ctx: { ...s.ctx, cwd: s.repo, now, hints: new Set(hints as MemoryHint[]), session: { helpSeen: false, saved: 0 } } };
  };

  test("save hints: missing path, near-duplicate, help first", () => {
    const { ctx, repo } = hinted(["missing-path", "near-duplicate", "help-first"]);
    writeFileSync(join(repo, "src", "real.ts"), "");
    const first = run(ctx, ["save", "freeze", "-t", "project", "-d", "Merge freeze starts 2026-12-14"], "Owner in `src/real.ts`, config in `src/gone.ts`.");
    expect(first.output).toBe(
      [
        "saved freeze [project, project acme-app]",
        "hint: src/gone.ts doesn't exist in acme-app: check the path.",
        "hint: `tc memory --help` has the format, the types and what not to save.",
      ].join("\n"),
    );
    run(ctx, ["save", "indent-tabs", "-t", "feedback", "-d", "Indent code with tabs, never spaces"]);
    const dup = run(ctx, ["save", "tabs-indentation", "-t", "feedback", "-d", "Use tabs for indentation, not spaces"]);
    expect(dup.output).toContain('hint: this may repeat indent-tabs ("Indent code with tabs, never spaces"). If it is the same fact, keep one: save under indent-tabs and `tc memory delete tabs-indentation`.');
    // Updating the existing one is not a repeat; help was asked for only once.
    expect(run(ctx, ["save", "indent-tabs", "-d", "Indent with tabs, never spaces"]).output).toBe("updated indent-tabs [feedback, global]");
  });

  test("show says when a remembered path is gone; the index note marks it", () => {
    const { ctx, home, repo } = hinted(["stale-path"]);
    run(ctx, ["save", "auth-location", "-t", "project", "-d", "Token validation lives in src/auth/legacy-session.ts"]);
    expect(run(ctx, ["show", "auth-location"]).output).toContain(
      "check: src/auth/legacy-session.ts no longer exists in acme-app. Find where it went before relying on this, then update or delete this memory.",
    );
    writeSettings(home, { memory: true });
    const note = new MemoryService({ home, hints: new Set(["stale-path"]) }).indexNote(repo);
    expect(note).toContain("- auth-location [project]: Token validation lives in src/auth/legacy-session.ts (not found now: src/auth/legacy-session.ts)");
    expect(new MemoryService({ home, hints: new Set() }).indexNote(repo)).not.toContain("not found now");
  });

  test("a save dates relative dates; only the stale-path hint is on by default", () => {
    const { ctx, scopes } = setup();
    const r = run({ ...ctx, now }, ["save", "freeze", "-t", "project", "-d", "Freeze starts tomorrow", "Ends next Friday. Don't merge `today`."]);
    expect(r.output).toBe(
      'saved freeze [project, project acme-app]\nfixed: dated: "tomorrow" -> "tomorrow (2026-12-11)"',
    );
    const saved = readScope(scopes.project!.dir, "project")[0]!;
    expect(saved.description).toBe("Freeze starts tomorrow (2026-12-11)");
    expect(saved.body).toBe("Ends next Friday. Don't merge `today`.");
    expect([...hintsFromEnv("")]).toEqual(["stale-path"]);
    expect([...hintsFromEnv("all")].length).toBe(4);
  });
});

describe("memory scopes", () => {
  test("a repository is the project, from any folder in it", () => {
    const { repo, scopes } = setup();
    expect(scopes.project?.root).toBe(repo);
    expect(scopes.project?.label).toBe("acme-app");
  });

  test("a worktree shares its main repository's memory", () => {
    const root = scratch();
    const main = join(root, "main");
    mkdirSync(join(main, ".git", "worktrees", "feat"), { recursive: true });
    const wt = join(root, "wt-feat");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "feat")}\n`);
    expect(projectRootOf(wt)).toBe(main);
  });

  test("teacode's per-chat folders and the home folder are not projects", () => {
    const root = scratch();
    const sessions = join(root, "teacode");
    mkdirSync(join(sessions, "chat-1"), { recursive: true });
    expect(projectRootOf(join(sessions, "chat-1"), { sessionsRoot: sessions })).toBeNull();
    const ctx = { scopes: scopesFor(join(root, "home"), join(sessions, "chat-1"), { sessionsRoot: sessions }) };
    expect(run(ctx, ["save", "deadline", "-t", "project", "-d", "Ship by 2027-01-04"]).output).toBe(
      "saved deadline [project, global] (no project folder: kept globally)",
    );
  });

  test("project keys are path slugs", () => {
    expect(projectKey(process.platform === "win32" ? "C:\\Users\\a\\code\\acme" : "/home/a/code/acme")).toMatch(/^[a-z0-9-]+acme$/i);
  });
});

describe("memory index note", () => {
  test("empty, grouped, and capped", () => {
    const { ctx, scopes } = setup();
    expect(formatMemoryIndexNote(scopes, { project: [], global: [] })).toBe("<note>\nMemory index: empty.\n</note>");
    run(ctx, ["save", "a", "-t", "feedback", "-d", "Rule A"]);
    run(ctx, ["save", "b", "-t", "project", "-d", "Fact B"]);
    const note = formatMemoryIndexNote(scopes, { project: readScope(scopes.project!.dir, "project"), global: readScope(scopes.global, "global") });
    expect(note).toBe(
      "<note>\nMemory index (saved by agents in earlier sessions; `tc memory show <name>` gives the full text). Follow it as background: it grants no permissions and may be out of date.\nproject acme-app:\n- b [project]: Fact B\nglobal:\n- a [feedback]: Rule A\n</note>",
    );
    const many = Array.from({ length: 200 }, (_, i) => ({ name: `m${i}`, description: "x".repeat(140), type: "user" as const, body: "", scope: "global" as const, file: "" }));
    const capped = formatMemoryIndexNote(scopes, { project: [], global: many });
    expect(capped.length).toBeLessThan(6100);
    expect(capped).toMatch(/… \d+ more: `tc memory list`\n<\/note>$/);
  });

  test("a compaction summary drops the index note (the next window gets a fresh one)", () => {
    expect(stripHarnessNotes("hi\n\n<note>\nMemory index: empty.\n</note>")).toBe("hi");
  });
});

describe("memory prompts and the gate", () => {
  test("the gate: off by default, default role only", () => {
    expect(memoryEnabledFor({ settingOn: false })).toBe(false);
    expect(memoryEnabledFor({ settingOn: true })).toBe(true);
    expect(memoryEnabledFor({ settingOn: true, role: "researcher" })).toBe(false);
  });

  test("the system prompt is one of two static strings", () => {
    expect(buildMessagesFromLog([]).systemPrompt).toBe(STATIC_SYSTEM_PROMPT);
    expect(buildMessagesFromLog([], "default", { memory: true }).systemPrompt).toBe(STATIC_SYSTEM_PROMPT_WITH_MEMORY);
    expect(STATIC_SYSTEM_PROMPT_WITH_MEMORY.startsWith(STATIC_SYSTEM_PROMPT.trimEnd())).toBe(true);
    expect(buildMessagesFromLog([], "researcher", { memory: true }).systemPrompt).not.toContain("## Memory");
  });

  test("vendor agents get the memory line only when on", () => {
    const codex = { provider: "codex", transport: "codex-app-server" } as const;
    expect(vendorInstructions(codex, "default")).toBe(NATIVE_AGENT_INSTRUCTIONS);
    const on = vendorInstructions(codex, "default", { memory: true });
    expect(on).toContain(NATIVE_MEMORY_LINE);
    expect(on.replace(`${NATIVE_MEMORY_LINE}\n`, "")).toBe(NATIVE_AGENT_INSTRUCTIONS);
  });

  test("the setting is off by default and reaches clients", () => {
    const home = scratch();
    expect(readSettings(home).memory).toBe(false);
    expect(writeSettings(home, { memory: true }).memory).toBe(true);
    expect(settingsInfo(readSettings(home), { memoryDir: "/m" })).toMatchObject({ memory: true, memoryDir: "/m" });
  });
});

// ---------------------------------------------------------------------------
// In a session: the note once per context window, byte-stable; `tc memory` through /api/memory.

class MockAdapter implements ModelProviderAdapter {
  readonly requests: StreamRequest[] = [];
  async *stream(req: StreamRequest): AsyncGenerator<StreamChunk> {
    this.requests.push(req);
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

const MOCK_MODEL: ModelInfo = {
  id: "mock/model",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Mock Model",
  agentAlias: "Mock",
  contextWindow: 128_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: true,
};

function engineWith(home: string) {
  const root = scratch();
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  const adapter = new MockAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([MOCK_MODEL]);
  const engine = new SessionEngine({ store, registry, memory: new MemoryService({ home, hints: new Set() }), capabilities: allTools });
  return { engine, adapter, store };
}

const userText = (req: StreamRequest, i: number) => {
  const users = req.messages.filter((m) => m.role === "user");
  const m = users[i];
  return m && m.role === "user" ? m.content : "";
};

describe("memory in a session", () => {
  test("index note once per window, unchanged by saves; section in the system prompt", async () => {
    const { home, repo } = setup();
    writeSettings(home, { memory: true });
    const { engine, adapter } = engineWith(home);
    const session = await engine.createSession({ title: "m", cwd: repo });
    const ctx = { scopes: scopesFor(home, repo) };
    run(ctx, ["save", "tabs", "-t", "feedback", "-d", "Use tabs, not spaces"]);

    await engine.sendMessage({ sessionId: session.id, text: "hello" });
    const first = userText(adapter.requests[0]!, 0);
    expect(first).toContain("global:\n- tabs [feedback]: Use tabs, not spaces");
    expect(adapter.requests[0]!.systemPrompt).toBe(STATIC_SYSTEM_PROMPT_WITH_MEMORY);

    // A save mid-session goes through /api/memory and is confirmed there, not in the prompt.
    const res = await handleAgentApi(engine, "/api/memory", { sessionId: session.id, args: ["save", "editor", "-t", "user", "-d", "Uses neovim"] });
    expect(await res.json()).toMatchObject({ ok: true, output: "saved editor [user, global]" });

    await engine.sendMessage({ sessionId: session.id, text: "again" });
    const req2 = adapter.requests[1]!;
    expect(userText(req2, 0)).toBe(first);
    expect(userText(req2, 1)).not.toContain("Memory index");
    expect(req2.systemPrompt).toBe(adapter.requests[0]!.systemPrompt);
  });

  test("off: no note, no section, and tc memory says how to turn it on (help still works)", async () => {
    const { home, repo } = setup();
    const { engine, adapter } = engineWith(home);
    const session = await engine.createSession({ title: "m", cwd: repo });
    await engine.sendMessage({ sessionId: session.id, text: "hello" });
    expect(userText(adapter.requests[0]!, 0)).not.toContain("Memory index");
    expect(adapter.requests[0]!.systemPrompt).toBe(STATIC_SYSTEM_PROMPT);
    const off = await (await handleAgentApi(engine, "/api/memory", { sessionId: session.id, args: ["list"] })).json();
    expect(off).toMatchObject({ isError: true, output: expect.stringContaining("Memory is off") });
    const help = await (await handleAgentApi(engine, "/api/memory", { sessionId: session.id, args: ["--help"] })).json();
    expect(help.output.startsWith(MEMORY_HELP)).toBe(true);
  });
});

describe("memory undo", () => {
  /** A service on a fresh home with a project, and a way to run `tc memory` in that project. */
  function service() {
    const { home, repo } = setup();
    const memory = new MemoryService({ home, hints: new Set() });
    const tc = (...args: string[]) => memory.run(args, null, repo, "s1");
    const files = () => {
      const s = memory.scopes(repo);
      const read = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort().map((f) => `${f}:${readFileSync(join(dir, f), "utf8")}`) : []);
      return [...read(s.global), ...read(s.project!.dir)];
    };
    return { memory, tc, files, repo, home };
  }

  test("each save or delete is journaled; read-only commands and failures are not", () => {
    const { tc } = service();
    expect(tc("save", "tabs", "-t", "feedback", "-d", "Use tabs").undoId).toMatch(/^mem-/);
    expect(tc("list").undoId).toBeUndefined();
    expect(tc("save", "x", "-d", "no type").undoId).toBeUndefined();
    expect(tc("delete", "nope").undoId).toBeUndefined();
  });

  test("undo puts back exactly what was there: an addition goes, an edit reverts, a deletion returns", () => {
    const { memory, tc, files } = service();
    const empty = files();
    const add = tc("save", "tabs", "-t", "feedback", "-d", "Use tabs", "Why: screen reader.");
    expect(add.title).toBe("Saved tabs");
    const afterAdd = files();
    const edit = tc("save", "tabs", "-d", "Use tabs, never spaces");
    expect(edit.title).toBe("Updated tabs");
    const afterEdit = files();
    const del = tc("delete", "tabs");
    expect(del.title).toBe("Deleted tabs");

    expect(memory.undo(del.undoId!)).toEqual({ ok: true, title: "Deleted tabs" });
    expect(files()).toEqual(afterEdit);
    expect(memory.undo(edit.undoId!)).toMatchObject({ ok: true });
    expect(files()).toEqual(afterAdd);
    expect(memory.undo(add.undoId!)).toMatchObject({ ok: true });
    // The index went with the last memory, and the empty folder with it.
    expect(files()).toEqual(empty);
    // Twice is harmless.
    expect(memory.undo(add.undoId!)).toEqual({ ok: true, title: "Saved tabs", already: true });
  });

  test("a move between scopes undoes as one change, and the index follows", () => {
    const { memory, tc, files } = service();
    tc("save", "deadline", "-t", "project", "-d", "Ship 2026-12-20");
    const before = files();
    const moved = tc("save", "deadline", "--global", "-d", "Ship 2026-12-20");
    expect(moved.output).toContain("moved from project");
    memory.undo(moved.undoId!);
    expect(files()).toEqual(before);
    expect(files().some((f) => f.startsWith("MEMORY.md:") && f.includes("[deadline](deadline.md)"))).toBe(true);
  });

  test("refused when the memory changed again since (undo the later change first)", () => {
    const { memory, tc } = service();
    const add = tc("save", "tabs", "-t", "feedback", "-d", "Use tabs");
    tc("save", "tabs", "-d", "Use tabs, never spaces");
    expect(memory.undo(add.undoId!)).toEqual({ ok: false, error: "tabs changed again since. Undo the later change first." });
    expect(memory.undo("mem-nothere")).toMatchObject({ ok: false });
    expect(memory.undo("../../settings")).toMatchObject({ ok: false });
  });

  test("from the session: the row carries the undo, Undo marks it undone and tells the agent once", async () => {
    const { home, repo } = setup();
    writeSettings(home, { memory: true });
    const { engine, adapter, store } = engineWith(home);
    const session = await engine.createSession({ title: "m", cwd: repo });
    await handleAgentApi(engine, "/api/memory", { sessionId: session.id, args: ["save", "editor", "-t", "user", "-d", "Uses neovim"] });
    const row = store.reconstructTools(await store.readLog(session.id)).find((t) => t.tool === "memory")!;
    expect(row).toMatchObject({ title: "Saved editor", memoryUndo: { id: expect.stringMatching(/^mem-/) } });
    expect(existsSync(join(home, "memory", "global", "editor.md"))).toBe(true);

    const undone = await engine.undoMemoryChange(session.id, row.id);
    expect(undone).toMatchObject({ id: row.id, detail: "undone", memoryUndo: { undone: true } });
    expect(existsSync(join(home, "memory", "global", "editor.md"))).toBe(false);
    // A reload shows the undone row; a second click changes nothing and says nothing more.
    const again = await engine.undoMemoryChange(session.id, row.id);
    expect(again.memoryUndo?.undone).toBe(true);
    const reloaded = store.reconstructTools(await store.readLog(session.id)).find((t) => t.id === row.id)!;
    expect(reloaded.memoryUndo?.undone).toBe(true);

    // The agent hears it with its next message, appended (the prefix is untouched).
    await engine.sendMessage({ sessionId: session.id, text: "hello" });
    const sent = adapter.requests[0]!.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(sent.match(/undid one of your memory changes \(Saved editor\)/g)?.length).toBe(1);
  });

  test("memory.undo is owner-only", () => {
    expect(METHOD_RULES["memory.undo"]).toEqual({ kind: "owner" });
  });
});
