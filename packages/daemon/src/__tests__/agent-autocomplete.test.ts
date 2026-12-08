import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentCommand, DaemonEvent } from "@teacode/protocol";
import { PromptSuggestions } from "../engine/prompt-suggestions.ts";
import { ClaudeCodeAdapter, claudeModelsFromRows } from "../models/native/claude-code.ts";
import {
  acpCommands,
  ALWAYS_KEPT,
  AgentCommandCatalog,
  boundCatalog,
  CLAUDE_COMMAND_DENYLIST,
  claudeCommands,
  leadingSlashCommand,
  MAX_CATALOG_BYTES,
  MAX_COMMANDS,
} from "../models/native/command-catalog.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import type { StreamChunk, StreamRequest } from "../models/types.ts";
import { getProviderSpec } from "../providers/catalog.ts";

const tmp = mkdtempSync(join(tmpdir(), "teacode-autocomplete-"));
afterAll(async () => {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(tmp, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      await Bun.sleep(100);
    }
  }
});

describe("slash command catalog", () => {
  test("Claude's descriptors become typeable rows; hidden, terminal-only and untypeable ones are dropped", () => {
    expect(
      claudeCommands([
        { name: "review", description: "Review\n a PR", argumentHint: "[pr]" },
        { name: "/simplify", description: "Simplify" },
        { name: "exit", description: "Quit", isTerminalOnly: true },
        { name: "secret", description: "x", isHidden: true },
        { name: "craft:explain (MCP)", description: "has a space" },
        { name: "plugin:skill", description: "A plugin skill" },
        { name: "review", description: "duplicate" },
        "bare-name",
        42,
      ]),
    ).toEqual([
      { name: "review", description: "Review a PR", argumentHint: "[pr]" },
      { name: "simplify", description: "Simplify" },
      { name: "plugin:skill", description: "A plugin skill" },
      { name: "bare-name", description: "" },
    ]);
    expect(claudeCommands(undefined)).toEqual([]);
  });

  test("Claude built-ins teacode has no use for, or does itself, are left out; skills and custom commands stay", () => {
    const names = claudeCommands([
      ...["clear", "Config", "/theme", "vim", "login", "doctor", "terminal-setup", "statusline", "resume"],
      ...["memory", "permissions", "hooks", "agents", "model", "mcp", "compact", "exit", "quit"],
      ...["review", "init", "my-command", "frontend:design", "mcp:tool"],
    ]).map((c) => c.name);
    expect(names).toEqual(["review", "init", "my-command", "frontend:design", "mcp:tool"]);
    for (const name of ["mcp", "compact", "clear", "model", "resume"]) expect(CLAUDE_COMMAND_DENYLIST.has(name)).toBe(true);
    // Only Claude's catalog: ACP agents' own /model and the like are theirs.
    expect(acpCommands([{ name: "model", description: "x" }]).map((c) => c.name)).toEqual(["model"]);
  });

  test("ACP available_commands_update rows carry the input hint", () => {
    expect(acpCommands([{ name: "plan", description: "Make a plan", input: { hint: "goal" } }, { description: "no name" }])).toEqual([
      { name: "plan", description: "Make a plan", argumentHint: "goal" },
    ]);
  });

  test("the catalog is bounded like Orca's: count, then bytes past the first rows", () => {
    const many = Array.from({ length: 5000 }, (_, i): AgentCommand => ({ name: `cmd-${i}`, description: "short" }));
    const byCount = boundCatalog(many);
    expect(byCount).toHaveLength(MAX_COMMANDS);
    expect(byCount[0]!.name).toBe("cmd-0");

    const fat = Array.from({ length: 900 }, (_, i): AgentCommand => ({ name: `fat-${i}`, description: "x".repeat(2000) }));
    const byBytes = boundCatalog(fat);
    // The first rows always stay, even past the byte budget...
    expect(byBytes.length).toBeGreaterThanOrEqual(ALWAYS_KEPT);
    expect(byBytes.length).toBeLessThan(900);
    // ...and nothing is added once over it.
    const fatRows = Array.from({ length: 900 }, (_, i) => ({ name: `f-${i}`, description: "y".repeat(5000) }));
    const capped = boundCatalog(fatRows);
    expect(capped).toHaveLength(ALWAYS_KEPT);
    expect(JSON.stringify(boundCatalog(many.slice(0, 600))).length).toBeLessThan(MAX_CATALOG_BYTES);
    // Normalizing bounds each description too.
    expect(claudeCommands([{ name: "long", description: "z".repeat(5000) }])[0]!.description.length).toBeLessThanOrEqual(400);
  });

  test("the catalog announces changes only", () => {
    const catalog = new AgentCommandCatalog();
    const heard: string[] = [];
    catalog.onChange((p, c) => heard.push(`${p}:${c.length}`));
    catalog.set("claude-code", [{ name: "review", description: "" }]);
    catalog.set("claude-code", [{ name: "review", description: "" }]);
    catalog.set("opencode", []);
    expect(heard).toEqual(["claude-code:1", "opencode:0"]);
    expect(catalog.has("claude-code", "REVIEW")).toBe(true);
    expect(leadingSlashCommand("  /review 12", (n) => catalog.has("claude-code", n))).toBe("review");
    expect(leadingSlashCommand("/nope", (n) => catalog.has("claude-code", n))).toBeNull();
    expect(leadingSlashCommand("see /review", (n) => catalog.has("claude-code", n))).toBeNull();
  });
});

describe("prompt suggestions", () => {
  test("agents predict only while someone watches; a new message takes the guess back", () => {
    const events: DaemonEvent[] = [];
    const wanted: Array<[string, boolean]> = [];
    const s = new PromptSuggestions(
      (e) => events.push(e),
      (id, w) => wanted.push([id, w]),
    );
    expect(s.watch("conn-a", "s1", true)).toBeNull();
    s.watch("conn-b", "s1", true);
    expect(wanted).toEqual([["s1", true]]);
    s.offer("s1", "run the tests");
    expect(s.watch("conn-c", "s1", true)).toBe("run the tests");
    s.watch("conn-a", "s1", false);
    s.unwatchAll("conn-b");
    expect(wanted).toEqual([["s1", true]]);
    s.unwatchAll("conn-c");
    expect(wanted).toEqual([
      ["s1", true],
      ["s1", false],
    ]);
    s.clear("s1");
    s.clear("s1");
    expect(events).toEqual([
      { type: "prompt.suggestion", sessionId: "s1", suggestion: "run the tests" },
      { type: "prompt.suggestion", sessionId: "s1", suggestion: null },
    ]);
  });
});

let mockClaude: string | undefined;
function mockClaudeBinary(): string {
  if (mockClaude) return mockClaude;
  const fixture = resolve(import.meta.dir, "fixtures/mock-claude-code.ts");
  if (process.platform !== "win32") {
    const path = join(tmp, "mock-claude");
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
    chmodSync(path, 0o755);
    return (mockClaude = path);
  }
  const exe = join(tmp, "mock-claude.exe");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", fixture, "--outfile", exe]);
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  return (mockClaude = exe);
}

describe("Claude Code: commands, slash passthrough and prompt suggestions", () => {
  const spec = getProviderSpec("claude-code")!;
  const request = (content: string): StreamRequest => ({
    sessionKey: "sess",
    sessionId: "sess",
    model: claudeModelsFromRows(spec, [])[0]!,
    systemPrompt: "",
    messages: [
      { role: "user", content: "earlier" },
      { role: "assistant", content: "ok" },
      { role: "user", content },
    ],
    tools: [],
    reasoning: "medium",
    cwd: tmp,
  });
  const run = async (adapter: ClaudeCodeAdapter, content: string) => {
    let text = "";
    for await (const c of adapter.stream(request(content)) as AsyncIterable<StreamChunk>) {
      if (c.type === "error") throw new Error(c.message);
      if (c.type === "text_delta") text += c.delta;
    }
    return text;
  };

  test("the session's handshake fills the catalog; /review goes as typed; suggestions follow watchers", async () => {
    const catalog = new AgentCommandCatalog();
    const adapter = new ClaudeCodeAdapter(
      spec,
      { binaryFor: () => mockClaudeBinary() },
      new PermissionBroker(),
      new NativeSessionBindings(join(tmp, "bindings.json")),
      catalog,
    );
    const suggestions: string[] = [];
    adapter.onSuggestion((s) => suggestions.push(`${s.sessionId}:${s.suggestion}`));
    try {
      // Nobody watches yet: the process starts with suggestions paused.
      expect(await run(adapter, "SUGGEST please")).toContain("cwd");
      await Bun.sleep(200);
      expect(catalog.get("claude-code").map((c) => c.name)).toEqual(["review", "simplify"]);
      expect(suggestions).toEqual([]);

      adapter.setSuggestionsWanted("sess", true);
      await run(adapter, "SUGGEST again");
      await Bun.sleep(200);
      expect(suggestions).toEqual(["sess:run the tests"]);

      // A known command is sent bare (no prior conversation wrapped around it).
      expect(await run(adapter, "/review 42")).toBe("SLASH:/review 42");
    } finally {
      adapter.shutdown();
    }
  }, 60_000);
});
