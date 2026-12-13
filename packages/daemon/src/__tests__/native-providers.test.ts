import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DaemonEvent } from "@teacode/protocol";
import { AgyAcpClient, AgyAcpProviderAdapter } from "../models/agy-acp.ts";
import { AcpAgent, AcpProviderAdapter, applyToolUpdate, modelsFromControls, parseSessionControls, planMarkdown } from "../models/native/acp.ts";
import { ClaudeCodeAdapter, claudeModelsFromRows, claudeSignedIn, claudeToolCard, claudeUsageLimits } from "../models/native/claude-code.ts";
import { CodexAppServerAdapter, codexItemCard, codexModelsFromRows, codexUsageLimits } from "../models/native/codex.ts";
import { ChunkQueue, NATIVE_AGENT_INSTRUCTIONS, NATIVE_AGENT_INSTRUCTIONS_WITH_MEMORY, NativeSessionBindings, isInterruptRejection, promptForTurn, reasoningFromVendor, sameCwd } from "../models/native/common.ts";
import { vendorInstructions } from "../context/model-behavior.ts";
import { OPTIONAL_PROSE } from "../context/prose.ts";
import { NATIVE_MEMORY_LINE } from "../memory/memory-prompt.ts";
import { autoAllowOption, PermissionBroker, standardPermissionOptions, type VendorApprovalPlan } from "../models/native/permissions.ts";
import type { StreamChunk, StreamRequest } from "../models/types.ts";
import { currentPlatformKey, getProviderSpec, PROVIDER_CATALOG, type ProviderSpec } from "../providers/catalog.ts";
import { installForOrigin, installOrigin } from "../providers/installers.ts";
import { pickNewest, ProviderManager } from "../providers/manager.ts";
import { compareVersions, parseVersion } from "../providers/platform.ts";

const tmp = mkdtempSync(join(tmpdir(), "teacode-native-"));
// Killed mock CLIs (an .exe on Windows) can hold their files for a moment.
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

const spec = (id: string): ProviderSpec => getProviderSpec(id)!;

/** Runs a fixture as `<binary> ...args`: a .cmd launcher on Windows, a shell one elsewhere. */
function scriptLauncher(name: string, fixture: string): string {
  if (process.platform === "win32") {
    const path = join(tmp, `${name}.cmd`);
    writeFileSync(path, `@"${process.execPath}" "${fixture}" %*\r\n`);
    return path;
  }
  const path = join(tmp, name);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

let mockClaude: string | undefined;
/** The mock Claude Code CLI. Its argv carries newlines, which a .cmd can't pass: an .exe on Windows. */
function mockClaudeBinary(): string {
  if (mockClaude) return mockClaude;
  const fixture = resolve(import.meta.dir, "fixtures/mock-claude-code.ts");
  if (process.platform !== "win32") return (mockClaude = scriptLauncher("mock-claude", fixture));
  const exe = join(tmp, "mock-claude.exe");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", fixture, "--outfile", exe]);
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  return (mockClaude = exe);
}

describe("provider catalog", () => {
  test("ids, aliases and logos are unique and well-formed", () => {
    const ids = new Set<string>();
    const aliases = new Set<string>();
    for (const p of PROVIDER_CATALOG) {
      expect(ids.has(p.id)).toBe(false);
      expect(aliases.has(p.agentAlias.toLowerCase())).toBe(false);
      ids.add(p.id);
      aliases.add(p.agentAlias.toLowerCase());
      // Mentions only match [A-Za-z0-9_.-].
      expect(p.agentAlias).toMatch(/^[A-Za-z0-9_.-]+$/);
      expect(p.brandColor).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(p.binaries.length).toBeGreaterThan(0);
    }
    expect(PROVIDER_CATALOG.length).toBeGreaterThanOrEqual(20);
  });

  test("every provider has an installer for at least one platform", () => {
    for (const p of PROVIDER_CATALOG) expect(p.install.length).toBeGreaterThan(0);
  });

  test("platform key looks like os-arch", () => {
    expect(currentPlatformKey()).toMatch(/^(win32|darwin|linux)-(x64|arm64)$/);
  });
});

describe("one copy per CLI", () => {
  const win = process.platform === "win32";
  const npmBin = win ? String.raw`C:\Users\me\AppData\Roaming\npm` : "/usr/local/bin";
  const inNpm = win ? String.raw`C:\Users\me\AppData\Roaming\npm\codex.cmd` : `${npmBin}/codex`;

  test("classifies where a copy came from", () => {
    expect(installOrigin(inNpm, spec("codex"), npmBin)).toBe("npm");
    expect(installOrigin("/opt/homebrew/bin/codex", spec("codex"), npmBin)).toBe("Homebrew");
    expect(installOrigin(String.raw`C:\Users\me\scoop\shims\goose.exe`, spec("goose"))).toBe("Scoop");
    expect(installOrigin("/home/me/.local/bin/claude", spec("claude-code"), npmBin)).toBe("installer");
    // npm-only provider found somewhere unknown: TeaCode can't update it in place.
    expect(installOrigin("/srv/tools/copilot", spec("copilot"), npmBin)).toBe("its package manager");
  });

  test("updates use the method that made the copy", () => {
    expect(installForOrigin(spec("codex"), "npm")?.kind).toBe("npm");
    expect(installForOrigin(spec("claude-code"), "installer")?.kind).toBe("script");
    expect(installForOrigin(spec("codex"), "Homebrew")).toBeUndefined();
  });

  test("drives the newest copy, PATH order breaking ties", () => {
    expect(pickNewest([{ path: "a", version: "0.98.0" }, { path: "b", version: "0.121.0" }])?.path).toBe("b");
    expect(pickNewest([{ path: "a", version: "1.0.0" }, { path: "b", version: "1.0.0" }])?.path).toBe("a");
    expect(pickNewest([{ path: "a" }, { path: "b", version: "1.0.0" }])?.path).toBe("b");
    expect(pickNewest([])).toBeNull();
  });

  test("no provider installs into a private folder", () => {
    for (const p of PROVIDER_CATALOG) for (const i of p.install) expect(["npm", "script"]).toContain(i.kind);
  });
});

describe("versions", () => {
  test("parse and compare", () => {
    expect(parseVersion("codex-cli 0.121.3")).toBe("0.121.3");
    expect(parseVersion("2.1.337 (Claude Code)")).toBe("2.1.337");
    expect(compareVersions("0.120.0", "0.99.9")).toBe(1);
    expect(compareVersions("1.2", "1.2.0")).toBe(0);
    expect(compareVersions("1.2.0-beta", "1.2.1")).toBe(-1);
  });

  test("vendor effort names map onto TeaCode levels", () => {
    expect(reasoningFromVendor("minimal")).toBe("none");
    expect(reasoningFromVendor("medium")).toBe("medium");
    expect(reasoningFromVendor("xhigh")).toBe("xhigh");
    expect(reasoningFromVendor("banana")).toBeNull();
  });
});

describe("ACP mapping", () => {
  const controls = parseSessionControls({
    configOptions: [
      { id: "mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }] },
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "b",
        options: [{ group: "x", options: [{ value: "a", name: "Model A" }, { value: "b", name: "Model B", description: "fast" }] }],
      },
      { id: "effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
    ],
  });

  test("parses grouped model selects and effort", () => {
    expect(controls.modelSelect?.choices.map((c) => c.value)).toEqual(["a", "b"]);
    expect(controls.effortSelect?.id).toBe("effort");
  });

  test("current model first, effort levels carried", () => {
    const models = modelsFromControls(spec("gemini"), controls);
    expect(models.map((m) => m.id)).toEqual(["b", "a"]);
    expect(models[0]!.description).toBe("fast");
    expect(models[0]!.supportedReasoningLevels).toEqual(["low", "high"]);
    expect(models[0]!.defaultReasoning).toBe("high");
    expect(models[0]!.transport).toBe("acp");
  });

  test("falls back to a default row", () => {
    const models = modelsFromControls(spec("goose"), {});
    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("default");
    expect(models[0]!.supportsReasoning).toBe(false);
  });

  test("tool updates accumulate command, output and diffs", () => {
    let s = applyToolUpdate(undefined, { toolCallId: "1", title: "ls", kind: "execute", rawInput: { command: ["ls", "-la"] } }, "/w");
    expect(s.name).toBe("bash");
    expect(s.command).toBe("ls -la");
    s = applyToolUpdate(s, { status: "completed", rawOutput: { stdout: "out", exitCode: 0 } }, "/w");
    expect(s.status).toBe("completed");
    expect(s.output).toBe("out");
    expect(s.exitCode).toBe(0);
    const e = applyToolUpdate(undefined, { kind: "edit", content: [{ type: "diff", path: "f.ts", oldText: "a\n", newText: "a\nb\n" }] }, "/w");
    expect(e.name).toBe("edit");
    expect(e.diff?.addedLines).toBe(1);
    expect(e.diff?.removedLines).toBe(0);
    expect(e.path).toBe("f.ts");
  });

  test("plan markdown", () => {
    const p = planMarkdown([
      { content: "a", status: "completed" },
      { content: "b", status: "in_progress" },
      { content: "c" },
    ]);
    expect(p.text).toBe("- [x] a\n- [~] b\n- [ ] c");
    expect(p.done).toBe(1);
    expect(p.total).toBe(3);
  });
});

describe("Claude Code mapping", () => {
  test("default model first, effort levels mapped, disabled dropped", () => {
    const models = claudeModelsFromRows(spec("claude-code"), [
      { value: "default", resolvedModel: "claude-opus-5-5" },
      { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-5-5", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
      { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
      { value: "old", disabled: true },
    ]);
    expect(models.map((m) => m.id)).toEqual(["opus", "sonnet"]);
    expect(models[0]!.defaultReasoning).toBe("medium");
    expect(models[1]!.supportedReasoningLevels).toEqual(["low", "high"]);
  });

  test("sign-in detection", () => {
    expect(claudeSignedIn(undefined)).toBe(false);
    expect(claudeSignedIn({ apiKeySource: "none", tokenSource: "none" })).toBe(false);
    expect(claudeSignedIn({ subscriptionType: "max" })).toBe(true);
    expect(claudeSignedIn({ apiKeySource: "ANTHROPIC_API_KEY" })).toBe(true);
  });

  test("usage windows", () => {
    const limits = claudeUsageLimits({ unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1_800_000_000 } } });
    expect(limits).toHaveLength(1);
    expect(limits[0]!.label).toBe("Claude · 5-hour");
    expect(limits[0]!.remainingPercent).toBe(75);
    expect(limits[0]!.resetsAt).toBe(new Date(1_800_000_000_000).toISOString());
  });

  test("tool cards", () => {
    const edit = claudeToolCard("Edit", { file_path: "src/a.ts", old_string: "x", new_string: "x\ny" }, "/w");
    expect(edit.name).toBe("edit");
    expect(edit.path).toBe(resolve("/w", "src/a.ts"));
    expect(edit.diff?.addedLines).toBeGreaterThan(0);
    const todo = claudeToolCard("TodoWrite", { todos: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }] }, "/w");
    expect(todo.name).toBe("plan");
    expect(todo.title).toBe("Plan · 1/2 done");
    expect(claudeToolCard("mcp__github__list_prs", {}, "/w").title).toBe("github · list_prs");
  });
});

describe("Codex mapping", () => {
  test("models: default first, hidden dropped", () => {
    const models = codexModelsFromRows(spec("codex"), [
      { model: "gpt-a", displayName: "A", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { model: "gpt-b", displayName: "B", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
      { model: "gpt-hidden", hidden: true },
    ]);
    expect(models.map((m) => m.id)).toEqual(["gpt-b", "gpt-a"]);
    expect(models[0]!.defaultReasoning).toBe("high");
  });

  test("rate limits", () => {
    const limits = codexUsageLimits({ primary: { usedPercent: 40, windowDurationMins: 300 }, secondary: { usedPercent: 10, windowDurationMins: 10080 } });
    expect(limits.map((l) => [l.label, l.remainingPercent])).toEqual([
      ["Codex · 5-hour", 60],
      ["Codex · weekly", 90],
    ]);
  });

  test("item cards", () => {
    const cmd = codexItemCard({ type: "commandExecution", command: "cat x", status: "completed", exitCode: 2 }, "/w");
    expect(cmd?.status).toBe("failed");
    const read = codexItemCard({ type: "commandExecution", command: "cat a/b.ts", commandActions: [{ type: "read", path: "a/b.ts" }] }, "/w");
    expect(read?.name).toBe("read");
    const add = codexItemCard({ type: "fileChange", status: "completed", changes: [{ path: "n.ts", diff: "x\ny\n", kind: { type: "add" } }] }, "/w");
    expect(add?.diff?.addedLines).toBe(2);
    expect(codexItemCard({ type: "mcpToolCall", server: "teacode", tool: "bash" }, "/w")).toBeNull();
    expect(codexItemCard({ type: "agentMessage" }, "/w")).toBeNull();
  });
});

describe("prompt shaping", () => {
  test("fresh sessions get context and prior turns; resumed ones only the new message", () => {
    const messages = [
      { role: "user" as const, content: "hi" },
      { role: "assistant" as const, content: "hello" },
      { role: "user" as const, content: "next" },
    ];
    const fresh = promptForTurn(messages, { fresh: true, instructions: "RULES" });
    expect(fresh).toContain("<teacode_context>");
    expect(fresh).toContain("<prior_conversation>");
    expect(fresh.trimEnd().endsWith("next")).toBe(true);
    expect(promptForTurn(messages, { fresh: false, instructions: "RULES" })).toBe("next");
  });

  test("chunk queue drains in order and runs close hooks", async () => {
    const q = new ChunkQueue();
    let closed = false;
    q.onClose(() => (closed = true));
    q.push({ type: "text_delta", delta: "a" });
    setTimeout(() => {
      q.push({ type: "text_delta", delta: "b" });
      q.close();
    }, 5);
    const got: StreamChunk[] = [];
    for await (const c of q.drain()) got.push(c);
    expect(got.map((c) => (c.type === "text_delta" ? c.delta : ""))).toEqual(["a", "b"]);
    expect(closed).toBe(true);
  });
});

describe("permission broker", () => {
  const ask = (broker: PermissionBroker, kind = "execute", signal?: AbortSignal) =>
    broker.ask({ sessionId: "s", providerId: "p", title: "Run", kind, options: standardPermissionOptions({ allowAlways: true }) }, signal);

  test("relays, resolves and remembers always-allow", async () => {
    const broker = new PermissionBroker({ enabled: true });
    const events: DaemonEvent[] = [];
    broker.onEvent((e) => events.push(e));
    const first = ask(broker);
    const req = broker.pending("s")[0]!;
    expect(events[0]?.type).toBe("permission.requested");
    expect(() => broker.respond(req.requestId, "nope")).toThrow();
    broker.respond(req.requestId, "allow_always");
    expect(await first).toBe("allow_always");
    expect(events[1]?.type).toBe("permission.resolved");
    // Remembered: no new prompt.
    expect(await ask(broker)).toBe("allow_always");
    expect(broker.pending()).toHaveLength(0);
    // Different kind still asks.
    const other = ask(broker, "edit");
    expect(broker.pending()).toHaveLength(1);
    broker.cancelSession("s");
    expect(await other).toBeNull();
  });

  test("abort cancels", async () => {
    const broker = new PermissionBroker({ enabled: true });
    const ac = new AbortController();
    const p = ask(broker, "execute", ac.signal);
    ac.abort();
    expect(await p).toBeNull();
    expect(broker.pending()).toHaveLength(0);
  });

  test("approvals are off by default: every ask is allowed at once, silently", async () => {
    const broker = new PermissionBroker();
    const events: DaemonEvent[] = [];
    broker.onEvent((e) => events.push(e));
    expect(broker.approvalsEnabled).toBe(false);
    // A one-time allow, so the agent keeps no grant of its own once approvals come back on.
    expect(await ask(broker)).toBe("allow");
    expect(await ask(broker, "edit")).toBe("allow");
    expect(broker.pending()).toHaveLength(0);
    expect(events).toHaveLength(0);
    // Only an always-allow on offer: that one.
    const onlyAlways = await broker.ask({
      sessionId: "s",
      providerId: "p",
      title: "Run",
      options: [
        { optionId: "deny", name: "Deny", kind: "reject_once" },
        { optionId: "always", name: "Always", kind: "allow_always" },
      ],
    });
    expect(onlyAlways).toBe("always");
    // Nothing to allow with: cancelled, never a reject.
    expect(autoAllowOption([{ optionId: "deny", name: "Deny", kind: "reject_once" }])).toBeNull();
    // An already-stopped turn still gets nothing.
    const ac = new AbortController();
    ac.abort();
    expect(await ask(broker, "execute", ac.signal)).toBeNull();
  });

  test("turning approvals off allows what is waiting; turning them on applies to the next ask", async () => {
    const broker = new PermissionBroker({ enabled: true });
    const events: DaemonEvent[] = [];
    broker.onEvent((e) => events.push(e));
    const a = ask(broker, "execute");
    const b = ask(broker, "edit");
    expect(broker.pending()).toHaveLength(2);
    broker.setApprovalsEnabled(false);
    expect(await a).toBe("allow");
    expect(await b).toBe("allow");
    expect(broker.pending()).toHaveLength(0);
    expect(events.filter((e) => e.type === "permission.resolved")).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: "approvals.updated", enabled: false, mode: "unrestricted" });
    // No change, no event.
    broker.setApprovalsEnabled(false);
    expect(events.filter((e) => e.type === "approvals.updated")).toHaveLength(1);

    broker.setApprovalsEnabled(true);
    expect(events.at(-1)).toEqual({ type: "approvals.updated", enabled: true, mode: "manual" });
    const c = ask(broker, "execute");
    expect(broker.pending()).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("permission.requested");
    broker.respond(broker.pending()[0]!.requestId, "deny");
    expect(await c).toBe("deny");
  });

  test("Claude Code's options auto-allow once, without session-wide grants", () => {
    // The options claude-code.ts offers for can_use_tool: "allow" replies without updatedPermissions.
    const claude = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ];
    expect(autoAllowOption(claude)).toBe("allow");
  });
});

describe("ACP adapter end to end (mock agent)", () => {
  const fixture = resolve(import.meta.dir, "fixtures/mock-acp-agent.ts");
  const mockSpec: ProviderSpec = { ...spec("gemini"), id: "mock", displayName: "Mock", agentAlias: "Mock" };

  function harness(env?: Record<string, string>, approvals = true) {
    const agent = new AcpAgent(mockSpec, { binaryPath: process.execPath, args: [fixture], env });
    const broker = new PermissionBroker({ enabled: approvals });
    const bindings = new NativeSessionBindings(join(tmp, `bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, broker, bindings);
    return { agent, broker, adapter };
  }

  function request(modelId: string, reasoning: StreamRequest["reasoning"]): StreamRequest {
    return {
      sessionKey: "k",
      sessionId: "sess",
      model: modelsFromControls(mockSpec, {}).map((m) => ({ ...m, id: modelId }))[0]!,
      systemPrompt: "",
      messages: [{ role: "user", content: "do it" }],
      tools: [],
      reasoning,
      cwd: tmp,
    };
  }

  test("streams text, plan, approved tool, diff and usage", async () => {
    const { agent, broker, adapter } = harness();
    broker.onEvent((e) => {
      if (e.type === "permission.requested") broker.respond(e.request.requestId, "yes");
    });
    try {
      const chunks: StreamChunk[] = [];
      for await (const c of adapter.stream(request("mock-small", "high"))) chunks.push(c);
      const text = chunks.flatMap((c) => (c.type === "text_delta" ? [c.delta] : [])).join("");
      expect(text).toBe("model=mock-small effort=high");
      expect(chunks.some((c) => c.type === "thinking_delta")).toBe(true);
      const tools = chunks.filter((c): c is Extract<StreamChunk, { type: "external_tool_update" }> => c.type === "external_tool_update");
      expect(tools.some((t) => t.name === "plan" && t.title === "Plan · 1/2 done")).toBe(true);
      const bash = tools.filter((t) => t.id === "t1").at(-1)!;
      expect(bash.status).toBe("completed");
      expect(bash.command).toBe("ls -la");
      expect(bash.output).toBe("a.txt");
      const edit = tools.find((t) => t.id === "t2")!;
      expect(edit.name).toBe("edit");
      expect(edit.addedLines).toBe(1);
      const usage = chunks.find((c) => c.type === "usage");
      expect(usage && usage.type === "usage" ? usage.cacheStats?.cacheReadTokens : -1).toBe(30);
      expect(chunks.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    } finally {
      agent.stop();
    }
  }, 30_000);

  test("stock mode appends teacode's instructions to the agent's own system prompt where ACP lets it", async () => {
    const report = async (env: Record<string, string> | undefined, over: Partial<StreamRequest["model"]>, memory?: boolean) => {
      const { agent, adapter } = harness(env);
      try {
        const req = request("mock-large", "medium");
        const chunks: StreamChunk[] = [];
        const sent = { ...req, model: { ...req.model, ...over }, messages: [{ role: "user" as const, content: "REPORT_SYSTEM" }], ...(memory ? { memory } : {}) };
        for await (const c of adapter.stream(sent)) chunks.push(c);
        const text = chunks.flatMap((c) => (c.type === "text_delta" ? [c.delta] : [])).join("");
        return JSON.parse(text) as { systemPrompt: { mode: string; content: Array<{ type: string; text: string }> } | null; prompt: string };
      } finally {
        agent.stop();
      }
    };
    const stockText = vendorInstructions({ ...request("mock-large", "medium").model, stock: true, prose: true });
    // Offered: appended to the system prompt, nothing at the head of the first prompt.
    const appended = await report({ MOCK_ACP_SYSTEM_PROMPT: "1" }, { stock: true, prose: true });
    expect(appended.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: stockText }] });
    expect(appended.prompt).not.toContain("<teacode_context>");
    // Stock mode off: exactly as before (the first prompt carries the instructions).
    const off = await report({ MOCK_ACP_SYSTEM_PROMPT: "1" }, {});
    expect(off.systemPrompt).toBeNull();
    expect(off.prompt).toContain(`<teacode_context>\n${NATIVE_AGENT_INSTRUCTIONS}\n</teacode_context>`);
    // Not offered: the stock instructions go at the head of the first prompt.
    const fallback = await report(undefined, { stock: true, prose: true });
    expect(fallback.systemPrompt).toBeNull();
    expect(fallback.prompt).toContain(`<teacode_context>\n${stockText}\n</teacode_context>`);
    // Memory on: the line rides with the instructions however they are delivered.
    const memText = vendorInstructions({ ...request("mock-large", "medium").model, stock: true, prose: true }, "default", { memory: true });
    expect(memText).toContain(NATIVE_MEMORY_LINE);
    const memAppended = await report({ MOCK_ACP_SYSTEM_PROMPT: "1" }, { stock: true, prose: true }, true);
    expect(memAppended.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: memText }] });
    const memOff = await report({ MOCK_ACP_SYSTEM_PROMPT: "1" }, {}, true);
    expect(memOff.prompt).toContain(`<teacode_context>\n${NATIVE_AGENT_INSTRUCTIONS_WITH_MEMORY}\n</teacode_context>`);
  }, 30_000);

  test("rejected approval fails the tool", async () => {
    const { agent, broker, adapter } = harness();
    broker.onEvent((e) => {
      if (e.type === "permission.requested") broker.respond(e.request.requestId, "no");
    });
    try {
      const chunks: StreamChunk[] = [];
      for await (const c of adapter.stream(request("mock-large", "medium"))) chunks.push(c);
      const bash = chunks.filter((c) => c.type === "external_tool_update" && c.id === "t1").at(-1);
      expect(bash && bash.type === "external_tool_update" ? bash.status : "").toBe("failed");
    } finally {
      agent.stop();
    }
  }, 30_000);

  test("with approvals off, the agent's allow option is chosen without a card", async () => {
    const { agent, broker, adapter } = harness(undefined, false);
    const events: DaemonEvent[] = [];
    broker.onEvent((e) => events.push(e));
    try {
      const chunks: StreamChunk[] = [];
      for await (const c of adapter.stream(request("mock-large", "medium"))) chunks.push(c);
      const bash = chunks.filter((c) => c.type === "external_tool_update" && c.id === "t1").at(-1);
      expect(bash && bash.type === "external_tool_update" ? bash.status : "").toBe("completed");
      expect(events.filter((e) => e.type.startsWith("permission."))).toHaveLength(0);
    } finally {
      agent.stop();
    }
  }, 30_000);

  test("auth errors become a sign-in message", async () => {
    const { agent, adapter } = harness({ MOCK_ACP_AUTH: "1" });
    try {
      const chunks: StreamChunk[] = [];
      for await (const c of adapter.stream(request("mock-large", "medium"))) chunks.push(c);
      const err = chunks.find((c) => c.type === "error");
      expect(err && err.type === "error" ? err.message : "").toContain("sign in");
    } finally {
      agent.stop();
    }
  }, 30_000);
});

describe("Codex adapter approvals (mock app-server)", () => {
  const fixture = resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts");

  /** `codex app-server` is spawned as `<binary> app-server`: wrap the fixture in a launcher. */
  function launcher(): string {
    if (process.platform === "win32") {
      const path = join(tmp, "mock-codex.cmd");
      writeFileSync(path, `@"${process.execPath}" "${fixture}" %*\r\n`);
      return path;
    }
    const path = join(tmp, "mock-codex");
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
    chmodSync(path, 0o755);
    return path;
  }

  function request(): StreamRequest {
    return {
      sessionKey: "k",
      sessionId: "sess",
      model: { ...codexModelsFromRows(spec("codex"), [{ id: "default", displayName: "Default" }])[0]!, id: "default", supportsReasoning: false },
      systemPrompt: "",
      messages: [{ role: "user", content: "do it" }],
      tools: [],
      reasoning: "medium",
      cwd: tmp,
    };
  }

  async function turnReport(adapter: CodexAppServerAdapter) {
    let text = "";
    for await (const c of adapter.stream(request())) {
      if (c.type === "text_delta") text += c.delta;
      if (c.type === "error") throw new Error(c.message);
    }
    return JSON.parse(text) as {
      thread: { approvalPolicy: string; sandbox: string };
      turn: { approvalPolicy: string; sandboxPolicy: { type: string } };
      decision: string;
    };
  }

  test("off by default: full access, never asks; /approvals applies from the next turn", async () => {
    const bin = launcher();
    const broker = new PermissionBroker();
    const events: DaemonEvent[] = [];
    broker.onEvent((e) => {
      events.push(e);
      if (e.type === "permission.requested") broker.respond(e.request.requestId, "accept");
    });
    const bindings = new NativeSessionBindings(join(tmp, `codex-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, broker, bindings);
    try {
      const off = await turnReport(adapter);
      expect(off.thread).toEqual({ approvalPolicy: "never", sandbox: "danger-full-access" });
      expect(off.turn).toEqual({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
      expect(off.decision).toBe("none");
      expect(events).toHaveLength(0);

      // Same thread, next turn: turn-level overrides bring the prompts back.
      broker.setApprovalsEnabled(true);
      const on = await turnReport(adapter);
      expect(on.turn).toEqual({ approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite" } });
      expect(on.decision).toBe("accept");
      expect(events.some((e) => e.type === "permission.requested")).toBe(true);

      broker.setApprovalsEnabled(false);
      const offAgain = await turnReport(adapter);
      expect(offAgain.turn).toEqual({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    } finally {
      adapter.shutdown();
    }
  }, 30_000);
});

describe("a session's folder change reaches the vendor agent", () => {
  const folderA = join(tmp, "folder-a");
  const folderB = join(tmp, "folder-b");
  mkdirSync(folderA, { recursive: true });
  mkdirSync(folderB, { recursive: true });

  function request(providerId: string, cwd: string, messages: StreamRequest["messages"] = [{ role: "user", content: "do it" }]): StreamRequest {
    return {
      sessionKey: "k",
      sessionId: "sess",
      model: { ...codexModelsFromRows(spec("codex"), [{ id: "default", displayName: "Default" }])[0]!, id: "default", provider: providerId, supportsReasoning: false },
      systemPrompt: "",
      messages,
      tools: [],
      reasoning: "medium",
      cwd,
    };
  }

  async function run(adapter: { stream(req: StreamRequest): AsyncIterable<StreamChunk> }, req: StreamRequest) {
    const chunks: StreamChunk[] = [];
    for await (const c of adapter.stream(req)) {
      if (c.type === "error") throw new Error(c.message);
      chunks.push(c);
    }
    return chunks;
  }
  const text = (chunks: StreamChunk[]) => chunks.flatMap((c) => (c.type === "text_delta" ? [c.delta] : [])).join("");
  const thinking = (chunks: StreamChunk[]) => chunks.flatMap((c) => (c.type === "thinking_delta" ? [c.delta] : [])).join("");
  const history: StreamRequest["messages"] = [
    { role: "user", content: "first" },
    { role: "assistant", content: "done" },
    { role: "user", content: "again" },
  ];

  test("Claude Code: a live process is replaced by one in the new folder, seeded with the transcript", async () => {
    const bin = mockClaudeBinary();
    const configDir = join(tmp, "claude-config");
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const bindings = new NativeSessionBindings(join(tmp, `claude-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    type Report = { cwd: string; resume: string | null; pid: number; seeded: boolean };
    const report = async (cwd: string, messages = history) => JSON.parse(text(await run(adapter, request("claude-code", cwd, messages)))) as Report;
    try {
      const first = await report(folderA, [{ role: "user", content: "first" }]);
      expect(sameCwd(first.cwd, folderA)).toBe(true);
      const second = await report(folderA);
      expect(second.pid).toBe(first.pid);
      expect(second.seeded).toBe(false);

      const moved = await report(folderB);
      expect(sameCwd(moved.cwd, folderB)).toBe(true);
      expect(moved.pid).not.toBe(first.pid);
      // Claude's transcript lives under the old folder's project: start fresh with ours.
      expect(moved.resume).toBeNull();
      expect(moved.seeded).toBe(true);
      const vendorId = bindings.get("k:default", "claude-code")!.vendorSessionId;
      expect(sameCwd(bindings.get("k:default", "claude-code")!.cwd!, folderB)).toBe(true);

      // After a restart, the binding resumes in its own folder only.
      mkdirSync(join(configDir, "projects", "b"), { recursive: true });
      writeFileSync(join(configDir, "projects", "b", `${vendorId}.jsonl`), "");
      adapter.shutdown();
      const restarted = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
      try {
        const resumed = JSON.parse(text(await run(restarted, request("claude-code", folderB, history)))) as Report;
        expect(resumed.resume).toBe(vendorId);
        expect(resumed.seeded).toBe(false);
      } finally {
        restarted.shutdown();
      }
      const elsewhere = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
      try {
        const fresh = JSON.parse(text(await run(elsewhere, request("claude-code", folderA, history)))) as Report;
        expect(fresh.resume).toBeNull();
        expect(fresh.seeded).toBe(true);
      } finally {
        elsewhere.shutdown();
      }
    } finally {
      adapter.shutdown();
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    }
  }, 30_000);

  test("Claude Code: stock mode and prose change what is appended to its own prompt, from the next turn, without needless restarts", async () => {
    const bin = mockClaudeBinary();
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(tmp, "claude-config-behavior");
    const bindings = new NativeSessionBindings(join(tmp, `claude-behavior-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    type Report = { pid: number; appended: string | null };
    const base = request("claude-code", folderA);
    const report = async (over: Partial<StreamRequest["model"]>, memory?: boolean) =>
      JSON.parse(text(await run(adapter, { ...base, model: { ...base.model, ...over }, ...(memory ? { memory } : {}) }))) as Report;
    try {
      const off = await report({});
      expect(off.appended).toBe(NATIVE_AGENT_INSTRUCTIONS);
      expect((await report({})).pid).toBe(off.pid);

      const stock = await report({ stock: true, prose: true });
      expect(stock.pid).not.toBe(off.pid);
      expect(stock.appended).toBe(vendorInstructions({ ...base.model, stock: true, prose: true }));
      expect(stock.appended).not.toContain("tc ask");
      expect(stock.appended?.endsWith(OPTIONAL_PROSE)).toBe(true);
      // The same settings next turn: the same process, the same prompt.
      expect((await report({ stock: true, prose: true })).pid).toBe(stock.pid);

      // Memory on (the engine's gate said so): its line among teacode's tools, the prose still last.
      const memory = await report({ prose: true }, true);
      expect(memory.pid).not.toBe(stock.pid);
      expect(memory.appended).toBe(vendorInstructions({ ...base.model, prose: true }, base.role, { memory: true }));
      expect(memory.appended).toContain(NATIVE_MEMORY_LINE);
      expect(memory.appended?.endsWith(OPTIONAL_PROSE)).toBe(true);
      expect((await report({ prose: true }, true)).pid).toBe(memory.pid);
    } finally {
      adapter.shutdown();
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    }
  }, 60_000);

  test("Claude Code: after /clear (forget), the next turn starts a fresh session instead of resuming", async () => {
    const bin = mockClaudeBinary();
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(tmp, "claude-config-clear");
    const bindings = new NativeSessionBindings(join(tmp, `claude-clear-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    type Report = { cwd: string; resume: string | null; pid: number; seeded: boolean };
    const report = async (messages = history) => JSON.parse(text(await run(adapter, request("claude-code", folderA, messages)))) as Report;
    try {
      const first = await report([{ role: "user", content: "first" }]);
      const before = bindings.get("k:default", "claude-code")!.vendorSessionId;
      adapter.forget("k");
      expect(bindings.get("k:default", "claude-code")).toBeUndefined();
      // Only what follows the clear reaches the new session.
      const after = await report([{ role: "user", content: "after the clear" }]);
      expect(after.pid).not.toBe(first.pid);
      expect(after.resume).toBeNull();
      expect(after.seeded).toBe(false);
      expect(bindings.get("k:default", "claude-code")!.vendorSessionId).not.toBe(before);
    } finally {
      adapter.shutdown();
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    }
  }, 30_000);

  test("Claude Code: approval modes set --permission-mode and a teacode --settings file; the user's settings stay untouched", async () => {
    const bin = mockClaudeBinary();
    const configDir = join(tmp, "claude-config-approvals");
    mkdirSync(configDir, { recursive: true });
    const userSettings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://user.example" }, permissions: { defaultMode: "acceptEdits" } }, null, 2);
    writeFileSync(join(configDir, "settings.json"), userSettings);
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const broker = new PermissionBroker();
    let plan: VendorApprovalPlan = { mode: "unrestricted", ownReviewer: false };
    const unavailable: string[] = [];
    broker.policy = {
      decide: async () => ({ kind: "card" }),
      vendorPlan: async () => plan,
      ownReviewerUnavailable: (_s, _p, reason) => {
        unavailable.push(reason);
        plan = { ...plan, ownReviewer: false };
      },
    };
    broker.modelGateway = { baseUrl: () => "http://127.0.0.1:1/anthropic/s3cret", register: (m) => `teacode-${m.provider}-${m.id}` };
    const bindings = new NativeSessionBindings(join(tmp, `claude-approval-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, broker, bindings);
    type Report = { pid: number; permissionMode: string; askedMode: string | null; settingsPath: string | null; settingsEnv: Record<string, string> };
    const report = async () => JSON.parse(text(await run(adapter, request("claude-code", folderA)))) as Report;
    const local = { ...request("claude-code", folderA).model, id: "qwen-27b", provider: "strata", displayName: "Strata Qwen", nickname: "Qwen" };
    try {
      // Unrestricted: the user's own default, no teacode settings.
      const free = await report();
      expect(free.askedMode).toBeNull();
      expect(free.settingsPath).toBeNull();

      // Manual approvals: a new process in default mode (every ask reaches teacode).
      plan = { mode: "manual", ownReviewer: false };
      const manual = await report();
      expect(manual.pid).not.toBe(free.pid);
      expect(manual.askedMode).toBe("default");

      // Auto review with Claude's classifier: switched live, same process.
      plan = { mode: "auto", ownReviewer: true };
      const auto = await report();
      expect(auto.pid).toBe(manual.pid);
      expect(auto.permissionMode).toBe("auto");

      // A teacode model as classifier: a new process with the gateway env in its own settings file.
      plan = { mode: "auto", ownReviewer: true, reviewerModel: local };
      const viaGateway = await report();
      expect(viaGateway.pid).not.toBe(auto.pid);
      expect(viaGateway.askedMode).toBe("auto");
      expect(viaGateway.settingsEnv).toEqual({
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic/s3cret",
        CLAUDE_CODE_AUTO_MODE_MODEL: "teacode-strata-qwen-27b",
        ANTHROPIC_CUSTOM_MODEL_OPTION: "teacode-strata-qwen-27b",
        ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Qwen",
        ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "Strata Qwen via teacode",
      });
      expect(viaGateway.settingsPath && !viaGateway.settingsPath.startsWith(configDir)).toBe(true);

      // A classifier model Claude won't take: it starts in default mode, and teacode's reviewer stands in.
      plan = { mode: "auto", ownReviewer: true, reviewerModel: { ...local, provider: "anthropic", id: "refuse-me" } };
      const refused = await report();
      expect(refused.permissionMode).toBe("default");
      expect(unavailable.length).toBe(1);
      expect(plan.ownReviewer).toBe(false);

      // The user's own Claude settings were never written.
      expect(readFileSync(join(configDir, "settings.json"), "utf8")).toBe(userSettings);
      adapter.shutdown();
      // The teacode settings file goes with its process.
      for (let i = 0; i < 50 && existsSync(viaGateway.settingsPath!); i++) await Bun.sleep(100);
      expect(existsSync(viaGateway.settingsPath!)).toBe(false);
    } finally {
      adapter.shutdown();
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    }
  }, 60_000);

  test("Codex: after /clear (forget), the next turn opens a new thread", async () => {
    const bin = scriptLauncher("mock-codex-clear", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const bindings = new NativeSessionBindings(join(tmp, `codex-clear-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    try {
      await run(adapter, request("codex", folderA));
      const before = bindings.get("k:default", "codex")!.vendorSessionId;
      await run(adapter, request("codex", folderA));
      expect(bindings.get("k:default", "codex")!.vendorSessionId).toBe(before);
      adapter.forget("k");
      expect(bindings.get("k:default", "codex")).toBeUndefined();
      await run(adapter, request("codex", folderA));
      expect(bindings.get("k:default", "codex")!.vendorSessionId).not.toBe(before);
    } finally {
      adapter.shutdown();
    }
  }, 30_000);

  test("Codex: turn/start carries the new folder on the same thread", async () => {
    const bin = scriptLauncher("mock-codex-cwd", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const bindings = new NativeSessionBindings(join(tmp, `codex-cwd-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    type Report = { threadId: string; threadCwd: string; turnCwd: string };
    try {
      const a = JSON.parse(text(await run(adapter, request("codex", folderA)))) as Report;
      expect(sameCwd(a.turnCwd, folderA)).toBe(true);
      const b = JSON.parse(text(await run(adapter, request("codex", folderB)))) as Report;
      expect(b.threadId).toBe(a.threadId);
      expect(sameCwd(b.turnCwd, folderB)).toBe(true);
      expect(sameCwd(bindings.get("k:default", "codex")!.cwd!, folderB)).toBe(true);
    } finally {
      adapter.shutdown();
    }
  }, 30_000);

  test("ACP: a new session is opened in the new folder", async () => {
    const mockSpec: ProviderSpec = { ...spec("gemini"), id: "mock", displayName: "Mock", agentAlias: "Mock" };
    const agent = new AcpAgent(mockSpec, { binaryPath: process.execPath, args: [resolve(import.meta.dir, "fixtures/mock-acp-agent.ts")] });
    const bindings = new NativeSessionBindings(join(tmp, `acp-cwd-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker(), bindings);
    try {
      const a = thinking(await run(adapter, request("mock", folderA)));
      expect(a).toBe(`session=s1 cwd=${folderA}`);
      expect(thinking(await run(adapter, request("mock", folderA)))).toBe(`session=s1 cwd=${folderA}`);
      expect(thinking(await run(adapter, request("mock", folderB)))).toBe(`session=s2 cwd=${folderB}`);
    } finally {
      agent.stop();
    }
  }, 30_000);
});

describe("a tool cut short by an interrupt is interrupted, not failed", () => {
  function request(providerId: string, signal: AbortSignal): StreamRequest {
    return {
      sessionKey: `interrupt-${providerId}`,
      sessionId: "sess",
      model: { ...codexModelsFromRows(spec("codex"), [{ id: "default", displayName: "Default" }])[0]!, id: "default", provider: providerId, supportsReasoning: false },
      systemPrompt: "",
      messages: [{ role: "user", content: "RUN_TOOL" }],
      tools: [],
      reasoning: "medium",
      cwd: tmp,
      signal,
    };
  }

  /** Runs a turn, interrupting it once tool `toolId` is running; returns that tool's updates. */
  async function interruptAt(adapter: { stream(req: StreamRequest): AsyncIterable<StreamChunk> }, providerId: string, toolId: string) {
    const ctrl = new AbortController();
    const updates: Array<Extract<StreamChunk, { type: "external_tool_update" }>> = [];
    for await (const c of adapter.stream(request(providerId, ctrl.signal))) {
      if (c.type !== "external_tool_update" || c.id !== toolId) continue;
      updates.push(c);
      if (c.status === "running" && !ctrl.signal.aborted) ctrl.abort();
    }
    return updates;
  }

  test("recognises vendor rejection text", () => {
    expect(isInterruptRejection("The user doesn't want to proceed with this tool use. The tool use was rejected (eg. ...). STOP what you are doing")).toBe(true);
    expect(isInterruptRejection("[Request interrupted by user for tool use]")).toBe(true);
    expect(isInterruptRejection("The user denied this action.")).toBe(true);
    expect(isInterruptRejection("total 0\nfile.txt")).toBe(false);
    expect(isInterruptRejection(undefined)).toBe(false);
  });

  test("Claude Code: no exit code and no rejection boilerplate", async () => {
    const bin = mockClaudeBinary();
    const bindings = new NativeSessionBindings(join(tmp, `claude-int-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    try {
      const last = (await interruptAt(adapter, "claude-code", "tu1")).at(-1)!;
      expect(last.status).toBe("interrupted");
      expect(last.exitCode).toBeUndefined();
      expect(last.output).toBeUndefined();
    } finally {
      adapter.shutdown();
    }
  }, 30_000);

  test("Codex: keeps what the command printed, without an exit code", async () => {
    const bin = scriptLauncher("mock-codex-interrupt", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const bindings = new NativeSessionBindings(join(tmp, `codex-int-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    try {
      const last = (await interruptAt(adapter, "codex", "cmd-long")).at(-1)!;
      expect(last.status).toBe("interrupted");
      expect(last.exitCode).toBeUndefined();
      expect(last.output).toBe("partial");
    } finally {
      adapter.shutdown();
    }
  }, 30_000);

  test("ACP: a tool the agent fails after session/cancel is interrupted", async () => {
    const mockSpec: ProviderSpec = { ...spec("gemini"), id: "mock", displayName: "Mock", agentAlias: "Mock" };
    const agent = new AcpAgent(mockSpec, { binaryPath: process.execPath, args: [resolve(import.meta.dir, "fixtures/mock-acp-agent.ts")] });
    const bindings = new NativeSessionBindings(join(tmp, `acp-int-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker(), bindings);
    try {
      const last = (await interruptAt(adapter, "mock", "t9")).at(-1)!;
      expect(last.status).toBe("interrupted");
      expect(last.exitCode).toBeUndefined();
      expect(last.output).toBeUndefined();
    } finally {
      agent.stop();
    }
  }, 30_000);
});

describe("attached images reach vendor agents as images", () => {
  // 1×1 PNG, scaled up to a phone-photo-sized JPEG and a small screenshot-like PNG.
  const PIXEL = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
  const bigJpeg = join(tmp, "photo.jpeg");
  const smallPng = join(tmp, "shot.png");
  const prevTmp = process.env.TEACODE_TMP_DIR;
  beforeAll(async () => {
    process.env.TEACODE_TMP_DIR = join(tmp, "teacode-tmp");
    writeFileSync(bigJpeg, await new Bun.Image(PIXEL).resize(6000, 4000).jpeg({ quality: 95 }).bytes());
    writeFileSync(smallPng, await new Bun.Image(PIXEL).resize(320, 200).png().bytes());
  });
  afterAll(() => {
    if (prevTmp === undefined) delete process.env.TEACODE_TMP_DIR;
    else process.env.TEACODE_TMP_DIR = prevTmp;
  });

  type Summary = { type: string; text?: string; mimeType?: string; width?: number; height?: number; path?: string };
  const messages = (): StreamRequest["messages"] => [
    {
      role: "user",
      content: "REPORT_INPUT what's this?\n\n<attachments>\n- image #1 ...\n</attachments>",
      media: [
        { kind: "image", path: bigJpeg, mimeType: "image/jpeg" },
        { kind: "image", path: smallPng, mimeType: "image/png" },
        { kind: "audio", path: join(tmp, "a.mp3"), mimeType: "audio/mpeg" },
      ],
    },
  ];
  function request(providerId: string, transport: StreamRequest["model"]["transport"]): StreamRequest {
    return {
      sessionKey: `img-${providerId}`,
      sessionId: "sess",
      model: {
        ...codexModelsFromRows(spec("codex"), [{ id: "default", displayName: "Default" }])[0]!,
        id: "default",
        provider: providerId,
        transport,
        supportsReasoning: false,
      },
      systemPrompt: "",
      messages: messages(),
      tools: [],
      reasoning: "medium",
      cwd: tmp,
    };
  }
  async function report(adapter: { stream(req: StreamRequest): AsyncIterable<StreamChunk> }, req: StreamRequest): Promise<Summary[]> {
    let text = "";
    for await (const c of adapter.stream(req)) {
      if (c.type === "error") throw new Error(c.message);
      if (c.type === "text_delta") text += c.delta;
    }
    return JSON.parse(text) as Summary[];
  }
  function expectImages(got: Summary[], type: string) {
    expect(got.map((b) => b.type)).toEqual(["text", type, type]);
    expect(got[0]!.text).toContain("<attachments>");
    expect(got[0]!.text).toContain("included in this message");
    // The 6000×4000 photo is downscaled to ≤ 2048 px; the small PNG goes as-is.
    expect(got[1]).toMatchObject({ mimeType: "image/jpeg", width: 2048, height: 1365 });
    expect(got[2]).toMatchObject({ mimeType: "image/png", width: 320, height: 200 });
  }
  const mockSpec = (): ProviderSpec => ({ ...spec("gemini"), id: "mock", displayName: "Mock", agentAlias: "Mock" });
  const bindings = (name: string) => new NativeSessionBindings(join(tmp, `${name}-${Math.random().toString(36).slice(2)}.json`));

  test("ACP: image blocks when the agent advertises promptCapabilities.image", async () => {
    const fixture = resolve(import.meta.dir, "fixtures/mock-acp-agent.ts");
    const agent = new AcpAgent(mockSpec(), { binaryPath: process.execPath, args: [fixture], env: { MOCK_ACP_IMAGES: "1" } });
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker(), bindings("acp-img"));
    try {
      expectImages(await report(adapter, request("mock", "acp")), "image");
    } finally {
      agent.stop();
    }
  }, 30_000);

  test("Antigravity (agy acp): image blocks, since it offloads MCP tool images", async () => {
    // AgyAcpClient spawns with the daemon's own environment: the launcher sets the mock's flag.
    const fixture = resolve(import.meta.dir, "fixtures/mock-acp-agent.ts");
    let bin: string;
    if (process.platform === "win32") {
      bin = join(tmp, "mock-agy-img.cmd");
      writeFileSync(bin, `@set MOCK_ACP_IMAGES=1\r\n@"${process.execPath}" "${fixture}" %*\r\n`);
    } else {
      bin = join(tmp, "mock-agy-img");
      writeFileSync(bin, `#!/bin/sh\nMOCK_ACP_IMAGES=1 exec "${process.execPath}" "${fixture}" "$@"\n`);
      chmodSync(bin, 0o755);
    }
    const client = new AgyAcpClient(bin, "teacode", () => "");
    try {
      const adapter = new AgyAcpProviderAdapter(client);
      expectImages(await report(adapter, request("agy", "agy-acp")), "image");
    } finally {
      client.stop();
    }
  }, 30_000);

  test("ACP: text only (the tc read path) when the agent doesn't take images", async () => {
    const fixture = resolve(import.meta.dir, "fixtures/mock-acp-agent.ts");
    const agent = new AcpAgent(mockSpec(), { binaryPath: process.execPath, args: [fixture] });
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker(), bindings("acp-noimg"));
    try {
      const got = await report(adapter, request("mock", "acp"));
      expect(got.map((b) => b.type)).toEqual(["text"]);
      expect(got[0]!.text).not.toContain("included in this message");
    } finally {
      agent.stop();
    }
  }, 30_000);

  test("Claude Code: Anthropic image blocks in the stream-json user message", async () => {
    const bin = mockClaudeBinary();
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings("cc-img"));
    try {
      expectImages(await report(adapter, request("claude-code", "claude-code")), "image");
    } finally {
      adapter.shutdown();
    }
  }, 60_000);

  test("Codex: localImage items, with a downscaled copy of the big photo", async () => {
    const bin = scriptLauncher("mock-codex-img", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), bindings("codex-img"));
    try {
      const got = await report(adapter, request("codex", "codex-app-server"));
      expectImages(got, "localImage");
      expect(got[1]!.path!.startsWith(join(tmp, "teacode-tmp"))).toBe(true);
      expect(got[2]!.path).toBe(smallPng);
    } finally {
      adapter.shutdown();
    }
  }, 30_000);
});

describe("a forked session forks the vendor conversation", () => {
  const folder = join(tmp, "fork-folder");
  mkdirSync(folder, { recursive: true });
  const mockAcpSpec: ProviderSpec = { ...spec("gemini"), id: "mock", displayName: "Mock", agentAlias: "Mock" };

  function request(sessionKey: string, providerId: string, messages: StreamRequest["messages"] = [{ role: "user", content: "do it" }]): StreamRequest {
    const base = providerId === "mock" ? modelsFromControls(mockAcpSpec, {})[0]! : codexModelsFromRows(spec("codex"), [{ id: "default", displayName: "Default" }])[0]!;
    return {
      sessionKey,
      sessionId: sessionKey,
      model: { ...base, id: providerId === "mock" ? "mock-large" : "default", provider: providerId, supportsReasoning: false },
      systemPrompt: "",
      messages,
      tools: [],
      reasoning: "medium",
      cwd: folder,
    };
  }
  async function run(adapter: { stream(req: StreamRequest): AsyncIterable<StreamChunk> }, req: StreamRequest) {
    const chunks: StreamChunk[] = [];
    for await (const c of adapter.stream(req)) {
      if (c.type === "error") throw new Error(c.message);
      chunks.push(c);
    }
    return chunks;
  }
  const text = (chunks: StreamChunk[]) => chunks.flatMap((c) => (c.type === "text_delta" ? [c.delta] : [])).join("");
  const thinking = (chunks: StreamChunk[]) => chunks.flatMap((c) => (c.type === "thinking_delta" ? [c.delta] : [])).join("");
  const history: StreamRequest["messages"] = [
    { role: "user", content: "first" },
    { role: "assistant", content: "done" },
    { role: "user", content: "in the fork" },
  ];
  const manager = () => new ProviderManager(new PermissionBroker(), { bindingsFile: join(tmp, `fork-bindings-${Math.random().toString(36).slice(2)}.json`) });

  test("Claude Code: --resume <source> --resume-session-at <last message> --fork-session, then the copy's own id", async () => {
    const bin = mockClaudeBinary();
    const configDir = join(tmp, "claude-config-fork");
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const providers = manager();
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), providers.bindings);
    type Report = { resume: string | null; forkSession: boolean; resumeSessionAt: string | null; sessionId: string; pid: number; seeded: boolean };
    try {
      await run(adapter, request("src", "claude-code", [{ role: "user", content: "first" }]));
      const source = providers.bindings.get("src:default", "claude-code")!.vendorSessionId;
      // No transcript of the source: nothing to fork from, so no binding (the fork replays).
      expect(providers.forkSession("src", "early")).toBe(0);
      expect(providers.bindings.get("early:default", "claude-code")).toBeUndefined();

      mkdirSync(join(configDir, "projects", "p"), { recursive: true });
      const lines = [
        { type: "user", uuid: "u1" },
        { type: "assistant", uuid: "a1" },
        { type: "assistant", uuid: "side", isSidechain: true },
        { type: "system", uuid: "sys" },
      ];
      writeFileSync(join(configDir, "projects", "p", `${source}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
      expect(providers.forkSession("src", "dst")).toBe(1);
      const pending = providers.bindings.get("dst:default", "claude-code")!;
      expect(pending).toMatchObject({ vendorSessionId: "", forkOf: source, forkAt: "a1" });

      const forked = JSON.parse(text(await run(adapter, request("dst", "claude-code", history)))) as Report;
      expect(forked.resume).toBe(source);
      expect(forked.forkSession).toBe(true);
      expect(forked.resumeSessionAt).toBe("a1");
      expect(forked.seeded).toBe(false);
      expect(forked.sessionId).not.toBe(source);
      // Rebound to the copy; the source's binding is untouched.
      const rebound = providers.bindings.get("dst:default", "claude-code")!;
      expect(rebound.vendorSessionId).toBe(forked.sessionId);
      expect(rebound.forkOf).toBeUndefined();
      expect(providers.bindings.get("src:default", "claude-code")!.vendorSessionId).toBe(source);

      // The next turn carries on in the copy's own process.
      const next = JSON.parse(text(await run(adapter, request("dst", "claude-code", history)))) as Report;
      expect(next.pid).toBe(forked.pid);
      expect(next.sessionId).toBe(forked.sessionId);
    } finally {
      adapter.shutdown();
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    }
  }, 60_000);

  test("Codex: thread/fork through the last turn finished before the fork, then the new thread", async () => {
    const bin = scriptLauncher("mock-codex-fork", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const prevTurns = process.env.MOCK_CODEX_TURNS;
    // Newest first: one finished after the fork (left out), one before.
    process.env.MOCK_CODEX_TURNS = JSON.stringify([
      { id: "turn-after", status: "completed", completedAt: Math.floor(Date.now() / 1000) + 3600, items: [] },
      { id: "turn-before", status: "completed", completedAt: 1, items: [] },
    ]);
    const providers = manager();
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), providers.bindings);
    type Report = { threadId: string; forkedFrom: { from: string; lastTurnId: string | null } | null; methods: string[] };
    try {
      await run(adapter, request("src", "codex"));
      const source = providers.bindings.get("src:default", "codex")!.vendorSessionId;
      expect(providers.forkSession("src", "dst")).toBe(1);
      const forked = JSON.parse(text(await run(adapter, request("dst", "codex", history)))) as Report;
      expect(forked.methods).toEqual(["thread/turns/list", "thread/fork"]);
      expect(forked.forkedFrom).toEqual({ from: source, lastTurnId: "turn-before" });
      expect(forked.threadId).not.toBe(source);
      const rebound = providers.bindings.get("dst:default", "codex")!;
      expect(rebound.vendorSessionId).toBe(forked.threadId);
      expect(rebound.forkOf).toBeUndefined();
      expect(providers.bindings.get("src:default", "codex")!.vendorSessionId).toBe(source);
    } finally {
      adapter.shutdown();
      if (prevTurns === undefined) delete process.env.MOCK_CODEX_TURNS;
      else process.env.MOCK_CODEX_TURNS = prevTurns;
    }
  }, 30_000);

  test("Codex: a rejected thread/fork drops the binding and starts a new thread (transcript replay)", async () => {
    const bin = scriptLauncher("mock-codex-fork-reject", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const prev = process.env.MOCK_CODEX_FORK;
    process.env.MOCK_CODEX_FORK = "reject";
    const providers = manager();
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), providers.bindings);
    type Report = { threadId: string; forkedFrom: unknown; methods: string[] };
    try {
      await run(adapter, request("src", "codex"));
      const source = providers.bindings.get("src:default", "codex")!.vendorSessionId;
      providers.forkSession("src", "dst");
      const fresh = JSON.parse(text(await run(adapter, request("dst", "codex", history)))) as Report;
      expect(fresh.methods).toContain("thread/fork");
      expect(fresh.forkedFrom).toBeNull();
      expect(fresh.threadId).not.toBe(source);
      const rebound = providers.bindings.get("dst:default", "codex")!;
      expect(rebound.vendorSessionId).toBe(fresh.threadId);
      expect(rebound.forkOf).toBeUndefined();
    } finally {
      adapter.shutdown();
      if (prev === undefined) delete process.env.MOCK_CODEX_FORK;
      else process.env.MOCK_CODEX_FORK = prev;
    }
  }, 30_000);

  function acpHarness(fork: boolean) {
    const agent = new AcpAgent(mockAcpSpec, {
      binaryPath: process.execPath,
      args: [resolve(import.meta.dir, "fixtures/mock-acp-agent.ts")],
      env: fork ? { MOCK_ACP_FORK: "1" } : undefined,
    });
    const providers = manager();
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker({ enabled: false }), providers.bindings);
    return { agent, providers, adapter };
  }

  test("ACP without the fork capability: a new session, seeded with the transcript", async () => {
    const { agent, providers, adapter } = acpHarness(false);
    try {
      expect(thinking(await run(adapter, request("src", "mock")))).toBe(`session=s1 cwd=${folder}`);
      expect(providers.forkSession("src", "dst")).toBe(1);
      expect(thinking(await run(adapter, request("dst", "mock", history)))).toBe(`session=s2 cwd=${folder}`);
      expect(providers.bindings.get("dst:default", "mock")).toMatchObject({ vendorSessionId: "s2" });
      expect(providers.bindings.get("dst:default", "mock")!.forkOf).toBeUndefined();
    } finally {
      agent.stop();
    }
  }, 30_000);

  test("ACP with the fork capability: session/fork; a source turn first leaves the fork to replay", async () => {
    const { agent, providers, adapter } = acpHarness(true);
    try {
      await run(adapter, request("src", "mock"));
      providers.forkSession("src", "dst");
      expect(thinking(await run(adapter, request("dst", "mock", history)))).toBe(`session=s2 cwd=${folder} fork=s1`);
      expect(providers.bindings.get("dst:default", "mock")).toMatchObject({ vendorSessionId: "s2" });

      // ACP can't fork at a point in the past: once the source runs on, a pending fork is dropped.
      providers.forkSession("src", "late");
      await run(adapter, request("src", "mock"));
      expect(providers.bindings.get("late:default", "mock")).toBeUndefined();
      expect(thinking(await run(adapter, request("late", "mock", history)))).toBe(`session=s3 cwd=${folder}`);
    } finally {
      agent.stop();
    }
  }, 30_000);
});
