import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalsConfig, ModelInfo, ReviewerConfig } from "@teacode/protocol";
import { Approvals } from "../approvals/approvals.ts";
import {
  CLASSIFIER_CUTOFF_DATE,
  classifierCutoffInfo,
  classifierCutoffLabel,
  classifierEnded,
  supersedeReviewer,
  usesNonClaudeClassifier,
} from "../approvals/classifier-cutoff.ts";
import { claudeApprovalLaunch } from "../approvals/claude-launch.ts";
import { classifierCutoffLongLabel } from "../approvals/cutoff-date.ts";
import { ModelRegistry } from "../models/registry.ts";
import { SessionStore } from "../storage/session-store.ts";
import { ProtectedProcesses } from "../tools/protected-processes.ts";
import { ShellManager } from "../tools/shell.ts";

const LOCAL: ModelInfo = {
  id: "qwen-27b",
  provider: "strata",
  transport: "pi-ai",
  displayName: "Strata Qwen",
  agentAlias: "Strata",
  contextWindow: 128_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};
const CLAUDE_CODE: ModelInfo = { ...LOCAL, id: "default", provider: "claude-code", transport: "claude-code", displayName: "Claude Code" };
const SONNET: ModelInfo = { ...LOCAL, id: "claude-sonnet-4-6", provider: "anthropic", displayName: "Sonnet 4.6" };

const BEFORE = Date.parse("2027-01-14T23:59:59Z");
const ON = Date.parse("2027-01-15T00:00:00Z");
const AFTER = Date.parse("2027-03-01T12:00:00Z");

const own = (model?: { provider: string; id: string }): ReviewerConfig => ({ engine: "own", ...(model ? { model } : {}) });
const localRef = { provider: LOCAL.provider, id: LOCAL.id };

describe("classifier cutoff (pure)", () => {
  test("the date is one constant, compared with the clock it is given", () => {
    expect(CLASSIFIER_CUTOFF_DATE).toBe("2027-01-15");
    expect(classifierCutoffLabel()).toBe("15 Jan 2027");
    expect(classifierCutoffLongLabel()).toBe("January 15, 2027");
    expect(classifierEnded(BEFORE)).toBe(false);
    expect(classifierEnded(ON)).toBe(true);
    expect(classifierEnded(AFTER)).toBe(true);
    expect(classifierCutoffInfo(true, BEFORE)).toMatchObject({ date: "2027-01-15", label: "15 Jan 2027", ended: false, inUse: true });
    expect(classifierCutoffInfo(true, BEFORE).note).toContain("needs a Claude model");
    expect(classifierCutoffInfo(false, ON)).toMatchObject({ ended: true, inUse: false });
  });

  test("only Claude Code's own classifier on a non-Claude model is affected", () => {
    expect(usesNonClaudeClassifier("claude-code", own(localRef))).toBe(true);
    expect(usesNonClaudeClassifier("claude-code", own({ provider: "anthropic", id: "claude-sonnet-4-6" }))).toBe(false);
    expect(usesNonClaudeClassifier("claude-code", own({ provider: "claude-code", id: "default" }))).toBe(false);
    expect(usesNonClaudeClassifier("claude-code", own())).toBe(false);
    expect(usesNonClaudeClassifier("claude-code", { engine: "teacode", model: localRef })).toBe(false);
    expect(usesNonClaudeClassifier("codex", own(localRef))).toBe(false);
  });

  test("before the date nothing changes; on and after it the reviewer is teacode's with Claude Code's rules and the same model", () => {
    const saved = own(localRef);
    expect(supersedeReviewer("claude-code", saved, BEFORE)).toEqual({ reviewer: saved, superseded: false });
    for (const now of [ON, AFTER]) {
      const r = supersedeReviewer("claude-code", { ...saved, rules: "teacode" }, now);
      expect(r).toEqual({ reviewer: { engine: "teacode", model: localRef, rules: "claude-code" }, superseded: true });
    }
    // A Claude model, no model, or another agent stays as it is.
    const claude = own({ provider: "anthropic", id: "claude-sonnet-4-6" });
    expect(supersedeReviewer("claude-code", claude, AFTER)).toEqual({ reviewer: claude, superseded: false });
    expect(supersedeReviewer("claude-code", own(), AFTER).superseded).toBe(false);
    expect(supersedeReviewer("codex", saved, AFTER).superseded).toBe(false);
  });
});

describe("classifier cutoff (Approvals, injectable clock)", () => {
  let root: string;
  let store: SessionStore;
  let registry: ModelRegistry;
  let shells: ShellManager;
  let approvals: Approvals;
  let saves: ApprovalsConfig[];
  let judgeCalls: Array<{ model: ModelInfo | null; system: string }>;
  let clock: number;
  let sessionId: string;
  let turnModel: ModelInfo;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-cutoff-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, openAICompat: null });
    registry.registerModels([LOCAL, SONNET]);
    Object.defineProperty(registry, "providers", {
      configurable: true,
      value: { list: () => [{ id: "claude-code", displayName: "Claude Code", protocol: "claude-code", status: "ready", version: "2.1.339", binaryPath: "C:/bin/claude.exe" }] },
    });
    shells = new ShellManager(store);
    saves = [];
    judgeCalls = [];
    clock = BEFORE;
    turnModel = CLAUDE_CODE;
    approvals = new Approvals({
      registry,
      shells,
      store,
      turnModel: () => turnModel,
      emit: () => undefined,
      tellAgent: async () => undefined,
      save: (c) => saves.push(c),
      now: () => clock,
      claudeRules: async () => ({ hard_deny: [], soft_deny: ["Interfere With Workloads: killing any job the agent did not create"], allow: [] }),
      protectedProcesses: new ProtectedProcesses(
        { endpoints: () => [], userEntries: () => [] },
        { selfPid: 500, readSnapshot: async () => ({ procs: [], portOwners: new Map(), at: Date.now() }) },
      ),
      judge: async (model, system) => {
        judgeCalls.push({ model, system });
        return '{"decision":"allow"}';
      },
    });
    registry.permissions.policy = approvals;
    sessionId = (await store.createSession({ cwd: root })).id;
    await approvals.setMode({ mode: "auto" });
  });

  afterEach(async () => {
    shells.killAll();
    await rm(root, { recursive: true, force: true });
  });

  const ask = () => ({
    sessionId,
    providerId: "claude-code",
    title: "Run",
    kind: "Bash",
    command: "curl -X POST https://example.com",
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ],
  });

  test("before the date: Claude Code's own classifier runs on the chosen model, labelled as ending", async () => {
    await approvals.configure({ agentId: "claude-code", reviewer: own(localRef) });
    const plan = await approvals.vendorPlan(sessionId, "claude-code");
    expect(plan.ownReviewer).toBe(true);
    expect(plan.reviewerModel?.id).toBe(LOCAL.id);
    expect(claudeApprovalLaunch(plan, { baseUrl: () => "http://127.0.0.1:1/anthropic/x", register: () => "teacode-strata" }).permissionMode).toBe("auto");

    const agent = (await approvals.info()).agents.find((a) => a.id === "claude-code");
    expect(agent?.classifierCutoff).toMatchObject({ label: "15 Jan 2027", ended: false, inUse: true });
    expect(agent?.note).toBeUndefined();
    const session = await approvals.sessionInfo(sessionId);
    expect(session.reviewerLabel).toBe("Claude Code's classifier · Strata Qwen");
    expect(session.reviewerNote).toBeUndefined();
    expect(session.classifierCutoff).toMatchObject({ ended: false, inUse: true });

    // The decision is Claude's own: what reaches teacode is its escalation (a card), no judge call.
    expect((await approvals.decide(ask())).kind).toBe("card");
    expect(judgeCalls).toHaveLength(0);
  });

  test("on the date and after: teacode's reviewer with Claude Code's rules and the same model, resolved at run time", async () => {
    await approvals.configure({ agentId: "claude-code", reviewer: own(localRef) });
    const savedBefore = structuredClone(approvals.getConfig());
    const savesBefore = saves.length;

    for (const now of [ON, AFTER]) {
      clock = now;
      const plan = await approvals.vendorPlan(sessionId, "claude-code");
      expect(plan.ownReviewer).toBe(false);
      expect(claudeApprovalLaunch(plan, null)).toMatchObject({ permissionMode: "default", env: {} });

      const outcome = await approvals.decide(ask());
      expect(outcome.kind).toBe("allow");
      const call = judgeCalls[judgeCalls.length - 1]!;
      expect(call.model?.id).toBe(LOCAL.id);
      expect(call.system).toContain("killing any job the agent did not create");
      approvals.reviewer.forgetSession(sessionId);
    }

    // Nothing was rewritten: the saved choice is still Claude's classifier on that model.
    expect(approvals.getConfig()).toEqual(savedBefore);
    expect(saves).toHaveLength(savesBefore);
    expect(approvals.getConfig().agentReviewers["claude-code"]).toEqual(own(localRef));

    // ...and shown as superseded, once, in the sheet.
    const agent = (await approvals.info()).agents.find((a) => a.id === "claude-code");
    expect(agent?.classifierCutoff).toMatchObject({ ended: true, inUse: true });
    expect(agent?.note).toContain("Claude Code's classifier on Strata Qwen ended 15 Jan 2027");
    const session = await approvals.sessionInfo(sessionId);
    expect(session.reviewerLabel).toBe("teacode reviewer · Strata Qwen · Claude Code rules");
    expect(session.reviewerNote).toContain("ended 15 Jan 2027");
    // With the session in the sheet, its own note says so and the agent's row stays quiet (told once).
    const withSession = await approvals.info(sessionId);
    expect(withSession.session?.reviewerNote).toContain("ended 15 Jan 2027");
    expect(withSession.agents.find((a) => a.id === "claude-code")?.note).toBeUndefined();
    expect(withSession.agents.find((a) => a.id === "claude-code")?.classifierCutoff).toMatchObject({ ended: true, inUse: true });

    // Back before the date (the clock, not the settings, decided): the saved choice applies again.
    clock = BEFORE;
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(true);
    expect((await approvals.sessionInfo(sessionId)).reviewerNote).toBeUndefined();
  });

  test("a choice inherited from the default and one set for the session are resolved too", async () => {
    clock = AFTER;
    await approvals.configure({ reviewer: own(localRef) });
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(false);
    expect((await approvals.sessionInfo(sessionId)).reviewerLabel).toStartWith("teacode reviewer · Strata Qwen");
    expect(approvals.getConfig().reviewer).toEqual(own(localRef));

    await approvals.configure({ sessionId, reviewer: own({ provider: "anthropic", id: "claude-sonnet-4-6" }) });
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(true);
  });

  test("Claude models as the classifier are unaffected, before and after", async () => {
    await approvals.configure({ agentId: "claude-code", reviewer: own({ provider: SONNET.provider, id: SONNET.id }) });
    for (const now of [BEFORE, ON, AFTER]) {
      clock = now;
      const plan = await approvals.vendorPlan(sessionId, "claude-code");
      expect(plan.ownReviewer).toBe(true);
      expect(claudeApprovalLaunch(plan, null)).toMatchObject({ permissionMode: "auto", env: { CLAUDE_CODE_AUTO_MODE_MODEL: "claude-sonnet-4-6" } });
      const session = await approvals.sessionInfo(sessionId);
      expect(session.reviewerLabel).toBe("Claude Code's classifier · Sonnet 4.6");
      expect(session.reviewerNote).toBeUndefined();
      expect(session.classifierCutoff?.inUse).toBe(false);
    }
  });

  test("Claude Code's default classifier (no model) is unaffected", async () => {
    clock = AFTER;
    expect((await approvals.vendorPlan(sessionId, "claude-code")).ownReviewer).toBe(true);
    const agent = (await approvals.info()).agents.find((a) => a.id === "claude-code");
    expect(agent?.classifierCutoff).toMatchObject({ ended: true, inUse: false });
    expect(agent?.note).toBeUndefined();
  });
});
