import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamChunk } from "../models/types.ts";
import { HeadlessBrowsers } from "../browser/headless.ts";
import { PREVIEW_LABEL, PREVIEW_NAME, previewCaption } from "../discord/page-preview.ts";
import { SUPPRESS_NOTIFICATIONS } from "../discord/render/components.ts";
import { discordHarness, EPHEMERAL, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";
import { FakeChrome } from "./support/fake-chrome.ts";
import { sleep } from "./support/rpc-client.ts";

// Preview Page (discord/page-preview.ts): a turn's progress line gets a
// Preview Page button while the session's headless browser has a tab open;
// pressing it posts one silent WebP screenshot, which is edited after each
// `tc browser` command and left alone once the browser closes.

let h: Harness;
let chrome: FakeChrome;
let browsers: HeadlessBrowsers;
/** Files uploaded with each new message and each edit, by message id. */
let files: Map<string, string[]>;
let snowflake = 70_000;

beforeEach(async () => {
  h = await discordHarness();
  chrome = new FakeChrome();
  browsers = new HeadlessBrowsers({ launcher: chrome.launcher() });
  (h.engine as unknown as { headless: HeadlessBrowsers }).headless = browsers;
  files = new Map();
  const names = (body: unknown) =>
    body instanceof FormData ? [...body.entries()].flatMap(([k, v]) => (k.startsWith("files") && typeof v !== "string" ? [(v as File).name] : [])) : [];
  h.fake.route("POST", "/channels/:id/messages", (c) => {
    const id = String(++snowflake);
    const json = c.body instanceof FormData ? JSON.parse(String(c.body.get("payload_json"))) : c.body;
    h.posted.push({ id, channel: c.params.id!, body: json as Record<string, any> });
    files.set(id, names(c.body));
    return { id, channel_id: c.params.id };
  });
  h.fake.route("PATCH", "/channels/:c/messages/:m", (c) => {
    const json = c.body instanceof FormData ? JSON.parse(String(c.body.get("payload_json"))) : c.body;
    h.edits.set(c.params.m!, [...(h.edits.get(c.params.m!) ?? []), { ...(json as Record<string, any>), files: names(c.body) }]);
    return { id: c.params.m };
  });
});
afterEach(async () => {
  h.adapter.release();
  await browsers.closeAll();
  await h.close();
});

const GAP_MS = 80;
const configured = () => h.configured({ progressAfterMs: 150, progressEditGapMs: 60, previewGapMs: GAP_MS });

const tool = (id: string, title: string): StreamChunk => ({ type: "tool_call_done", id, name: "bash", arguments: { command: `echo ${id}`, title } });
const holdOn = (...calls: StreamChunk[]): StreamChunk[] => {
  h.adapter.gated = true;
  return [...calls, { type: "done", stopReason: "toolUse" }];
};

const isProgress = (p: { body: Record<string, any> }) => /"custom_id":"tc:d:/.test(JSON.stringify(p.body.components ?? []));
const buttons = (body: Record<string, any>): Record<string, any>[] => (body.components ?? []).flatMap((row: any) => row.components ?? []);
const previewButton = (body: Record<string, any>) => buttons(body).find((b) => String(b.custom_id).startsWith("tc:pp:"));

/** A turn held at its first tool, its progress line up; returns the line and the session. */
async function heldTurn() {
  h.adapter.plan = (i) => (i === 0 ? holdOn(tool("c1", "Open the page")) : text("Looked at it."));
  h.fake.dispatch("MESSAGE_CREATE", h.message());
  const line = await until(() => h.posted.find(isProgress), "the progress line");
  const sessionId = h.server.discord.store!.scope("C1")!.sessionId;
  return { line, sessionId };
}

describe("Preview Page", () => {
  test("the button comes with an open tab; a press posts one silent screenshot, edited after each command", async () => {
    await configured();
    const { line, sessionId } = await heldTurn();
    // No browser yet: only Details.
    expect(previewButton(line.body)).toBeUndefined();

    expect((await browsers.run(sessionId, "new", undefined, { url: "https://example.com/" })).ok).toBe(true);
    const withButton = await until(() => h.edits.get(line.id)?.find((e) => previewButton(e)), "the Preview Page button");
    const button = previewButton(withButton)!;
    expect(button.label).toBe(PREVIEW_LABEL);
    expect(button.custom_id).toMatch(new RegExp(`^tc:pp:${sessionId}:`));
    // Details is still first.
    expect(buttons(withButton)[0]!.emoji).toEqual({ name: "📋" });

    // Someone without access to the session gets a note, and nothing is posted.
    const refused = await h.callback(h.press(button.custom_id, STRANGER));
    expect(refused.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(refused.data.content).toBe("-# You don't have access to this session.");

    const press = h.press(button.custom_id, OWNER);
    expect((await h.callback(press)).type).toBe(6);
    const preview = await until(() => h.posted.find((p) => files.get(p.id)?.includes(PREVIEW_NAME)), "the preview");
    expect(preview.channel).toBe("C1");
    expect(preview.body.flags & SUPPRESS_NOTIFICATIONS).toBe(SUPPRESS_NOTIFICATIONS);
    expect(preview.body.content).toBe(previewCaption("Example Domain", "https://example.com/"));
    expect(preview.body.content).toBe("-# Example Domain · <https://example.com/>");
    // It came from Chrome as WebP.
    expect(chrome.calls("Page.captureScreenshot").at(-1)!.params.format).toBe("webp");

    // Pressing again in the same turn points at it.
    const again = await h.callback(h.press(button.custom_id, OWNER));
    expect(again.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(again.data.content).toBe(`-# The preview is already up: https://discord.com/channels/G1/C1/${preview.id}`);
    expect(h.posted.filter((p) => files.get(p.id)?.includes(PREVIEW_NAME))).toHaveLength(1);

    // A command finishes: the picture is replaced, and the caption follows the page.
    await browsers.run(sessionId, "page", undefined, { url: "https://other.test/" });
    const edit = await until(() => h.edits.get(preview.id)?.[0], "the preview's edit");
    expect(edit.files).toEqual([PREVIEW_NAME]);
    expect(edit.attachments).toEqual([{ id: 0, filename: PREVIEW_NAME }]);
    expect(edit.content).toBe("-# Page · <https://other.test/>");

    // Several commands in a row: edits coalesce, at most one per gap.
    await browsers.run(sessionId, "resize", undefined, { width: 390, height: 844 });
    await browsers.run(sessionId, "logs", undefined, {});
    await browsers.run(sessionId, "snapshot", undefined, {});
    await sleep(GAP_MS * 4);
    const edits = h.edits.get(preview.id)!.length;
    expect(edits).toBeGreaterThanOrEqual(2);
    expect(edits).toBeLessThanOrEqual(3);

    // The browser closes: the button goes, the preview is left as it was.
    await browsers.close(sessionId);
    await until(() => {
      const latest = h.edits.get(line.id)?.at(-1);
      return latest && !previewButton(latest);
    }, "the button to go");
    const closedPress = await h.callback(h.press(button.custom_id, OWNER));
    expect(closedPress.data.content).toBe("-# The page is closed.");
    await sleep(GAP_MS * 2);
    expect(h.edits.get(preview.id)!.length).toBe(edits);
  }, 20_000);

  test("no browser, no button; the agent never posts a preview by itself", async () => {
    await configured();
    const { line, sessionId } = await heldTurn();
    await sleep(300);
    expect(h.edits.get(line.id)?.some((e) => previewButton(e)) ?? false).toBe(false);
    // Commands run, but no one pressed: nothing is posted.
    await browsers.run(sessionId, "new", undefined, { url: "https://example.com/" });
    await browsers.run(sessionId, "snapshot", undefined, {});
    await sleep(GAP_MS * 3);
    expect(h.posted.some((p) => files.get(p.id)?.includes(PREVIEW_NAME))).toBe(false);
    h.adapter.release();
    await until(() => h.posted.find((p) => p.body.content === "Looked at it."), "the answer");
  }, 20_000);
});
