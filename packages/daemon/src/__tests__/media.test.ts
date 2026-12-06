import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import {
  findCapableModel,
  formatUnsupportedMediaHint,
  inferModelModalities,
  modelSupportsMedia,
} from "../models/modalities.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { detectMediaType, executeReadFile } from "../tools/file-tools.ts";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-media-test-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const CLAUDE_MODEL: ModelInfo = {
  id: "claude-sonnet-4-6",
  provider: "anthropic",
  transport: "pi-ai",
  displayName: "Claude Sonnet 4.6",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: true,
  defaultReasoning: "medium",
  supportsPromptCache: true,
  inputModalities: ["text", "image"],
};

const GEMINI_MODEL: ModelInfo = {
  id: "gemini-2.5-pro",
  provider: "agy",
  transport: "agy-acp",
  displayName: "Gemini 2.5 Pro",
  agentAlias: "Gemini",
  contextWindow: 1_000_000,
  supportsReasoning: true,
  defaultReasoning: "medium",
  supportsPromptCache: true,
  inputModalities: ["text", "image", "audio", "video"],
};

describe("Media detection & modality inference", () => {
  test("detectMediaType recognizes image, video, and audio extensions", async () => {
    expect(detectMediaType("shot.png")).toEqual({ kind: "image", mimeType: "image/png" });
    expect(detectMediaType("clip.mp4")).toEqual({ kind: "video", mimeType: "video/mp4" });
    expect(detectMediaType("voice.mp3")).toEqual({ kind: "audio", mimeType: "audio/mpeg" });
    expect(detectMediaType("readme.md")).toBeNull();
    expect(detectMediaType("ember-fire.svg")).toBeNull();

    const svgPath = join(root, "ember-fire.svg");
    await writeFile(svgPath, "<svg>\n  <circle r=\"5\"/>\n</svg>\n", "utf8");
    const svgRes = await executeReadFile({ path: svgPath, offset: 2, limit: 1 });
    expect(svgRes.isMedia).toBe(false);
    expect(svgRes.isImage).toBe(false);
    expect(svgRes.outputText).toContain("<circle r=\"5\"/>");

    const vidPath = join(root, "sample.mp4");
    await writeFile(vidPath, new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
    const res = await executeReadFile({ path: vidPath });
    expect(res.isMedia).toBe(true);
    expect(res.isImage).toBe(false);
    expect(res.mediaKind).toBe("video");
    expect(res.mimeType).toBe("video/mp4");
    expect(res.outputText).toContain("Read video");
  });

  test("inferModelModalities and findCapableModel handle Claude vs Gemini", () => {
    expect(
      inferModelModalities({ id: "claude-sonnet-4-6", provider: "anthropic", transport: "pi-ai" }),
    ).toEqual(["text", "image"]);
    expect(
      inferModelModalities({ id: "gemini-2.5-pro", provider: "agy", transport: "agy-acp" }),
    ).toEqual(["text", "image", "audio", "video"]);

    expect(modelSupportsMedia(CLAUDE_MODEL, "image")).toBe(true);
    expect(modelSupportsMedia(CLAUDE_MODEL, "video")).toBe(false);
    expect(modelSupportsMedia(CLAUDE_MODEL, "audio")).toBe(false);
    expect(modelSupportsMedia(GEMINI_MODEL, "video")).toBe(true);
    expect(modelSupportsMedia(GEMINI_MODEL, "audio")).toBe(true);

    const capable = findCapableModel([CLAUDE_MODEL, GEMINI_MODEL], "video", CLAUDE_MODEL);
    expect(capable?.id).toBe("gemini-2.5-pro");

    const hint = formatUnsupportedMediaHint({
      path: "/tmp/demo.mp4",
      kind: "video",
      mimeType: "video/mp4",
      sizeBytes: 2048,
      currentModel: CLAUDE_MODEL,
      capableModel: capable,
    });
    expect(hint).toContain("does not natively support video input");
    expect(hint).toContain("tc delegate --model gemini-2.5-pro");
  });
});

describe("Media attachments & modality-aware tc read end-to-end", () => {
  test("saves pasted media attachments, attaches supported image to tool_result, and degrades gracefully for unsupported video", async () => {
    const store = new SessionStore({
      chatRoot: join(root, "chat"),
      tmpRoot: join(root, "tmp"),
    });

    const recordedRequests: StreamRequest[] = [];
    let step = 0;

    const fakeAdapter: ModelProviderAdapter = {
      async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
        recordedRequests.push(req);
        step++;
        if (step === 1) {
          // Extract attachment paths from the user message
          const userMsg = req.messages.find((m) => m.role === "user");
          const text = userMsg && userMsg.role === "user" ? userMsg.content : "";
          const imgMatch = /image #1 \([^)]+\): (.+)/.exec(text);
          const vidMatch = /video #1 \([^)]+\): (.+)/.exec(text);
          const imgPath = imgMatch?.[1]?.trim() ?? "";
          const vidPath = vidMatch?.[1]?.trim() ?? "";

          yield {
            type: "tool_call_done",
            id: "call-read-img",
            name: "bash",
            arguments: {
              command: `tc read "${imgPath}"`,
              yield: 10,
              title: "Read image #1",
            },
          };
          yield {
            type: "tool_call_done",
            id: "call-read-vid",
            name: "bash",
            arguments: {
              command: `tc read "${vidPath}"`,
              yield: 10,
              title: "Read video #1",
            },
          };
          yield { type: "done", stopReason: "toolUse" };
        } else {
          yield { type: "text_delta", delta: "Inspected media." };
          yield { type: "done", stopReason: "stop" };
        }
      },
    };

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["*", fakeAdapter]]),
    });
    registry.registerModels([CLAUDE_MODEL, GEMINI_MODEL]);

    const engine = new SessionEngine({ store, registry });
    const server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0 });
    server.start();

    try {
      const session = await engine.createSession({ cwd: root });

      const sampleVidPath = join(root, "clip.mp4");
      await writeFile(sampleVidPath, "fake-mp4-data", "utf8");
      const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

      await engine.sendMessage({
        sessionId: session.id,
        text: "@Claude compare [image #1] and [video #1]",
        mentions: [{ agent: "Claude", provider: "anthropic", model: "claude-sonnet-4-6" }],
        attachments: [
          {
            name: "image #1",
            kind: "image",
            mimeType: "image/png",
            base64: pngBase64,
          },
          {
            name: "video #1",
            kind: "video",
            mimeType: "video/mp4",
            path: sampleVidPath,
            originalFilename: "clip.mp4",
          },
        ],
      });

      // Verify persisted session detail includes attachments
      const detail = await engine.getSession(session.id);
      expect(detail?.messages[0]?.attachments).toHaveLength(2);
      expect(detail?.messages[0]?.attachments?.[0]?.name).toBe("image #1");
      expect(detail?.messages[0]?.attachments?.[1]?.name).toBe("video #1");

      // Second LLM request should have both tool results
      expect(recordedRequests.length).toBeGreaterThanOrEqual(2);
      const secondReq = recordedRequests[1]!;
      const imgResult = secondReq.messages.find(
        (m) => m.role === "toolResult" && m.toolCallId === "call-read-img",
      );
      const vidResult = secondReq.messages.find(
        (m) => m.role === "toolResult" && m.toolCallId === "call-read-vid",
      );

      // Image is supported by Claude -> attached to toolResult.media
      expect(imgResult?.role).toBe("toolResult");
      if (imgResult?.role === "toolResult") {
        expect(imgResult.media).toHaveLength(1);
        expect(imgResult.media?.[0]?.kind).toBe("image");
        expect(imgResult.media?.[0]?.mimeType).toBe("image/png");
      }

      // Video is NOT supported by Claude -> NO media attached, graceful metadata + delegate hint returned
      expect(vidResult?.role).toBe("toolResult");
      if (vidResult?.role === "toolResult") {
        expect(vidResult.media).toBeUndefined();
        expect(vidResult.content).toContain("does not natively support video input");
        expect(vidResult.content).toContain("tc delegate --model gemini-2.5-pro");
      }
    } finally {
      server.stop();
    }
  });
});
