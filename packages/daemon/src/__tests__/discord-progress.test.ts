import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamChunk } from "../models/types.ts";
import { emoteText, formatRun, formatTokens, labelTail, phaseText, progressText, thoughtTrail } from "../discord/progress.ts";
import type { EmojiSet } from "../discord/emoji/sync.ts";
import { SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { discordHarness, EPHEMERAL, OWNER, text, until, type Harness } from "./support/discord-harness.ts";
import { sleep } from "./support/rpc-client.ts";

// A long turn's progress line (discord/progress.ts): after a while, one silent
// message beside the prompt with the latest tool's label and an icon-only
// Details button; edited as labels come, deleted when the turn ends.

let h: Harness;
/** Webhook messages deleted (answer-only follow-ups). */
let hookDeletes: string[];
beforeEach(async () => {
  h = await discordHarness();
  hookDeletes = [];
  h.fake.route("DELETE", "/webhooks/:app/:token/messages/:message", (c) => {
    hookDeletes.push(c.params.message!);
    return undefined;
  });
});
afterEach(async () => {
  h.adapter.release();
  await h.close();
});

const AFTER_MS = 250;
const GAP_MS = 150;
const configured = (afterMs = AFTER_MS) => h.configured({ progressAfterMs: afterMs, progressEditGapMs: GAP_MS });
/** Long enough for a first command to run on a busy machine, where a test needs it to end before the line is due. */
const ROOMY_MS = 2_000;

const tool = (id: string, title: string, command = `echo ${id}`): StreamChunk => ({
  type: "tool_call_done",
  id,
  name: "bash",
  arguments: { command, title },
});
/** One step's tool calls, then the turn holds (the next model call waits) until released. */
const toolsThenHold = (...calls: StreamChunk[]): StreamChunk[] => {
  h.adapter.gated = true;
  return [...calls, { type: "done", stopReason: "toolUse" }];
};

const isProgress = (p: { body: Record<string, any> }) =>
  (p.body.flags & SUPPRESS_NOTIFICATIONS) !== 0 && /"custom_id":"tc:d:/.test(JSON.stringify(p.body.components ?? [])) && !p.body.content?.startsWith("Done");

describe("the progress line", () => {
  test("after the wait: the latest label, silent, replying to the prompt, with Details; edits coalesce; gone at the end", async () => {
    await configured(ROOMY_MS);
    h.adapter.plan = (i) =>
      i === 0
        ? toolsThenHold(tool("c1", "Get message attachments"))
        : i === 1
          ? toolsThenHold(tool("c2", "Download the clip"), tool("c3", "Render the clip"))
          : text("Done, the clip is rendered.");
    const m = h.message();
    h.fake.dispatch("MESSAGE_CREATE", m);
    await until(() => h.adapter.calls.length === 2, "the first tool to run");
    // Not before the wait.
    await sleep(AFTER_MS / 3);
    expect(h.posted.filter(isProgress)).toHaveLength(0);
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    expect(line.body.content).toBe(`🍵 Get message attachments${labelTail("Get message attachments")}`);
    expect(line.body.message_reference).toMatchObject({ message_id: m.id });
    expect(line.body.allowed_mentions).toEqual({ parse: [], replied_user: false });
    // An icon-only Details button.
    const button = line.body.components[0].components[0];
    expect(button.label).toBeUndefined();
    expect(button.emoji).toEqual({ name: "📋" });

    // Details mid-turn: the tools so far.
    const press = h.press(button.custom_id, OWNER);
    const details = await h.callback(press);
    expect(details.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(JSON.stringify(details.data)).toContain("Get message attachments");

    // Two labels at once: one edit, to the latest.
    h.adapter.release();
    await until(() => h.adapter.calls.length === 3, "the next tools");
    const edit = await until(() => h.edits.get(line.id)?.[0], "the edit");
    expect(edit.content).toBe(`🍵 Render the clip${labelTail("Render the clip")}`);
    await sleep(GAP_MS * 2);
    expect(h.edits.get(line.id)).toHaveLength(1);

    h.adapter.release();
    await until(() => h.posted.find((p) => p.body.content === "Done, the clip is rendered."), "the answer");
    await h.server.discord.idle();
    expect(h.deleted).toContain(line.id);
    expect(h.posted.filter(isProgress)).toHaveLength(1);
  }, 20_000);

  test("none for a quick turn; a long one that calls no tools says what the model does", async () => {
    await configured(ROOMY_MS);
    // Quick, with a tool.
    h.adapter.plan = (i) => (i === 0 ? [tool("c1", "Say hi"), { type: "done", stopReason: "toolUse" }] : text("Hi."));
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    await until(() => h.posted.find((p) => p.body.content === "Hi."), "the quick answer");
    await h.server.discord.idle();
    expect(h.posted.filter(isProgress)).toHaveLength(0);
    // Long, without a tool.
    h.adapter.gated = true;
    h.adapter.plan = () => text("Thought about it.");
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    await until(() => h.adapter.calls.length >= 3, "the long turn");
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    expect(line.body.content).toMatch(/^🍵 reading\.\.\. \*\*~[\d.]+k?\*\* `\d+s`$/);
    h.adapter.release();
    await until(() => h.posted.find((p) => p.body.content === "Thought about it."), "the long answer");
    await h.server.discord.idle();
    await sleep(AFTER_MS);
    expect(h.deleted).toContain(line.id);
    expect(h.posted.filter(isProgress)).toHaveLength(1);
  }, 20_000);

  test("a turn started from the app in a bound channel shows one there too", async () => {
    await configured();
    h.adapter.plan = () => text("Bound.");
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    await until(() => h.posted.find((p) => p.body.content === "Bound."), "the first answer");
    await h.server.discord.idle();
    const sessionId = h.server.discord.store!.scope("C1")!.sessionId;
    h.adapter.plan = (i) => (i === 1 ? toolsThenHold(tool("c1", "Get message attachments")) : text("From the app."));
    const { done } = await h.engine.submitChat({ sessionId, text: "from the desktop", mentions: [] });
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    expect(line.channel).toBe("C1");
    expect(line.body.content).toBe(`🍵 Get message attachments${labelTail("Get message attachments")}`);
    h.adapter.release();
    await done;
    await h.server.discord.idle();
    await until(() => h.deleted.includes(line.id), "the line deleted");
  }, 20_000);

  test("a stopped turn takes it down", async () => {
    await configured();
    h.adapter.plan = () => toolsThenHold(tool("c1", "Get message attachments"));
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    const sessionId = h.server.discord.store!.scope("C1")!.sessionId;
    await h.engine.stopAllTurns(sessionId);
    await until(() => h.deleted.includes(line.id), "the line deleted");
  }, 20_000);

  test("where the bot isn't: a follow-up of the interaction, deleted at the end; the answer still takes the response", async () => {
    await configured();
    h.adapter.plan = (i) => (i === 0 ? toolsThenHold(tool("c1", "Get message attachments")) : text("All done."));
    const id = h.interaction(2, { id: "cmd", name: "prompt", type: 1, options: [{ name: "text", type: 3, value: "go" }] }, {
      absent: true,
      guild: "G9",
      channel: { id: "C9", type: 0, name: "elsewhere" },
    });
    const followup = await until(() => h.followups.get(`tok-${id}`)?.find((b) => b.content?.includes("Get message attachments")), "the progress follow-up");
    expect(followup.flags & SUPPRESS_NOTIFICATIONS).toBe(SUPPRESS_NOTIFICATIONS);
    expect(followup.message_reference).toBeUndefined();
    const followupCall = h.fake.calls.find((c) => c.method === "POST" && c.path === `/webhooks/555/tok-${id}`)!;
    expect(followupCall).toBeDefined();
    h.adapter.release();
    await until(() => h.followups.get(`tok-${id}`)?.find((b) => b.content === "All done."), "the answer");
    await h.server.discord.idle();
    expect(hookDeletes).toHaveLength(1);
    // The answer replaced the placeholder (a PATCH of @original), not another follow-up.
    expect(h.fake.calls.filter((c) => c.method === "PATCH" && /messages\/(@|%40)original$/.test(c.path))).toHaveLength(1);
    expect(h.fake.callsTo("POST", "/channels/C9/messages")).toHaveLength(0);
  }, 20_000);
});

describe("progress line endings", () => {
  test("mostly \"...\", sometimes :p or ;3, rarely both; none after punctuation; the same label always ends the same", () => {
    const tails = new Map<string, number>();
    for (let i = 0; i < 2000; i++) {
      const t = labelTail(`Run step ${i}`);
      tails.set(t, (tails.get(t) ?? 0) + 1);
    }
    expect([...tails.keys()].sort()).toEqual([" ;3", " :p", "...", "... ;3", "... :p"].sort());
    expect(tails.get("...")!).toBeGreaterThan(1400);
    for (const t of [" :p", " ;3", "... :p", "... ;3"]) expect(tails.get(t)!).toBeGreaterThan(20);
    expect(labelTail("Render the clip")).toBe(labelTail("Render the clip"));
    for (const l of ["Done.", "Why?", "Go!", "Clipped…", "Wait,", "(aside)"]) expect(labelTail(l)).toBe("");
  });
});

describe("a long-running tool's time", () => {
  test("shown once the tool has run a while, and kept current", async () => {
    await h.configured({ progressAfterMs: AFTER_MS, progressEditGapMs: GAP_MS, progressDurationAfterMs: 400, progressTickMs: 200 });
    h.adapter.plan = (i) => (i === 0 ? toolsThenHold(tool("c1", "Render the clip", "sleep 4")) : text("Done, the clip is rendered."));
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    expect(line.body.content).toBe(`🍵 Render the clip${labelTail("Render the clip")}`);
    const timed = await until(() => h.edits.get(line.id)?.find((e: any) => /`\d+s`$/.test(e.content)), "the time shown");
    expect(timed.content.startsWith(`🍵 Render the clip${labelTail("Render the clip")} \``)).toBe(true);
    await until(() => h.edits.get(line.id)?.find((e: any) => /`1s`$/.test(e.content)), "the time kept current", 5_000);
    h.adapter.release();
  }, 15_000);

  test("between tools the line says what the model does, with a time of its own", async () => {
    await h.configured({ progressAfterMs: AFTER_MS, progressEditGapMs: GAP_MS, progressDurationAfterMs: 700, progressTickMs: 100 });
    h.adapter.plan = (i) => (i === 0 ? toolsThenHold(tool("c1", "Render the clip")) : text("Done, the clip is rendered."));
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    expect(line.body.content).toBe(`🍵 Render the clip${labelTail("Render the clip")}`);
    const waiting = await until(() => h.edits.get(line.id)?.find((e: any) => /`1s`$/.test(e.content)), "the wait shown", 5_000);
    expect(waiting.content).toMatch(/^🍵 reading\.\.\. \*\*~[\d.]+k?\*\* `1s`$/);
    expect(h.edits.get(line.id)!.some((e: any) => /Render the clip.*`/.test(e.content))).toBe(false);
    h.adapter.release();
  }, 15_000);

  test("its reasoning shows under \"thinking...\", kept current without an edit for every piece", async () => {
    await h.configured({ progressAfterMs: 100, progressEditGapMs: 50, progressDurationAfterMs: 200, progressTickMs: 400 });
    const pieces = Array.from({ length: 60 }, (_, i) => `Peg ${i} goes above the **board**. `);
    h.adapter.stream = async function* () {
      for (const delta of pieces) {
        yield { type: "thinking_delta", delta } as StreamChunk;
        await sleep(30);
      }
      yield* text("Drawn.");
    };
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const line = await until(() => h.posted.find(isProgress), "the progress line");
    expect(line.body.content).toMatch(/^🍵 thinking\.\.\. \*\*~\d+\*\* `\d+s`\n-# .*Peg \d+ goes above the board\.$/);
    await until(() => h.posted.find((p) => p.body.content === "Drawn."), "the answer");
    await h.server.discord.idle();
    const edits = h.edits.get(line.id) ?? [];
    expect(edits.length).toBeGreaterThan(1);
    // 1.8 s of reasoning at a tick of 0.4 s, and the step to writing.
    expect(edits.length).toBeLessThan(8);
    expect(h.deleted).toContain(line.id);
  }, 15_000);

  test("what the model does, in words", () => {
    const at = (p: Parameters<typeof phaseText>[1]) => phaseText({ get: () => undefined } as unknown as EmojiSet, p, 100_000);
    expect(at({ state: "hold", reason: "session" })).toBe("🍵 put on hold (busy with another session)");
    expect(at({ state: "hold", reason: "model" })).toBe("🍵 put on hold (busy with another model)");
    expect(at({ state: "hold", reason: "loading" })).toBe("🍵 put on hold (loading the model)");
    expect(at({ state: "reading", tokens: 12_345, since: 81_000 })).toBe("🍵 reading... **~12k** `19s`");
    expect(at({ state: "reading", tokens: 0, since: 81_000 })).toBe("🍵 reading... `19s`");
    expect(at({ state: "brewing", tokens: 1_210, since: 81_000, thought: "" })).toBe("🍵 thinking... **~1.2k** `19s`");
    expect(at({ state: "brewing", tokens: 1_210, since: 81_000, thought: "Ball above the pegs. " })).toBe("🍵 thinking... **~1.2k** `19s`\n-# Ball above the pegs.");
    expect(at({ state: "writing", tokens: 9_300, since: 0 })).toBe("🍵 writing... **~9.3k** `1m 40s`");
    expect([3, 322, 994, 996, 9_949, 9_951, 25_099].map(formatTokens)).toEqual(["~10", "~320", "~990", "~1k", "~9.9k", "~10k", "~25k"]);
  });

  test("a thought is one short plain line that can't ping, link or format", () => {
    expect(thoughtTrail("")).toBe("");
    expect(thoughtTrail("One\n\n# Two\n- three four")).toBe("One Two three");
    expect(thoughtTrail("ask <@123> or <@&9> in <#4>, @everyone. ")).toBe("ask or in , @\u200beveryone.");
    expect(thoughtTrail("see https://example.com/a and ||this|| `code` ")).toBe("see example.com/a and this code");
    expect(thoughtTrail("a_b_c [x](y) ")).toBe("a\\_b\\_c \\[x\\](y)");
    const long = thoughtTrail(`${"word ".repeat(100)}and the end. `);
    expect(long.length).toBeLessThanOrEqual(81);
    expect(long).toMatch(/^…word .*and the end\.$/);
  });

  test("formatRun", () => {
    expect(formatRun(42_400)).toBe("42s");
    expect(formatRun(185_000)).toBe("3m 05s");
    expect(formatRun(3_725_000)).toBe("1h 02m");
  });
});

describe("emote endings", () => {
  const set = (keys: string[]): EmojiSet => ({
    get: (k) => (keys.includes(k) ? `<a:tc_${k.slice(3)}:1>` : undefined),
    object: () => undefined,
    size: keys.length,
  });
  test("a wide emote is its two halves side by side; one not uploaded is nothing", () => {
    expect(emoteText(set(["ui:camera_l", "ui:camera_r"]), "camera")).toBe("<a:tc_camera_l:1><a:tc_camera_r:1>");
    expect(emoteText(set(["ui:camera_l"]), "camera")).toBe("");
    expect(emoteText(set(["ui:coffee"]), "coffee")).toBe("<a:tc_coffee:1>");
  });
  test("with the emotes uploaded, some labels end in one (after a space, in place of the dots)", () => {
    const all = set(["coffee", "shush", "muscles", ...["camera", "newspaper", "gaming", "wine"].flatMap((w) => [`${w}_l`, `${w}_r`])].map((k) => `ui:${k}`));
    const tails = Array.from({ length: 1000 }, (_, i) => labelTail(`Step ${i}`, all));
    const emotes = tails.filter((t) => t.startsWith(" <a:tc_"));
    expect(emotes.length).toBeGreaterThan(60);
    expect(tails.filter((t) => t === "...").length).toBeGreaterThan(600);
    // Without them, those labels end in dots.
    expect(progressText(set([]), "Step 1")).toBe(`🍵 Step 1${labelTail("Step 1")}`);
  });
});

