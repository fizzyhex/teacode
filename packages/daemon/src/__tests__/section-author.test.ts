import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSection, DaemonEvent, ModelInfo, SectionAuthor } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { sleep } from "./support/rpc-client.ts";

// Who wrote each section is stored with it, so history shows the right agent
// after a reload instead of a guess from the user's last mention.

const base = { transport: "pi-ai" as const, contextWindow: 200_000, supportsPromptCache: false };
const COPILOT: ModelInfo = {
  ...base,
  id: "default",
  provider: "copilot",
  displayName: "Copilot Default",
  agentAlias: "Copilot",
  supportsReasoning: false,
  defaultReasoning: "none",
};
const CLAUDE_CODE: ModelInfo = {
  ...base,
  id: "sonnet",
  provider: "claude-code",
  displayName: "Sonnet",
  agentAlias: "ClaudeCode",
  supportsReasoning: true,
  defaultReasoning: "medium",
};
const MODELS = [COPILOT, CLAUDE_CODE];

const BY_COPILOT: SectionAuthor = { agent: "Copilot", provider: "copilot", model: "default", label: "Copilot Default" };
const BY_CLAUDE: SectionAuthor = {
  agent: "ClaudeCode",
  provider: "claude-code",
  model: "sonnet",
  label: "Sonnet",
  effort: "medium",
};

/** Replies with plain text naming the step; `during` runs inside a call. */
class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  during?: (req: StreamRequest) => Promise<void>;

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    if (this.during) await this.during(req);
    yield { type: "text_delta", delta: `reply ${this.calls.length}` };
    yield { type: "done", stopReason: "stop" };
  }
}

let root: string;
const engines: SessionEngine[] = [];

function makeEngine(adapter: ModelProviderAdapter): SessionEngine {
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  const registry = new ModelRegistry({
    enableAgyProbe: false,
    customAdapters: new Map(MODELS.map((m) => [m.provider, adapter] as const)),
  });
  registry.registerModels(MODELS);
  const engine = new SessionEngine({ store, registry });
  engines.push(engine);
  return engine;
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

const authors = (sections: ChatSection[]) => sections.map((s) => [s.content, s.author]);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-author-"));
});

afterEach(async () => {
  for (const e of engines.splice(0)) await e.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("section authorship", () => {
  test("each reply keeps its author through a mid-message mention, a handover and a reload", async () => {
    const adapter = new ScriptedAdapter();
    const engine = makeEngine(adapter);
    engine.setAuthorAccessCheck((author) => author.kind === "owner");
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));
    const sessionId = (await engine.createSession({ cwd: root })).id;

    await engine.sendMessage({ sessionId, text: "@Copilot hi" });
    // Copilot answers "talk with @ClaudeCode", even though the message's first mention is Claude Code.
    await engine.sendMessage({ sessionId, text: "talk with @ClaudeCode about rebasing" });
    const offer = adapter.calls.at(-1)!.messages.at(-1)!.content as string;
    const ticket = /tc switch ([a-z0-9]+)/.exec(offer)![1]!;
    const res = await engine.switchResponder({ sessionId, ticket });
    expect(res.ok).toBe(true);
    await until(() => adapter.calls.length === 3, "the handed-over turn");
    await until(async () => (await engine.getSession(sessionId))!.sections.length === 3, "three sections");

    const expected = [
      ["reply 1", BY_COPILOT],
      ["reply 2", BY_COPILOT],
      ["reply 3", BY_CLAUDE],
    ];
    expect(authors((await engine.getSession(sessionId))!.sections)).toEqual(expected);
    // The live events carried the same authors.
    const live = events
      .filter((e): e is Extract<DaemonEvent, { type: "section.updated" }> => e.type === "section.updated")
      .map((e) => [e.section.content, e.section.author]);
    expect(live).toEqual(expect.arrayContaining(expected));

    // A fresh daemon over the same folders reads them back from the log.
    await engine.shutdown();
    const reloaded = makeEngine(new ScriptedAdapter());
    const detail = (await reloaded.getSession(sessionId))!;
    expect(authors(detail.sections)).toEqual(expected);
    expect(detail.sections.map((s) => s.agentId)).toEqual(["Copilot", "Copilot", "ClaudeCode"]);
  });

  test("`tc send` during a turn is credited to the model running it, not the next responder", async () => {
    const adapter = new ScriptedAdapter();
    const engine = makeEngine(adapter);
    engine.setAuthorAccessCheck((author) => author.kind === "owner");
    const sessionId = (await engine.createSession({ cwd: root })).id;
    adapter.during = async (req) => {
      const text = req.messages.at(-1)!.content as string;
      const ticket = /tc switch ([a-z0-9]+)/.exec(text)?.[1];
      if (!ticket) return;
      adapter.during = undefined;
      // Copilot hands over (Claude Code becomes the responder), then still posts a line itself.
      expect((await engine.switchResponder({ sessionId, ticket })).ok).toBe(true);
      await engine.sendUserMessage({ sessionId, content: "over to Claude Code" });
    };
    await engine.sendMessage({ sessionId, text: "@Copilot loop in @ClaudeCode please" });
    await until(() => adapter.calls.length === 2, "the handed-over turn");
    await until(async () => (await engine.getSession(sessionId))!.sections.length === 3, "three sections");
    const sections = (await engine.getSession(sessionId))!.sections;
    expect(sections.find((s) => s.content === "over to Claude Code")?.author).toEqual(BY_COPILOT);
    expect(sections.find((s) => s.content === "reply 2")?.author).toEqual(BY_CLAUDE);
  });

  test("subagent sections keep their own author", async () => {
    const adapter = new ScriptedAdapter();
    const engine = makeEngine(adapter);
    const sessionId = (await engine.createSession({ cwd: root })).id;
    await engine.store.createSubagentDir(sessionId, "sub1");
    await engine.store.saveSubagentMeta({
      id: "sub1",
      sessionId,
      title: "Sub",
      model: "claude-code/sonnet",
      role: "default",
      prompt: "p",
      status: "completed",
      createdAt: new Date().toISOString(),
    });
    await engine.sendMessage({ sessionId, text: "@Copilot hi" });
    await engine.sendMessage({ sessionId, subagentId: "sub1", text: "go on" });
    const reloaded = makeEngine(new ScriptedAdapter());
    const detail = (await reloaded.getSession(sessionId))!;
    expect(authors(detail.sections)).toEqual([["reply 1", BY_COPILOT]]);
    expect(authors(detail.subagents[0]!.sections)).toEqual([["reply 2", BY_CLAUDE]]);
  });

  test("sections from before authorship was stored load without one", async () => {
    const engine = makeEngine(new ScriptedAdapter());
    const sessionId = (await engine.createSession({ cwd: root })).id;
    await engine.sendMessage({ sessionId, text: "@Copilot hi" });
    const [section] = (await engine.getSession(sessionId))!.sections;
    // Rewrite the log as an older daemon left it: no section_author entries.
    const logPath = join(root, "chat", sessionId, "session.jsonl");
    const lines = (await readFile(logPath, "utf8")).split("\n").filter((l) => l && !l.includes('"section_author"'));
    await writeFile(logPath, `${lines.join("\n")}\n`, "utf8");
    const detail = (await makeEngine(new ScriptedAdapter()).getSession(sessionId))!;
    expect(detail.sections.map((s) => [s.id, s.content])).toEqual([[section!.id, "reply 1"]]);
    expect(detail.sections[0]!.author).toBeUndefined();
    expect(detail.sections[0]!.agentId).toBeUndefined();
  });
});
