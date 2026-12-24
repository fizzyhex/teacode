import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";

// An agent ran `tc wait` on a shell that had hung, and the messages sent to it
// sat unread for half an hour. A message ends the wait now, through the real
// daemon and `tc`; the shell itself runs on.

setDefaultTimeout(60_000);

const MODEL: ModelInfo = { transport: "pi-ai", contextWindow: 200_000, supportsPromptCache: false, supportsReasoning: false, defaultReasoning: "none", id: "default", provider: "fake", displayName: "Fake", agentAlias: "Fake" };

class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  next: (index: number) => StreamChunk[] = () => [];
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    for (const chunk of this.next(this.calls.length - 1)) yield chunk;
  }
}

const bash = (command: string): StreamChunk[] => [
  { type: "tool_call_done", id: `call-${Math.random().toString(36).slice(2, 8)}`, name: "bash", arguments: { command, title: "Wait" } },
  { type: "done", stopReason: "toolUse" },
];

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

let root: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let adapter: ScriptedAdapter;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-wait-message-"));
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  adapter = new ScriptedAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["fake", adapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({ store, registry });
  server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", pwa: null, tailscale: null });
  server.start();
});

afterEach(async () => {
  await server?.stop();
  await engine?.shutdown();
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

test("a message sent while the agent sits in `tc wait` is read at once, and the hung shell runs on", async () => {
  const sessionId = (await engine.createSession({ cwd: root })).id;
  const hung = await engine.shells.runShell({ sessionId, command: "echo connect EACCES; sleep 50", title: "Hung render", cwd: root, background: true });
  adapter.next = (i) =>
    i === 0
      ? bash(`tc wait ${hung.tool.id} && echo went-on`)
      : [{ type: "text_delta", delta: "On it" }, { type: "done", stopReason: "stop" }];
  await engine.submitChat({ sessionId, text: "@Fake make the video", mentions: [] });
  await until(() => engine.shells.listShells(sessionId).length === 2, "the wait to start");
  // Long enough for `tc` to be waiting; the turn is still in its first step.
  await Bun.sleep(2_500);
  expect(adapter.calls).toHaveLength(1);

  const sent = Date.now();
  await engine.submitChat({ sessionId, text: "hows it coming", mentions: [] });
  await until(() => adapter.calls.length === 2, "the agent to read the message");
  expect(Date.now() - sent).toBeLessThan(5_000);

  const seen = JSON.stringify(adapter.calls[1]!.messages);
  expect(seen).toContain("hows it coming");
  expect(seen).toContain("the wait ended because a message arrived for you");
  expect(seen).toContain("connect EACCES");
  // Not a finished shell: what follows `&&` doesn't run.
  expect(seen).toContain("[exit 1]");
  expect(seen).not.toContain("went-on\\n");
  await until(() => !engine.isTurnRunning(sessionId), "the turn to end");
  expect(engine.shells.listShells(sessionId).map((s) => s.id)).toEqual([hung.tool.id]);
});
