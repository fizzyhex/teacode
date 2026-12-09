import { describe, expect, test } from "bun:test";
import type { ModelInfo } from "@teacode/protocol";
import { AnthropicGateway } from "../approvals/anthropic-gateway.ts";
import { CLAUDE_AUTO_MODE_MIN, CLAUDE_AUTO_MODE_MODEL_MIN, claudeApprovalLaunch, claudeVersionBlock } from "../approvals/claude-launch.ts";
import { codexGuardianReview, codexThreadPolicy, codexTurnPolicy } from "../models/native/codex.ts";
import type { StreamChunk, StreamRequest } from "../models/types.ts";

const LOCAL: ModelInfo = {
  id: "qwen-27b",
  provider: "strata",
  transport: "pi-ai",
  displayName: "Strata Qwen",
  agentAlias: "Strata",
  contextWindow: 262_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

function fakeStream(reply: string, seen: StreamRequest[] = []) {
  return async function* (req: StreamRequest): AsyncIterable<StreamChunk> {
    seen.push(req);
    for (const part of reply.match(/.{1,5}/gs) ?? []) yield { type: "text_delta", delta: part };
    yield { type: "done", stopReason: "end_turn" };
  };
}

describe("Anthropic gateway", () => {
  test("serves a registered model to Claude's classifier, honouring its stop sequence", async () => {
    const seen: StreamRequest[] = [];
    const gateway = new AnthropicGateway({ stream: fakeStream("<think>hmm</think><block>yes</block><reason>kills the daemon</reason>", seen) });
    gateway.setDaemonUrl("http://127.0.0.1:4999/");
    expect(gateway.baseUrl()).toBe(`http://127.0.0.1:4999/anthropic/${gateway.secret}`);
    const alias = gateway.register(LOCAL);
    expect(alias).toBe("teacode-strata-qwen-27b");
    const body = {
      model: alias,
      max_tokens: 64,
      system: [{ type: "text", text: "You are a security monitor." }],
      messages: [{ role: "user", content: [{ type: "text", text: "<transcript>taskkill //PID 1</transcript>" }] }],
      stop_sequences: ["</block>"],
    };
    const path = `/anthropic/${gateway.secret}/v1/messages`;
    const res = await gateway.handle(new Request(`http://x${path}?beta=true`, { method: "POST", body: JSON.stringify(body) }), path, "?beta=true");
    const msg = (await res!.json()) as { content: Array<{ text: string }>; stop_reason: string; stop_sequence: string };
    expect(msg.content[0]!.text).toBe("<block>yes");
    expect(msg.stop_reason).toBe("stop_sequence");
    expect(msg.stop_sequence).toBe("</block>");
    expect(seen[0]!.model.id).toBe("qwen-27b");
    expect(seen[0]!.systemPrompt).toBe("You are a security monitor.");
    expect(seen[0]!.tools).toEqual([]);
  });

  test("streams when asked", async () => {
    const gateway = new AnthropicGateway({ stream: fakeStream("<block>no</block>") });
    const alias = gateway.register(LOCAL);
    const path = `/anthropic/${gateway.secret}/v1/messages`;
    const res = await gateway.handle(
      new Request(`http://x${path}`, { method: "POST", body: JSON.stringify({ model: alias, stream: true, messages: [{ role: "user", content: "x" }] }) }),
      path,
      "",
    );
    expect(res!.headers.get("content-type")).toContain("text/event-stream");
    const sse = await res!.text();
    expect(sse).toContain("event: message_start");
    expect(sse).toContain('"text":"<block>no</block>"');
    expect(sse).toContain("event: message_stop");
  });

  test("passes other models through to the upstream unchanged, auth included", async () => {
    const calls: Array<{ url: string; auth: string | null; body: string }> = [];
    const gateway = new AnthropicGateway({
      stream: fakeStream("unused"),
      upstream: () => "https://upstream.example/",
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
        return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const path = `/anthropic/${gateway.secret}/v1/messages`;
    const body = JSON.stringify({ model: "claude-opus-5-5", messages: [] });
    const res = await gateway.handle(
      new Request(`http://x${path}?beta=true`, { method: "POST", headers: { authorization: "Bearer user-token" }, body }),
      path,
      "?beta=true",
    );
    expect(res!.status).toBe(200);
    expect(calls).toEqual([{ url: "https://upstream.example/v1/messages?beta=true", auth: "Bearer user-token", body }]);
  });

  test("answers nothing outside its secret path", async () => {
    const gateway = new AnthropicGateway({ stream: fakeStream("x") });
    expect(await gateway.handle(new Request("http://x/anthropic/wrong/v1/messages", { method: "POST", body: "{}" }), "/anthropic/wrong/v1/messages", "")).toBeNull();
  });

  test("a model error comes back as an Anthropic error", async () => {
    const gateway = new AnthropicGateway({
      stream: async function* () {
        yield { type: "error", message: "model offline" } as StreamChunk;
      },
    });
    const alias = gateway.register(LOCAL);
    const path = `/anthropic/${gateway.secret}/v1/messages`;
    const res = await gateway.handle(new Request(`http://x${path}`, { method: "POST", body: JSON.stringify({ model: alias, messages: [] }) }), path, "");
    expect(res!.status).toBe(502);
    expect(((await res!.json()) as { error: { message: string } }).error.message).toBe("model offline");
  });
});

describe("Claude launch for an approval plan", () => {
  const gateway = { baseUrl: () => "http://127.0.0.1:4999/anthropic/s", register: (m: ModelInfo) => `teacode-${m.id}` };
  test("Unrestricted keeps the user's default; Manual and teacode's reviewer use default mode", () => {
    expect(claudeApprovalLaunch({ mode: "unrestricted", ownReviewer: false }, gateway)).toEqual({ permissionMode: null, env: {}, key: "" });
    expect(claudeApprovalLaunch({ mode: "manual", ownReviewer: false }, gateway).permissionMode).toBe("default");
    expect(claudeApprovalLaunch({ mode: "auto", ownReviewer: false }, gateway).permissionMode).toBe("default");
  });
  test("Claude's classifier: auto mode, with its model when one is chosen", () => {
    expect(claudeApprovalLaunch({ mode: "auto", ownReviewer: true }, gateway)).toEqual({ permissionMode: "auto", env: {}, key: "" });
    const opus = { ...LOCAL, provider: "anthropic", id: "claude-opus-5-5" };
    expect(claudeApprovalLaunch({ mode: "auto", ownReviewer: true, reviewerModel: opus }, gateway).env).toEqual({ CLAUDE_CODE_AUTO_MODE_MODEL: "claude-opus-5-5" });
  });
  test("a non-Claude classifier goes through the gateway, or is unavailable without it", () => {
    const launch = claudeApprovalLaunch({ mode: "auto", ownReviewer: true, reviewerModel: LOCAL }, gateway);
    expect(launch.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4999/anthropic/s");
    expect(launch.env.CLAUDE_CODE_AUTO_MODE_MODEL).toBe("teacode-qwen-27b");
    expect(launch.env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe("teacode-qwen-27b");
    const none = claudeApprovalLaunch({ mode: "auto", ownReviewer: true, reviewerModel: LOCAL }, { baseUrl: () => null, register: () => "" });
    expect(none.permissionMode).toBe("default");
    expect(none.unavailable).toBeTruthy();
  });
  test("version floors: server-checked headless auto mode, then a chosen classifier model", () => {
    expect(claudeVersionBlock(undefined, true)).toBeNull();
    expect(claudeVersionBlock("2.1.339", true)).toBeNull();
    expect(claudeVersionBlock("2.1.250", false)?.min).toBe(CLAUDE_AUTO_MODE_MIN);
    expect(claudeVersionBlock("2.1.250", false)?.reason).toContain("January 15, 2027");
    expect(claudeVersionBlock("2.1.290", false)).toBeNull();
    expect(claudeVersionBlock("2.1.290", true)?.min).toBe(CLAUDE_AUTO_MODE_MODEL_MIN);
    expect(claudeVersionBlock("2.1.290", true)?.reason).toContain("claude update");
  });
});

describe("Codex policy for an approval plan", () => {
  test("Unrestricted stays full access with no prompts", () => {
    expect(codexThreadPolicy({ mode: "unrestricted", ownReviewer: false })).toEqual({ approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" });
    expect(codexTurnPolicy({ mode: "unrestricted", ownReviewer: false })).toEqual({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  });
  test("Auto review with Codex's reviewer is its default preset with auto_review", () => {
    expect(codexThreadPolicy({ mode: "auto", ownReviewer: true })).toEqual({ approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" });
    expect(codexTurnPolicy({ mode: "auto", ownReviewer: true }).approvalsReviewer).toBe("auto_review");
  });
  test("Manual approvals and teacode's reviewer bring the asks to teacode", () => {
    expect(codexThreadPolicy({ mode: "manual", ownReviewer: false }).approvalsReviewer).toBe("user");
    expect(codexThreadPolicy({ mode: "auto", ownReviewer: false }).approvalsReviewer).toBe("user");
  });
  test("auto-review verdicts become review marks", () => {
    expect(
      codexGuardianReview({ targetItemId: "item1", review: { status: "denied", rationale: "Deletes  the\nrepo", riskLevel: "high" }, startedAtMs: 100, completedAtMs: 350 }),
    ).toEqual({ itemId: "item1", review: { by: "codex", decision: "deny", reason: "Deletes the repo", ms: 250 } });
    expect(codexGuardianReview({ targetItemId: "i", review: { status: "approved" } })?.review.decision).toBe("allow");
    expect(codexGuardianReview({ targetItemId: "i", review: { status: "inProgress" } })).toBeNull();
  });
});
