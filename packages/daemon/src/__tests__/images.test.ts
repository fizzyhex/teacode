import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { describePreparedImage, latestUserImages, prepareImageForModel } from "../models/image-prep.ts";
import { acpPromptBlocks } from "../models/native/acp.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";

const PIXEL = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
const tmp = mkdtempSync(join(tmpdir(), "teacode-images-"));
const photo = join(tmp, "photo.jpg");
const screenshot = join(tmp, "wide.png");
const small = join(tmp, "small.png");
const notImage = join(tmp, "notes.txt");

beforeAll(async () => {
  // A phone-sized photo (8064×4536, like the one that wasn't seen) and a big lossless screenshot.
  writeFileSync(photo, await new Bun.Image(PIXEL).resize(8064, 4536).jpeg({ quality: 95 }).bytes());
  writeFileSync(screenshot, await new Bun.Image(PIXEL).resize(3000, 1000).png().bytes());
  writeFileSync(small, await new Bun.Image(PIXEL).resize(64, 32).png().bytes());
  writeFileSync(notImage, "hello");
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("image preparation for models", () => {
  test("big photos are downscaled to ≤ 2048 px JPEG", async () => {
    const p = (await prepareImageForModel(photo, "image/jpeg"))!;
    expect(p.original).toBe(false);
    expect(p.mimeType).toBe("image/jpeg");
    expect([p.width, p.height]).toEqual([2048, 1152]);
    expect(p.bytes.length).toBeLessThan(800 * 1024);
    expect(describePreparedImage(p)).toContain("downscaled from 8064×4536");
  });

  test("big PNGs stay lossless when that fits", async () => {
    const p = (await prepareImageForModel(screenshot, "image/png"))!;
    expect(p.mimeType).toBe("image/png");
    expect([p.width, p.height]).toEqual([2048, 683]);
  });

  test("small images pass through untouched; non-images are refused", async () => {
    const p = (await prepareImageForModel(small, "image/png"))!;
    expect(p.original).toBe(true);
    expect(new Uint8Array(p.bytes)).toEqual(new Uint8Array(await Bun.file(small).arrayBuffer()));
    expect(await prepareImageForModel(notImage, "text/plain")).toBeNull();
    expect(await prepareImageForModel(join(tmp, "missing.png"), "image/png")).toBeNull();
  });

  test("ACP prompt: image blocks only when the agent takes them", async () => {
    const messages = [{ role: "user" as const, content: "look", media: [{ kind: "image" as const, path: photo, mimeType: "image/jpeg" }] }];
    const withImages = await acpPromptBlocks("look", messages, true);
    expect(withImages.map((b) => b.type)).toEqual(["text", "image"]);
    expect(withImages[1]!.mimeType).toBe("image/jpeg");
    expect(String(withImages[1]!.uri)).toStartWith("file://");
    expect(await acpPromptBlocks("look", messages, false)).toEqual([{ type: "text", text: "look" }]);
  });
});

describe("user attachments in the canonical messages", () => {
  const at = (i: number) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp: new Date(0).toISOString() });
  const attachment = (path: string) => ({
    id: "m1",
    name: "image #1",
    kind: "image" as const,
    mimeType: "image/jpeg",
    path,
    displayPath: path,
    sizeBytes: 1,
  });

  test("a user message carries its attachments as media", () => {
    const log = [{ ...at(0), type: "user", text: "what's this?", agentText: "what's this? <attachments/>", mentions: [], attachments: [attachment(photo)] }] as SessionLogEntry[];
    const { messages } = buildMessagesFromLog(log);
    expect(latestUserImages(messages)).toEqual([{ kind: "image", path: photo, mimeType: "image/jpeg" }]);
  });

  test("a message read mid-turn brings the attachments of the message it reads", () => {
    const log = [
      { ...at(0), type: "user", text: "hi", mentions: [] },
      { ...at(1), type: "assistant", agent: "A", model: "m", text: "hello" },
      { ...at(2), type: "user", text: "and this?", mentions: [], attachments: [attachment(photo)], delivery: "unread" },
      { ...at(3), type: "message_state", messageId: "e2", change: "read", agentText: "and this? <attachments/>" },
    ] as SessionLogEntry[];
    const { messages } = buildMessagesFromLog(log);
    expect(latestUserImages(messages).map((m) => m.path)).toEqual([photo]);
    // Earlier user messages don't pick them up.
    expect(messages[0]!.role === "user" && messages[0]!.media).toBeFalsy();
  });
});
