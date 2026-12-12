import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FineTuneExportResult, FineTuneListResult, FineTunePairInfo } from "@teacode/protocol";
import type { StreamChunk } from "../models/types.ts";
import { rewriteBlock, withRewrite } from "../discord/commands/finetune.ts";
import { IS_COMPONENTS_V2 } from "../discord/render/markdown-v2.ts";
import { discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";
import type { TestClient } from "./support/rpc-client.ts";

// "Apps → Fine Tune": a better version of a teapilot answer, saved as a DPO
// preference pair, shown under the answer, reviewed and exported from the Prose lab.

let h: Harness;
let c: TestClient;
beforeEach(async () => {
  h = await discordHarness();
  // The bot reads back what it posted (Fine Tune keeps the answer as posted).
  h.fake.route("GET", "/channels/:c/messages/:m", (call) => {
    const p = h.posted.find((x) => x.id === call.params.m);
    if (!p) return undefined;
    return {
      id: p.id,
      channel_id: p.channel,
      content: p.body.content ?? "",
      components: p.body.components ?? [],
      flags: p.body.flags ?? 0,
      attachments: [],
    };
  });
  c = await h.configured();
});
afterEach(async () => {
  await h.close();
});

const store = () => h.server.discord.store!;

/** A mention answered over `steps` (one model call each); returns the answer's message ids, in order. */
async function answered(steps: StreamChunk[][], over: Record<string, unknown> = {}): Promise<string[]> {
  const base = h.adapter.calls.length;
  h.adapter.plan = (i) => steps[i - base] ?? text("(extra)");
  const before = h.posted.length;
  const m = h.message(over);
  h.fake.dispatch("MESSAGE_CREATE", m);
  const first = await until(() => h.posted.slice(before).find((p) => p.body.message_reference?.message_id === m.id), "answer");
  await h.server.discord.idle();
  const row = store().message(first.id)!;
  return store()
    .answerMessages(row.sessionId, row.turnId!)
    .map((r) => r.messageId);
}

const toolThenText = (final: string): StreamChunk[][] => [
  [
    { type: "text_delta", delta: "" },
    { type: "tool_call_done", id: "call-1", name: "bash", arguments: { command: "echo hi", title: "Say hi" } },
    { type: "done", stopReason: "toolUse" },
  ],
  [{ type: "thinking_delta", delta: "pondering the answer" }, ...text(final)],
];

const menu = (messageId: string, user: { id: string } = OWNER) =>
  h.interaction(2, { id: "cmd", name: "Fine Tune", type: 3, target_id: messageId, resolved: { messages: {} } }, { user });

const submit = (customId: string, value: string, user: { id: string } = OWNER) =>
  h.interaction(5, { custom_id: customId, components: [{ type: 18, id: 1, component: { type: 4, id: 2, custom_id: "text", value } }] }, { user });

/** Open the form on `messageId` and send `value`; returns the form and the reply. */
async function fineTune(messageId: string, value: string, user: { id: string } = OWNER) {
  const form = await h.callback(menu(messageId, user));
  expect(form.type).toBe(9);
  const reply = await h.callback(submit(form.data.custom_id, value, user));
  await h.server.discord.idle();
  return { form, reply };
}

const lastEdit = (id: string) => h.edits.get(id)?.at(-1);

const list = (status?: string[]) => c.call<FineTuneListResult>("finetune.list", status ? { status } : {});

describe("Fine Tune", () => {
  test("the owner's rewrite: a form with the final text, saved as accepted, shown under the answer's last message", async () => {
    const ids = await answered(toolThenText("Line one.\nLine two."));
    // A short reply: one message a line.
    expect(ids).toHaveLength(2);

    // From the answer's first message: the form holds the model's final text.
    const form = await h.callback(menu(ids[0]!));
    expect(form.type).toBe(9);
    expect(form.data.title).toBe("Fine Tune");
    expect(form.data.custom_id).toStartWith("tc:ft:");
    expect(form.data.components[0]).toMatchObject({
      type: 18,
      label: "A better answer",
      component: { type: 4, custom_id: "text", style: 2, max_length: 4000, value: "Line one.\nLine two.", required: true },
    });

    const reply = await h.callback(submit(form.data.custom_id, "Better one.\n\nBetter two."));
    expect(reply.data).toMatchObject({ content: "-# thanks! saved.", flags: EPHEMERAL });
    await h.server.discord.idle();
    // Appended to the last message, every line small, the first with ⤷; the answer itself unchanged.
    expect(lastEdit(ids[1]!)).toMatchObject({ content: "Line two.\n-# ⤷ Better one.\n-# Better two.", allowed_mentions: { parse: [] } });
    expect(h.edits.get(ids[0]!)).toBeUndefined();

    const { pairs } = await list();
    expect(pairs).toHaveLength(1);
    const p = pairs[0]!;
    expect(p).toMatchObject({
      status: "accepted",
      model: "mock/claude-test",
      editor: { discordId: OWNER.id, level: "owner" },
      context: "exact",
      contextNotes: [],
      rejected: "Line one.\nLine two.",
      chosen: "Better one.\n\nBetter two.",
      hasThinking: true,
    });
    // The context's tail: the user's message as the agent saw it, the turn's tool call and result.
    const roles = p.tail.map((m) => m.role);
    expect(roles.slice(-3)).toEqual(["user", "assistant", "tool"]);
    expect(JSON.stringify(p.tail)).toContain("hello there");
    expect(p.tail.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ type: "function", function: { name: "bash", arguments: { command: "echo hi" } } }] });
    expect(p.tail.at(-1)).toMatchObject({ role: "tool", name: "bash" });

    // Again: replaces the earlier one (kept as replaced), and the shown block.
    await fineTune(ids[0]!, "Best.");
    expect(lastEdit(ids[1]!)).toMatchObject({ content: "Line two.\n-# ⤷ Best." });
    const all = (await list(["pending", "accepted", "dropped", "replaced"])).pairs;
    expect(all.map((x) => x.status)).toEqual(["accepted", "replaced"]);
    expect(all[1]!.replacedBy).toBe(all[0]!.id);
    expect(all[0]!.replaces).toBe(all[1]!.id);
  });

  test("a friend's rewrite waits for review; kept with an edit it shows as edited; dropped it comes off", async () => {
    store().setAccess("G1", "user", GUEST.id, "friend");
    const ids = await answered([text("The sky is green.")]);
    expect(ids).toHaveLength(1);
    await fineTune(ids[0]!, "The sky is blue.", GUEST);
    expect(lastEdit(ids[0]!)).toMatchObject({ content: "The sky is green.\n-# ⤷ The sky is blue." });

    const [pending] = (await list()).pairs;
    expect(pending).toMatchObject({ status: "pending", editor: { discordId: GUEST.id, level: "friend" } });
    // Pending pairs aren't exported.
    expect((await c.call<FineTuneExportResult>("finetune.export", {})).rows).toBe(0);

    // Edit, then keep.
    const kept = await c.call<FineTunePairInfo>("finetune.review", { id: pending!.id, action: "keep", chosen: "The sky is blue, mostly." });
    expect(kept).toMatchObject({ status: "accepted", chosen: "The sky is blue, mostly.", submitted: "The sky is blue." });
    await h.server.discord.idle();
    expect(lastEdit(ids[0]!)).toMatchObject({ content: "The sky is green.\n-# ⤷ The sky is blue, mostly." });

    // Dropped: the answer is as it was posted.
    const dropped = await c.call<FineTunePairInfo>("finetune.review", { id: pending!.id, action: "drop" });
    expect(dropped.status).toBe("dropped");
    await h.server.discord.idle();
    expect(lastEdit(ids[0]!)).toMatchObject({ content: "The sky is green." });
    expect((await list(["dropped"])).pairs).toHaveLength(1);
  });

  test("dropping a rewrite that isn't the one shown leaves the answer alone", async () => {
    store().setAccess("G1", "user", GUEST.id, "friend");
    const ids = await answered([text("Original.")]);
    await fineTune(ids[0]!, "Friend's take.", GUEST);
    await fineTune(ids[0]!, "Owner's take.");
    const edits = h.edits.get(ids[0]!)!.length;
    expect(lastEdit(ids[0]!)).toMatchObject({ content: "Original.\n-# ⤷ Owner's take." });
    const friend = (await list(["pending"])).pairs[0]!;
    await c.call("finetune.review", { id: friend.id, action: "drop" });
    await h.server.discord.idle();
    expect(h.edits.get(ids[0]!)!.length).toBe(edits);
  });

  test("a Components V2 answer gets a text display; a long answer's form holds its start; the block is cut to fit", async () => {
    const paragraphs = Array.from({ length: 3 }, (_, i) => `Paragraph ${i + 1}. ${"All work and no play makes a long answer. ".repeat(50)}`);
    const md = paragraphs.join("\n\n");
    const ids = await answered([text(md)]);
    expect(ids.length).toBeGreaterThan(1);
    const last = ids.at(-1)!;
    const posted = h.posted.find((p) => p.id === last)!.body;
    expect(posted.flags & IS_COMPONENTS_V2).toBe(IS_COMPONENTS_V2);

    const form = await h.callback(menu(ids[0]!));
    const input = form.data.components[0];
    expect(input.component.value).toBe(md.slice(0, 4000));
    expect(input.label).toBe("A better answer (its start is below)");
    expect(input.description).toContain("first 4000");

    const rewrite = "Shorter and better. ".repeat(199).trim();
    await h.callback(submit(form.data.custom_id, rewrite));
    await h.server.discord.idle();
    const edit = lastEdit(last)!;
    expect(edit.content).toBeUndefined();
    expect(edit.components.slice(0, -1)).toEqual(posted.components);
    const block = edit.components.at(-1);
    expect(block.type).toBe(10);
    expect(block.content).toStartWith("-# ⤷ Shorter and better.");
    expect(block.content).toEndWith("…");
    const chars = edit.components.reduce((n: number, x: any) => n + (x.type === 10 ? x.content.length : 0), 0);
    expect(chars).toBeLessThanOrEqual(4000);
    // The stored pair keeps the rewrite whole.
    expect((await list()).pairs[0]!.chosen).toBe(rewrite);
  });

  test("refusals: not an answer, a copy, no access, still running, nothing changed", async () => {
    const ids = await answered([text("Fine as it is.")]);
    const answerRow = store().message(ids[0]!)!;
    const trigger = h.posted.find((p) => p.id === ids[0])!.body.message_reference.message_id as string;
    const note = async (id: string) => (await h.callback(id)).data.content;

    expect(await note(menu(trigger))).toBe("-# only teapilot's answers can be fine-tuned.");
    expect(await note(menu("424242"))).toBe("-# only teapilot's answers can be fine-tuned.");
    // A mirrored or pasted copy isn't the answer.
    store().recordMessage({ messageId: "777", channelId: "C1", sessionId: answerRow.sessionId, role: "paste", turnId: null, userId: OWNER.id });
    store().recordMessage({ messageId: "778", channelId: "C1", sessionId: answerRow.sessionId, role: "mirror", turnId: null, userId: OWNER.id });
    expect(await note(menu("777"))).toBe("-# only teapilot's answers can be fine-tuned.");
    expect(await note(menu("778"))).toBe("-# only teapilot's answers can be fine-tuned.");
    // No access: no form.
    expect(await note(menu(ids[0]!, STRANGER))).toBe("-# You don't have access to teacode here.");

    // Unchanged, or only whitespace: nothing saved.
    const form = await h.callback(menu(ids[0]!));
    expect(await note(submit(form.data.custom_id, "  Fine as it is.  \n"))).toBe("-# nothing changed.");
    expect(await note(submit(form.data.custom_id, "   "))).toBe("-# nothing changed.");
    // Someone else's form isn't theirs to send.
    store().setAccess("G1", "user", GUEST.id, "friend");
    expect(await note(submit(form.data.custom_id, "Mine now", GUEST))).toBe("-# that form expired. try Fine Tune again.");
    expect((await list(["pending", "accepted", "dropped", "replaced"])).pairs).toHaveLength(0);

    // An answer whose turn is still running.
    h.adapter.gated = true;
    h.adapter.plan = () => text("Later.");
    h.fake.dispatch("MESSAGE_CREATE", h.message({ content: `<@100> one more` }));
    const running = await until(async () => (await h.engine.store.loadMeta(answerRow.sessionId))?.inFlightTurnId, "turn running");
    store().recordMessage({ messageId: "779", channelId: "C1", sessionId: answerRow.sessionId, role: "answer", turnId: running, userId: null });
    expect(await note(menu("779"))).toBe("-# that answer is still being written. try again once it's done.");
    h.adapter.release();
    await h.server.discord.idle();
  });
});

describe("export for DPO", () => {
  /** A row in TRL's conversational preference format (explicit prompt), as huggingface.co/docs/trl/dataset_formats gives it. */
  function expectTrlRow(row: Record<string, any>, opts: { thinking: boolean; tools: boolean }) {
    const keys = Object.keys(row).sort();
    expect(keys).toEqual(opts.tools ? ["chosen", "prompt", "rejected", "tools"] : ["chosen", "prompt", "rejected"]);
    const message = (m: any) => {
      expect(["system", "user", "assistant", "tool"]).toContain(m.role);
      if (m.role === "system" || m.role === "user") expect(Object.keys(m).sort()).toEqual(["content", "role"]);
      if (m.role === "tool") {
        expect(Object.keys(m).sort()).toEqual(["content", "name", "role"]);
        expect(typeof m.name).toBe("string");
      }
      if (m.role === "assistant") {
        expect(m.content !== undefined || Array.isArray(m.tool_calls)).toBe(true);
        for (const call of m.tool_calls ?? []) {
          expect(Object.keys(call).sort()).toEqual(["function", "type"]);
          expect(call.type).toBe("function");
          expect(typeof call.function.name).toBe("string");
          expect(typeof call.function.arguments).toBe("object");
        }
        if (!opts.thinking) expect(m.thinking).toBeUndefined();
      }
      if (m.content !== undefined) expect(typeof m.content).toBe("string");
    };
    expect(Array.isArray(row.prompt)).toBe(true);
    expect(row.prompt[0].role).toBe("system");
    row.prompt.forEach(message);
    // The prompt ends where the model answered: after the user, or a tool result.
    expect(["user", "tool"]).toContain(row.prompt.at(-1).role);
    for (const side of [row.chosen, row.rejected]) {
      expect(side).toHaveLength(1);
      expect(side[0].role).toBe("assistant");
      expect(typeof side[0].content).toBe("string");
      expect(Object.keys(side[0]).sort()).toEqual(opts.thinking ? ["content", "role", "thinking"] : ["content", "role"]);
    }
    if (opts.tools) {
      for (const t of row.tools) {
        expect(t.type).toBe("function");
        expect(typeof t.function.name).toBe("string");
        expect(typeof t.function.description).toBe("string");
        expect(typeof t.function.parameters).toBe("object");
      }
    }
  }

  const rows = (r: FineTuneExportResult) => r.jsonl.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

  test("accepted pairs only, as TRL conversational preference rows; thinking and tool steps as asked; by model", async () => {
    store().setAccess("G1", "user", GUEST.id, "friend");
    const a = await answered(toolThenText("Model answer."));
    await fineTune(a[0]!, "Owner answer.");
    const b = await answered([text("Second model answer.")]);
    await fineTune(b[0]!, "Friend answer.", GUEST);

    const plain = await c.call<FineTuneExportResult>("finetune.export", {});
    expect(plain.rows).toBe(1);
    expect(plain.fileName).toMatch(/^teacode-dpo-all-models-\d{4}-\d{2}-\d{2}\.jsonl$/);
    const [row] = rows(plain);
    expectTrlRow(row!, { thinking: false, tools: true });
    expect(row!.chosen).toEqual([{ role: "assistant", content: "Owner answer." }]);
    expect(row!.rejected).toEqual([{ role: "assistant", content: "Model answer." }]);
    expect(row!.prompt[0].content).toContain("teapilot");
    expect(row!.prompt.some((m: any) => m.role === "tool" && m.name === "bash")).toBe(true);
    expect(row!.tools.map((t: any) => t.function.name)).toEqual(["bash"]);

    const thinking = rows(await c.call<FineTuneExportResult>("finetune.export", { includeThinking: true }))[0]!;
    expectTrlRow(thinking, { thinking: true, tools: true });
    expect(thinking.rejected[0].thinking).toBe("pondering the answer");
    expect(thinking.chosen[0].thinking).toBe("pondering the answer");

    const noTools = rows(await c.call<FineTuneExportResult>("finetune.export", { dropToolSteps: true }))[0]!;
    expectTrlRow(noTools, { thinking: false, tools: false });
    expect(noTools.prompt.at(-1).role).toBe("user");
    expect(JSON.stringify(noTools.prompt)).not.toContain("tool_calls");

    // The friend's, once kept; and by model.
    const pending = (await list(["pending"])).pairs[0]!;
    await c.call("finetune.review", { id: pending.id, action: "keep" });
    const both = await c.call<FineTuneExportResult>("finetune.export", { model: "mock/claude-test" });
    expect(both.rows).toBe(2);
    rows(both).forEach((r) => expectTrlRow(r, { thinking: false, tools: true }));
    expect((await c.call<FineTuneExportResult>("finetune.export", { model: "other/model" })).rows).toBe(0);
    const summary = await list();
    expect(summary.models).toEqual([{ model: "mock/claude-test", accepted: 2 }]);
  });
});

describe("the appended block", () => {
  test("each line its own -# line, cut with … to fit", () => {
    expect(rewriteBlock("a\n\n b \r\nc", 100)).toBe("-# ⤷ a\n-# b\n-# c");
    expect(rewriteBlock("   ", 100)).toBeNull();
    const cut = rewriteBlock("one two three four five", 14)!;
    expect(cut.length).toBeLessThanOrEqual(14);
    expect(cut).toEndWith("…");
    expect(rewriteBlock("hello", 3)).toBeNull();
    // A standard message with no room left isn't edited.
    expect(withRewrite({ v2: false, content: "x".repeat(1999) }, "better")).toBeNull();
    expect(withRewrite({ v2: false, content: "" }, "better")).toMatchObject({ content: "-# ⤷ better" });
  });
});
