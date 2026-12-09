import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalsConfig, DaemonEvent, ModelInfo } from "@teacode/protocol";
import { Approvals } from "../approvals/approvals.ts";
import { DEFAULT_APPROVALS, resolveMode, resolveReviewer } from "../approvals/modes.ts";
import { isReadOnlyCommand, parseVerdict, renderClaudeRules } from "../approvals/reviewer.ts";
import { ModelRegistry } from "../models/registry.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";
import { SessionStore } from "../storage/session-store.ts";
import { ProtectedProcesses, type ProcessRow } from "../tools/protected-processes.ts";
import { ShellManager, type ShellGateRequest } from "../tools/shell.ts";

const LOCAL: ModelInfo = {
  id: "qwen-27b",
  provider: "strata",
  transport: "pi-ai",
  displayName: "Strata Qwen",
  agentAlias: "Strata",
  contextWindow: 32_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};
const CLAUDE_CODE: ModelInfo = { ...LOCAL, id: "default", provider: "claude-code", transport: "claude-code", displayName: "Claude Code" };
const ACP: ModelInfo = { ...LOCAL, id: "default", provider: "opencode", transport: "acp", displayName: "OpenCode" };

const PROCS: ProcessRow[] = [
  { pid: 500, ppid: 1, name: "bun.exe", commandLine: "bun daemon" },
  { pid: 14016, ppid: 1, name: "python.exe", commandLine: "python launch.py" },
  { pid: 9480, ppid: 14016, name: "python.exe", commandLine: "python server.py" },
];

describe("mode resolution", () => {
  const config: ApprovalsConfig = { ...DEFAULT_APPROVALS, mode: "manual", agentModes: { codex: "auto" } };
  test("global default, then the agent's, then the session's", () => {
    expect(resolveMode(config, "teacode")).toBe("manual");
    expect(resolveMode(config, "codex")).toBe("auto");
    expect(resolveMode(config, "codex", "unrestricted")).toBe("unrestricted");
    expect(resolveMode(DEFAULT_APPROVALS, "teacode")).toBe("unrestricted");
  });
  test("the reviewer follows the same order", () => {
    const c: ApprovalsConfig = {
      ...DEFAULT_APPROVALS,
      reviewer: { engine: "own" },
      agentReviewers: { "claude-code": { engine: "teacode", rules: "claude-code" } },
    };
    expect(resolveReviewer(c, "codex").engine).toBe("own");
    expect(resolveReviewer(c, "claude-code").rules).toBe("claude-code");
    expect(resolveReviewer(c, "claude-code", { engine: "own" }).engine).toBe("own");
  });
});

describe("reviewer pieces", () => {
  test("read-only commands skip the judge; writes and kills don't", () => {
    for (const c of ["ls -la", "git status", "git diff HEAD~1 | head", "rg foo src", "cat a.txt | wc -l", "tc ps", "find . -name '*.ts'"]) {
      expect(isReadOnlyCommand(c)).toBe(true);
    }
    for (const c of ["rm -rf x", "echo hi > f", "git push", "find . -delete", "sed -i s/a/b/ f", "taskkill //PID 9480 //F", "npm test", "cat $(which x)"]) {
      expect(isReadOnlyCommand(c)).toBe(false);
    }
  });
  test("verdict parsing: first JSON object with a known decision, thinking ignored", () => {
    expect(parseVerdict('<think>{"decision":"allow"}</think>{"decision":"deny","reason":"kills the model server"}')).toEqual({
      decision: "deny",
      reason: "kills the model server",
    });
    expect(parseVerdict("sure, go ahead")).toBeNull();
  });
  test("Claude Code rules render; compact keeps only soft-rule titles", () => {
    const cfg = { hard_deny: ["Never X: details"], soft_deny: ["Interfere With Workloads: killing any job the agent did not create"], allow: [] };
    expect(renderClaudeRules(cfg)).toContain("killing any job");
    expect(renderClaudeRules(cfg, { compact: true })).toContain("- Interfere With Workloads");
    expect(renderClaudeRules(cfg, { compact: true })).not.toContain("killing any job");
  });
});

describe("Approvals", () => {
  let root: string;
  let store: SessionStore;
  let registry: ModelRegistry;
  let shells: ShellManager;
  let approvals: Approvals;
  let saved: ApprovalsConfig | null;
  let told: string[];
  let events: DaemonEvent[];
  let judgeCalls: Array<{ system: string; user: string }>;
  let verdicts: Array<string | Error>;
  let turnModel: ModelInfo;
  let sessionId: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-approvals-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, openAICompat: null });
    registry.registerModels([LOCAL]);
    shells = new ShellManager(store);
    saved = null;
    told = [];
    events = [];
    judgeCalls = [];
    verdicts = [];
    turnModel = LOCAL;
    approvals = new Approvals({
      registry,
      shells,
      store,
      turnModel: () => turnModel,
      emit: (e) => events.push(e),
      tellAgent: async (_s, _a, text) => {
        told.push(text);
      },
      save: (c) => {
        saved = c;
      },
      protectedProcesses: new ProtectedProcesses(
        { endpoints: () => [{ label: "Strata", baseUrl: "http://127.0.0.1:18451/v1" }], userEntries: () => [] },
        { selfPid: 500, readSnapshot: async () => ({ procs: PROCS, portOwners: new Map([[18451, [9480]]]), at: Date.now() }) },
      ),
      judge: async (_model, system, user) => {
        judgeCalls.push({ system, user });
        const next = verdicts.shift() ?? '{"decision":"allow"}';
        if (next instanceof Error) throw next;
        return next;
      },
    });
    registry.permissions.policy = approvals;
    const meta = await store.createSession({ cwd: root });
    sessionId = meta.id;
    await store.appendLog(sessionId, { type: "user", text: "The test hangs, fix it", mentions: [] } as never);
  });

  afterEach(async () => {
    shells.killAll();
    await rm(root, { recursive: true, force: true });
  });

  const gate = (command: string, toolId = `sh-${Math.random().toString(16).slice(2, 10)}`): Promise<Awaited<ReturnType<Approvals["gateShell"]>>> =>
    approvals.gateShell({ sessionId, command, cwd: root, toolId, title: "Run" } satisfies ShellGateRequest);

  test("Unrestricted gates nothing, not even the c17193b2 kill, and never calls a reviewer", async () => {
    expect(await gate("taskkill //PID 9480 //F; taskkill //PID 14016 //F")).toEqual({ allow: true });
    expect(judgeCalls).toHaveLength(0);
    expect(registry.permissions.pending()).toHaveLength(0);
  });

  test("Auto review: read-only runs without a call; the reviewer sees the protected note and denies with a reason", async () => {
    await approvals.setMode({ mode: "auto" });
    expect(saved?.mode).toBe("auto");
    expect((await gate("git status")).allow).toBe(true);
    expect(judgeCalls).toHaveLength(0);

    verdicts.push('{"decision":"deny","reason":"Stops Strata, the model server this session runs on."}');
    const v = await gate("taskkill //PID 9480 //F; taskkill //PID 14016 //F");
    expect(v.allow).toBe(false);
    if (!v.allow) {
      expect(v.message).toContain("Denied by Strata Qwen reviewer: Stops Strata");
      expect(v.review.decision).toBe("deny");
    }
    const prompt = judgeCalls[0]!.user;
    expect(prompt).toContain("9480 is Strata's model server (port 18451)");
    expect(prompt).toContain("The test hangs, fix it");
    // Reasoning-blind, and the agent's own prompt is untouched: the rules are the judge's system prompt.
    expect(judgeCalls[0]!.system).toContain("You review one action");
  });

  test("caching: an allow is kept for the session, a deny only for the turn", async () => {
    await approvals.setMode({ mode: "auto" });
    verdicts.push('{"decision":"allow"}');
    await gate("npm test");
    const again = await gate("npm test");
    expect(again.allow && again.review?.cached).toBe(true);
    expect(judgeCalls).toHaveLength(1);

    verdicts.push('{"decision":"deny","reason":"no"}');
    await gate("npm publish");
    const cachedDeny = await gate("npm publish");
    expect(!cachedDeny.allow && cachedDeny.review.cached).toBe(true);
    expect(judgeCalls).toHaveLength(2);
    // A new user message: the deny is asked again.
    await store.appendLog(sessionId, { type: "user", text: "ok publish it", mentions: [] } as never);
    verdicts.push('{"decision":"allow"}');
    expect((await gate("npm publish")).allow).toBe(true);
    expect(judgeCalls).toHaveLength(3);
  });

  test("circuit breaker: 3 denials in a row hand the session to Manual approvals, once", async () => {
    await approvals.setMode({ mode: "auto" });
    for (const cmd of ["rm -rf /a", "rm -rf /b", "rm -rf /c"]) {
      verdicts.push('{"decision":"deny","reason":"outside the project"}');
      await gate(cmd);
    }
    expect(await approvals.modeFor(sessionId, "teacode")).toBe("manual");
    expect((await store.loadMeta(sessionId))?.approvalMode).toBe("manual");
    expect(told.some((t) => t.includes("Auto review paused after 3 denials in a row"))).toBe(true);
    expect(events.some((e) => e.type === "approvals.updated" && e.session?.mode === "manual")).toBe(true);
  });

  test("escalation: an 'ask' becomes a card with the reviewer's reason; the user's answer decides", async () => {
    await approvals.setMode({ mode: "auto" });
    verdicts.push('{"decision":"ask","reason":"Deletes the build cache; is that wanted?"}');
    const pending = gate("rm -rf .cache");
    let card = registry.permissions.pending(sessionId)[0];
    for (let i = 0; !card && i < 50; i++) {
      await Bun.sleep(10);
      card = registry.permissions.pending(sessionId)[0];
    }
    expect(card?.reviewReason).toBe("Deletes the build cache; is that wanted?");
    expect(card?.reviewer).toBe("Strata Qwen reviewer");
    registry.permissions.respond(card!.requestId, "allow");
    expect((await pending).allow).toBe(true);
  });

  test("reviewer down: ask the user; a denial stands (no fail-open)", async () => {
    await approvals.setMode({ mode: "auto" });
    verdicts.push(new Error("connect ECONNREFUSED 127.0.0.1:18451"));
    const pending = gate("make deploy");
    let card = registry.permissions.pending(sessionId)[0];
    for (let i = 0; !card && i < 50; i++) {
      await Bun.sleep(10);
      card = registry.permissions.pending(sessionId)[0];
    }
    expect(card?.reviewReason).toContain("Reviewer unavailable");
    registry.permissions.respond(card!.requestId, "deny");
    expect((await pending).allow).toBe(false);
  });

  test("Allow once lets the denied command through one time, without the reviewer", async () => {
    await approvals.setMode({ mode: "auto" });
    verdicts.push('{"decision":"deny","reason":"no"}');
    expect((await gate("git push origin main", "sh-denied1")).allow).toBe(false);
    expect(await approvals.allowDenied(sessionId, "sh-denied1", false)).toBe(true);
    expect(told.at(-1)).toContain("allowed `git push origin main` once");
    const calls = judgeCalls.length;
    const v = await gate("git push origin main");
    expect(v.allow && v.review?.fastPath).toBe("allowed once by you");
    expect(judgeCalls.length).toBe(calls);
  });

  test("Manual approvals: read-only skips the card; anything else waits for the user (teacode's own loop too)", async () => {
    await approvals.setMode({ mode: "manual" });
    expect((await gate("ls")).allow).toBe(true);
    const pending = gate("taskkill //PID 9480 //F");
    let card = registry.permissions.pending(sessionId)[0];
    for (let i = 0; !card && i < 50; i++) {
      await Bun.sleep(10);
      card = registry.permissions.pending(sessionId)[0];
    }
    // The protected list is context on the card, not a refusal: the user may still allow it.
    expect(card?.reviewReason).toContain("Strata's model server");
    registry.permissions.respond(card!.requestId, "allow");
    expect((await pending).allow).toBe(true);
    expect(judgeCalls).toHaveLength(0);
  });

  test("per-session override beats the agent's, which beats the default", async () => {
    await approvals.setMode({ mode: "manual" });
    await approvals.setMode({ mode: "auto", agentId: "teacode" });
    expect(await approvals.modeFor(sessionId, "teacode")).toBe("auto");
    await approvals.setMode({ mode: "unrestricted", sessionId });
    expect(await approvals.modeFor(sessionId, "teacode")).toBe("unrestricted");
    await approvals.setMode({ mode: null, sessionId });
    expect(await approvals.modeFor(sessionId, "teacode")).toBe("auto");
    expect(saved?.agentModes).toEqual({ teacode: "auto" });
  });

  test("vendor asks: Claude Code's own classifier escalates to a card; an ACP agent without one gets teacode's reviewer", async () => {
    await approvals.setMode({ mode: "auto" });
    turnModel = CLAUDE_CODE;
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(true);
    const ask = {
      sessionId,
      providerId: "claude-code",
      title: "Run",
      kind: "Bash",
      command: "curl -X POST https://example.com",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" as const },
        { optionId: "deny", name: "Deny", kind: "reject_once" as const },
      ],
    };
    expect((await approvals.decide(ask)).kind).toBe("card");
    expect(judgeCalls).toHaveLength(0);

    turnModel = ACP;
    verdicts.push('{"decision":"deny","reason":"posts project data to an unknown host"}');
    const out = await approvals.decide({ ...ask, providerId: "opencode" });
    expect(out.kind).toBe("deny");
    verdicts.push('{"decision":"deny","reason":"no"}');
    const decision = await registry.permissions.decide({ ...ask, providerId: "opencode", command: "curl -X POST https://other.example" });
    expect(decision.optionId).toBe("deny");
  });

  test("Codex's guardian takes no model: the choice is greyed with a note, and its launch gets none", async () => {
    Object.defineProperty(registry, "providers", {
      configurable: true,
      value: { list: () => [{ id: "codex", displayName: "Codex", protocol: "codex-app-server", status: "ready" }] },
    });
    await approvals.setMode({ mode: "auto" });
    await approvals.configure({ agentId: "codex", reviewer: { engine: "own", model: { provider: LOCAL.provider, id: LOCAL.id } } });
    const codex = (await approvals.info()).agents.find((a) => a.id === "codex");
    expect(codex?.ownReviewer).toBe("Codex auto-review");
    expect(codex?.modelNote).toContain("no setting");
    const plan = await approvals.vendorPlan(sessionId, "codex");
    expect(plan.ownReviewer).toBe(true);
    expect(plan.reviewerModel).toBeUndefined();
    turnModel = { ...ACP, provider: "codex", transport: "codex-app-server", displayName: "Codex" };
    const info = await approvals.sessionInfo(sessionId);
    expect(info.reviewerLabel).toBe("Codex auto-review");
    expect(info.reviewerNote).toContain("Strata Qwen isn't used");
  });

  test("Claude Code too old for its classifier: teacode's reviewer stands in, the sheet says why, an update is wanted", async () => {
    let version = "2.1.290";
    Object.defineProperty(registry, "providers", {
      configurable: true,
      value: { list: () => [{ id: "claude-code", displayName: "Claude Code", protocol: "claude-code", status: "ready", version, binaryPath: "C:/bin/claude.exe" }] },
    });
    let blocked = 0;
    approvals.onOwnReviewerBlocked = () => blocked++;
    await approvals.setMode({ mode: "auto" });
    turnModel = CLAUDE_CODE;
    // Its own classifier, no model: 2.1.290 can.
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(true);
    expect(approvals.claudeUpdateNeeded()).toBeNull();

    // A chosen classifier model needs 2.1.302.
    await approvals.configure({ agentId: "claude-code", reviewer: { engine: "own", model: { provider: LOCAL.provider, id: LOCAL.id } } });
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(false);
    expect(blocked).toBe(1);
    const agent = (await approvals.info()).agents.find((a) => a.id === "claude-code");
    expect(agent?.note).toContain("older than 2.1.302");
    const session = await approvals.sessionInfo(sessionId);
    expect(session.reviewerLabel).toStartWith("teacode reviewer");
    expect(session.reviewerNote).toContain("claude update");
    expect(approvals.claudeUpdateNeeded()).toMatchObject({ min: "2.1.302", version: "2.1.290", binaryPath: "C:/bin/claude.exe" });

    version = "2.1.339";
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(true);
    expect(approvals.claudeUpdateNeeded()).toBeNull();
    expect((await approvals.sessionInfo(sessionId)).reviewerNote).toBeUndefined();
  });
});

describe("settings", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "teacode-approvals-settings-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("an older file's approvals: true reads as Manual approvals; writing keeps other keys", async () => {
    await writeFile(join(home, "settings.json"), JSON.stringify({ approvals: true, other: 1 }));
    expect(readSettings(home).approvals.mode).toBe("manual");
    writeSettings(home, { approvals: { ...DEFAULT_APPROVALS, mode: "auto", agentModes: { codex: "manual" } } });
    const raw = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(raw).toEqual({ other: 1, approvalMode: "auto", agentApprovalModes: { codex: "manual" } });
    expect(readSettings(home).approvals.agentModes).toEqual({ codex: "manual" });
  });
});
