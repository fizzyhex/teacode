import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ComponentType, type APIMessageTopLevelComponent } from "discord-api-types/v10";
import { placeDetailsFooter } from "../discord/answer.ts";
import { emojiSetFrom } from "../discord/emoji/sync.ts";
import { labelTail } from "../discord/progress.ts";
import { textDisplay } from "../discord/render/components.ts";
import { SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { displayDomain, viewedHosts, viewingLine } from "../discord/viewing.ts";
import type { StreamChunk } from "../models/types.ts";
import { discordHarness, text, until, type Harness } from "./support/discord-harness.ts";

// "viewing: bbc.co.uk, … +3" (owner, 2026-12-18): the sites a turn opened,
// each after an animated stand-in circle coloured from its favicon.

const SET = emojiSetFrom([
  ["ui:site_red", "tc_site_red", "11", true],
  ["ui:site_grey", "tc_site_grey", "12", true],
  ["ui:site_blue", "tc_site_blue", "13", true],
]);
const colours: Record<string, "red" | "blue"> = { "www.bbc.co.uk": "red", "tamarcrossings.org.uk": "blue" };
const colour = (h: string) => colours[h] ?? "grey";

describe("the viewing line", () => {
  test("a stand-in before each domain, coloured by its favicon (grey until known), www. dropped, the rest +N", () => {
    expect(viewingLine(SET, ["www.bbc.co.uk", "tamarcrossings.org.uk"], colour)).toBe(
      "viewing: <a:tc_site_red:11> bbc.co.uk, <a:tc_site_blue:13> tamarcrossings.org.uk",
    );
    expect(viewingLine(SET, ["www.bbc.co.uk", "bbc.co.uk", "tamarcrossings.org.uk", "a.example", "b.example", "c.example"], colour)).toBe(
      "viewing: <a:tc_site_red:11> bbc.co.uk, <a:tc_site_blue:13> tamarcrossings.org.uk, <a:tc_site_grey:12> a.example +2",
    );
    expect(viewingLine(SET, [], colour)).toBe("");
  });

  test("before the stand-ins are uploaded: a globe; domains are escaped", () => {
    expect(viewingLine(emojiSetFrom([]), ["my_site.example"], colour)).toBe("viewing: 🌐 my\\_site.example");
    expect(displayDomain("www.example.org")).toBe("example.org");
  });

  test("only web fetches and the browser count as viewing, once they finished", () => {
    const sites = [{ host: "a.example", via: "search" as const }];
    expect(viewedHosts({ tool: "web_fetch", status: "completed", sites })).toEqual(["a.example"]);
    expect(viewedHosts({ tool: "browser", status: "completed", sites })).toEqual(["a.example"]);
    expect(viewedHosts({ tool: "web_search", status: "completed", sites })).toEqual([]);
    expect(viewedHosts({ tool: "web_fetch", status: "failed", sites })).toEqual([]);
  });

  test("the answer's footer: the viewing line above the Details button, on the last message", () => {
    const messages: { components: APIMessageTopLevelComponent[] }[] = [{ components: [textDisplay("The tolls are £2.60.")] }];
    const { footer, separate } = placeDetailsFooter(messages, { sessionId: "s1", turnId: "t1", durationMs: 1, toolCalls: 2, viewing: "viewing: 🌐 bbc.co.uk" });
    expect(separate).toBe(false);
    expect(footer).toHaveLength(2);
    const last = messages[0]!.components;
    expect(last[1]).toEqual(textDisplay("-# viewing: 🌐 bbc.co.uk"));
    expect(last[2]!.type).toBe(ComponentType.ActionRow);
    // No sites: just the button, as before.
    const plain = [{ components: [textDisplay("Hi.")] }];
    expect(placeDetailsFooter(plain, { sessionId: "s1", turnId: "t1", durationMs: 1, toolCalls: 1 }).footer).toHaveLength(1);
  });
});

describe("on Discord (renderer only: a fake Discord)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await discordHarness();
  });
  afterEach(async () => {
    h.adapter.release();
    await h.close();
  });

  const AFTER_MS = 250;
  const tool = (id: string, title: string): StreamChunk => ({ type: "tool_call_done", id, name: "bash", arguments: { command: `echo ${id}`, title } });
  const isProgress = (p: { body: Record<string, any> }) =>
    (p.body.flags & SUPPRESS_NOTIFICATIONS) !== 0 && /"custom_id":"tc:d:/.test(JSON.stringify(p.body.components ?? [])) && !p.body.content?.startsWith("Done");

  test("the progress line gains a viewing line as pages are fetched; the short answer ends with it", async () => {
    await h.configured({ progressAfterMs: AFTER_MS, progressEditGapMs: 100 });
    h.adapter.plan = (i) => {
      if (i === 0) {
        h.adapter.gated = true;
        return [tool("c1", "Read the tolls page"), { type: "done", stopReason: "toolUse" }];
      }
      return text("Done: £2.60 each way.");
    };
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    expect(line.body.content).toBe(`🍵 Read the tolls page${labelTail("Read the tolls page")}`);
    const sessionId = h.server.discord.store!.scope("C1")!.sessionId;
    for (const host of ["www.bbc.co.uk", "tamarcrossings.org.uk"]) {
      await h.engine.reportCliToolEvent({ sessionId, tool: "web_fetch", title: host, status: "completed", sites: [{ host, via: "search" }] });
    }
    // A search lists sites but doesn't view them.
    await h.engine.reportCliToolEvent({ sessionId, tool: "web_search", title: "tolls", status: "completed", sites: [{ host: "other.example" }] });
    const edited = await until(
      () => h.edits.get(line.id)?.find((e) => String(e.content).includes("tamarcrossings")),
      "the line with both sites",
    );
    expect(edited.content).toBe(`🍵 Read the tolls page${labelTail("Read the tolls page")}\n-# viewing: 🌐 bbc.co.uk, 🌐 tamarcrossings.org.uk`);
    h.adapter.release();
    const answer = await until(() => h.posted.find((p) => String(p.body.content).startsWith("Done: £2.60")), "the answer");
    expect(answer.body.content).toBe("Done: £2.60 each way.\n-# viewing: 🌐 bbc.co.uk, 🌐 tamarcrossings.org.uk");
  }, 20_000);
});
