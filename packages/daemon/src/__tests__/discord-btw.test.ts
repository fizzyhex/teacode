import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ComponentType, InteractionType, MessageFlags } from "discord-api-types/v10";
import type { ModelInfo } from "@teacode/protocol";
import { BTW_TOKEN_TTL_MS } from "../discord/commands/btw.ts";
import { COLLAPSIBLE, COLLAPSIBLE_LABEL_CHARS, IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/components.ts";
import { BOT, discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";

let h: Harness;
let clock: number;

beforeEach(async () => {
  h = await discordHarness();
  clock = Date.now();
});

afterEach(async () => {
  await h.close();
});

const json = (x: unknown) => JSON.stringify(x);

const btwCmd = (question: string, over: Record<string, any> = {}) =>
  h.interaction(
    InteractionType.ApplicationCommand,
    { id: "cmd-btw", name: "btw", type: 1, options: [{ name: "question", type: 3, value: question }] },
    over,
  );

const pasteCmd = (comment?: string, over: Record<string, any> = {}) =>
  h.interaction(
    InteractionType.ApplicationCommand,
    { id: "cmd-paste", name: "paste", type: 1, options: comment ? [{ name: "comment", type: 3, value: comment }] : [] },
    over,
  );

const modalSubmit = (customId: string, request: string, user: { id: string } = OWNER, over: Record<string, any> = {}) =>
  h.interaction(
    InteractionType.ModalSubmit,
    {
      custom_id: customId,
      components: [
        {
          type: ComponentType.Label,
          label: "How should it change?",
          component: { type: ComponentType.TextInput, custom_id: "request", value: request },
        },
      ],
    },
    { user, ...over },
  );

function findComponent(components: any[], pred: (c: any) => boolean): any {
  for (const c of components ?? []) {
    if (pred(c)) return c;
    const nested = findComponent(c.components ?? [], pred);
    if (nested) return nested;
  }
  return undefined;
}

/** Run one regular turn in C1 so the channel has a session and history. */
async function seedConversation(userText = "We are using port 8787 for the staging server.", replyText = "Got it, port 8787."): Promise<string> {
  h.adapter.plan = () => text(replyText);
  const before = h.posted.length;
  const m = h.message({ content: `<@${BOT.id}> ${userText}` });
  h.fake.dispatch("MESSAGE_CREATE", m);
  await until(() => h.posted.slice(before).find((p) => p.body.message_reference?.message_id === m.id), "seed answer");
  await h.server.discord.idle();
  return h.server.discord.store!.scope("C1")!.sessionId;
}

describe("/btw slash command", () => {
  test("is registered, answers ephemerally with Follow Up + Share dropdown, uses no tools, and stays out of session.jsonl and next turn", async () => {
    await h.configured({ now: () => clock });
    const reg = h.fake.callsTo("PUT", "/applications/555/commands")[0]?.body as Array<{ name: string }>;
    expect(reg.some((c) => c.name === "btw")).toBe(true);

    const sessionId = await seedConversation();
    const logBefore = await h.engine.store.readLog(sessionId);

    h.adapter.plan = () => text("Port **8787**.");
    const callIdx = h.adapter.calls.length;
    const id = btwCmd("What port did we pick?");
    const cb = await h.callback(id);

    // Ephemeral V2 reply
    expect(cb.type).toBe(4);
    expect(cb.data.flags).toBe(IS_COMPONENTS_V2 | EPHEMERAL);
    expect(json(cb.data.components)).toContain("Port **8787**.");

    // Follow Up button + Share dropdown with exact strings and icons
    const followUp = findComponent(cb.data.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");
    expect(followUp).toBeTruthy();
    const select = findComponent(cb.data.components, (c) => c.type === ComponentType.StringSelect);
    expect(select).toBeTruthy();
    expect(select.placeholder).toBe("Share…");
    expect(select.options).toHaveLength(3);
    expect(select.options[0]).toMatchObject({
      value: "collapsible",
      label: "Share as Collapsible",
      description: "Posts this response as a column everyone else can expand.",
    });
    expect(select.options[0].emoji).toBeTruthy();
    expect(select.options[1]).toMatchObject({
      value: "button",
      label: "Share as Button",
      description: "Posts a 'View Response' button that privately expands the response for whoever clicks it.",
    });
    expect(select.options[1].emoji).toBeTruthy();
    expect(select.options[2]).toMatchObject({
      value: "copy",
      label: "Copy",
      description: "Copies this response for use with `/paste`.",
    });
    expect(select.options[2].emoji).toBeTruthy();

    // Model saw the conversation read-only, with no tools
    const sideReq = h.adapter.calls[callIdx]!;
    expect(sideReq.tools).toEqual([]);
    expect(json(sideReq.messages)).toContain("port 8787");
    expect(json(sideReq.messages)).toContain("What port did we pick?");

    // Unshared /btw never enters session.jsonl
    const logAfter = await h.engine.store.readLog(sessionId);
    expect(logAfter).toHaveLength(logBefore.length);

    // Next regular turn's prompt never sees the unshared /btw
    h.adapter.plan = () => text("Sure thing.");
    const nextIdx = h.adapter.calls.length;
    const m2 = h.message({ content: `<@${BOT.id}> Now let's deploy.` });
    h.fake.dispatch("MESSAGE_CREATE", m2);
    await until(() => h.adapter.calls.length > nextIdx, "next turn call");
    await h.server.discord.idle();
    const nextReq = h.adapter.calls[nextIdx]!;
    expect(json(nextReq.messages)).not.toContain("What port did we pick?");
    expect(json(nextReq.messages)).not.toContain("Port **8787**.");
  });

  test("uses low reasoning when the session model supports reasoning", async () => {
    const reasoningModel: ModelInfo = {
      id: "claude-reason",
      provider: "mock",
      transport: "pi-ai",
      displayName: "Claude Reason",
      agentAlias: "Claude",
      contextWindow: 200_000,
      supportsReasoning: true,
      defaultReasoning: "high",
      supportedReasoningLevels: ["low", "medium", "high"],
      supportsPromptCache: false,
    };
    h.engine.registry.registerModels([reasoningModel]);
    await h.configured({ now: () => clock });
    const sessionId = await seedConversation();
    h.server.discord.store!.setDefaultMention(sessionId, {
      agent: "Claude",
      provider: "mock",
      model: "claude-reason",
      reasoning: "high",
    });

    h.adapter.plan = () => text("Quick answer.");
    const callIdx = h.adapter.calls.length;
    await h.callback(btwCmd("Quick check?"));
    expect(h.adapter.calls[callIdx]!.model.id).toBe("claude-reason");
    expect(h.adapter.calls[callIdx]!.reasoning).toBe("low");
    expect(h.adapter.calls[callIdx]!.tools).toEqual([]);
  });

  test("answers immediately even while a main turn is actively running", async () => {
    await h.configured({ now: () => clock });
    await seedConversation();

    // Gate the main turn so it stays in-flight
    h.adapter.gated = true;
    const m = h.message({ content: `<@${BOT.id}> Do a long task.` });
    h.fake.dispatch("MESSAGE_CREATE", m);
    await until(() => h.adapter.calls.length >= 2, "main turn started");

    // /btw runs without waiting for the gated main turn; release only /btw by temporarily ungating
    const btwCallPromise = (async () => {
      h.adapter.gated = false;
      h.adapter.plan = () => text("Side answer while busy!");
      return h.callback(btwCmd("Quick question while you work?"));
    })();
    const cb = await btwCallPromise;
    expect(cb.type).toBe(4);
    expect(cb.data.flags).toBe(IS_COMPONENTS_V2 | EPHEMERAL);
    expect(json(cb.data.components)).toContain("Side answer while busy!");

    // Release the main turn so teardown is clean
    h.adapter.release();
    await h.server.discord.idle();
  });

  test("reads the asker's personal session when they have one", async () => {
    await h.configured({ now: () => clock });
    await seedConversation("Channel secret is ALPHA.", "Channel noted.");

    // Create a personal session for OWNER in C1
    await h.callback(h.interaction(2, { id: "cmd-p", name: "personal", type: 1, options: [] }));
    const mPersonal = h.message({ content: `<@${BOT.id}> Personal secret is OMEGA.` });
    h.adapter.plan = () => text("Personal noted.");
    const before = h.posted.length;
    h.fake.dispatch("MESSAGE_CREATE", mPersonal);
    await until(() => h.posted.slice(before).find((p) => p.body.message_reference?.message_id === mPersonal.id), "personal reply");
    await h.server.discord.idle();

    const callIdx = h.adapter.calls.length;
    h.adapter.plan = () => text("OMEGA.");
    await h.callback(btwCmd("What is the secret?"));
    const sideReq = h.adapter.calls[callIdx]!;
    expect(json(sideReq.messages)).toContain("OMEGA");
    expect(json(sideReq.messages)).not.toContain("ALPHA");
  });
});

describe("Follow Up modal and token expiry", () => {
  test("Follow Up opens a modal, refines with original Q + current A + request, and updates the ephemeral message in place", async () => {
    await h.configured({ now: () => clock });
    await seedConversation();

    h.adapter.plan = () => text("This is a rather wordy initial explanation of port 8787.");
    const cb = await h.callback(btwCmd("Explain the port"));
    const followUpBtn = findComponent(cb.data.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");

    // Click Follow Up -> modal opens
    const modalCb = await h.callback(h.press(followUpBtn.custom_id, OWNER));
    expect(modalCb.type).toBe(9); // InteractionResponseType.Modal
    expect(modalCb.data.custom_id).toMatch(/^tc:btw:m:/);

    // Submit modal -> refines and patches @original
    h.adapter.plan = () => text("Port 8787.");
    const callIdx = h.adapter.calls.length;
    const submitId = modalSubmit(modalCb.data.custom_id, "tighten the wording");
    const ack = await h.callback(submitId);
    expect(ack.type).toBe(6); // DeferredUpdateMessage

    const patch = await until(() => h.followups.get(`tok-${submitId}`)?.[0], "refined ephemeral edit");
    expect(json(patch.components)).toContain("Port 8787.");
    // Buttons & dropdown remain present
    expect(findComponent(patch.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up")).toBeTruthy();
    expect(findComponent(patch.components, (c) => c.type === ComponentType.StringSelect)).toBeTruthy();

    // Refine call saw original question, previous answer, and request — NOT the full main conversation
    const refineReq = h.adapter.calls[callIdx]!;
    expect(refineReq.tools).toEqual([]);
    expect(refineReq.messages).toEqual([
      { role: "user", content: "Explain the port" },
      { role: "assistant", content: "This is a rather wordy initial explanation of port 8787." },
      { role: "user", content: "tighten the wording" },
    ]);
  });

  test("expired 15-minute token returns a plain fresh ephemeral reply on Follow Up", async () => {
    await h.configured({ now: () => clock });
    h.adapter.plan = () => text("Initial answer.");
    const cb = await h.callback(btwCmd("Quick Q"));
    const followUpBtn = findComponent(cb.data.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");

    // Advance clock past 15 minutes
    clock += BTW_TOKEN_TTL_MS + 1_000;

    const expired = await h.callback(h.press(followUpBtn.custom_id, OWNER));
    expect(expired.type).toBe(4);
    expect(expired.data.flags).toBe(EPHEMERAL);
    expect(expired.data.content).toContain("expired");
    expect(expired.data.content).toContain("15 minutes");
  });

  test("Follow Up works after a daemon restart within the 15-minute window, and reports expiry if modal is submitted after 15 minutes", async () => {
    const client = await h.configured({ now: () => clock });
    h.adapter.plan = () => text("First draft.");
    const cb = await h.callback(btwCmd("Draft a note"));
    const followUpBtn = findComponent(cb.data.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");

    // Restart Discord adapter within the 15-min window
    await client.call("discord.disable", {});
    const reidentified = h.fake.waitForIdentify();
    await client.call("discord.enable", {});
    await reidentified;

    // Follow Up still opens the modal from discord.db
    const modalCb = await h.callback(h.press(followUpBtn.custom_id, OWNER));
    expect(modalCb.type).toBe(9);

    // If the user waits past 15 minutes before submitting the modal, it says so plainly in a fresh ephemeral reply
    clock += BTW_TOKEN_TTL_MS + 1_000;
    const lateSubmit = await h.callback(modalSubmit(modalCb.data.custom_id, "shorter please"));
    expect(lateSubmit.type).toBe(4);
    expect(lateSubmit.data.flags).toBe(EPHEMERAL);
    expect(lateSubmit.data.content).toContain("expired");
  });
});

describe("Share dropdown options", () => {
  test("Share as Collapsible posts a Components V2 Collapsible (type 24), adds context note, and drops the dropdown", async () => {
    await h.configured({ now: () => clock });
    const sessionId = await seedConversation();

    const longQuestion = "Why does the staging server use port 8787 instead of the standard port 8080 when running behind our reverse proxy in production?";
    h.adapter.plan = () => text("Because 8080 is taken by the health monitor.");
    const cb = await h.callback(btwCmd(longQuestion));
    const select = findComponent(cb.data.components, (c) => c.type === ComponentType.StringSelect);

    const beforePosts = h.posted.length;
    const shareCb = await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["collapsible"] }),
    );

    // Public Collapsible posted to channel
    const publicPost = await until(() => h.posted.slice(beforePosts).find((p) => p.channel === "C1"), "collapsible post");
    expect(publicPost.body.flags & IS_COMPONENTS_V2).toBe(IS_COMPONENTS_V2);
    const card = publicPost.body.components[0];
    expect(card.type).toBe(COLLAPSIBLE);
    expect(card.items[0].label.length).toBeLessThanOrEqual(COLLAPSIBLE_LABEL_CHARS);
    expect(card.items[0].label).toContain("Owner Person asked /btw:");
    expect(json(card.items[0].components)).toContain("8080 is taken by the health monitor.");

    // Ephemeral copy updated: says shared, dropdown dropped
    expect(shareCb.type).toBe(7); // UpdateMessage
    expect(json(shareCb.data.components)).toContain("Shared to the channel.");
    expect(findComponent(shareCb.data.components, (c) => c.type === ComponentType.StringSelect)).toBeUndefined();

    // Context note added to session.jsonl and visible to the next turn
    const log = await h.engine.store.readLog(sessionId);
    const noteEntry = log.find((e) => e.type === "note" && e.note.includes("shared a /btw"));
    expect(noteEntry).toBeTruthy();
    expect(noteEntry && noteEntry.type === "note" ? noteEntry.note : "").toContain("8080 is taken by the health monitor.");
  });

  test("Share as Button posts View Response button that works after 15-min expiry and daemon restart, and adds context note", async () => {
    const client = await h.configured({ now: () => clock });
    const sessionId = await seedConversation();

    h.adapter.plan = () => text("Secret port details: **8787**.");
    const cb = await h.callback(btwCmd("Port details?"));
    const select = findComponent(cb.data.components, (c) => c.type === ComponentType.StringSelect);

    const beforePosts = h.posted.length;
    const shareCb = await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["button"] }),
    );

    // Public post with header + View Response button
    const publicPost = await until(() => h.posted.slice(beforePosts).find((p) => p.channel === "C1"), "button share post");
    expect(json(publicPost.body)).toContain("Owner Person asked /btw: Port details?");
    const viewBtn = findComponent(publicPost.body.components, (c) => c.type === ComponentType.Button && c.label === "View Response");
    expect(viewBtn).toBeTruthy();

    // Ephemeral copy updated: says shared, dropdown dropped
    expect(shareCb.type).toBe(7);
    expect(json(shareCb.data.components)).toContain("Shared to the channel.");
    expect(findComponent(shareCb.data.components, (c) => c.type === ComponentType.StringSelect)).toBeUndefined();

    // Context note recorded
    const log = await h.engine.store.readLog(sessionId);
    expect(log.some((e) => e.type === "note" && e.note.includes("Secret port details: **8787**."))).toBe(true);

    // Advance past 15-minute token expiry AND restart the Discord adapter (simulating daemon restart)
    clock += BTW_TOKEN_TTL_MS + 60_000;
    await client.call("discord.disable", {});
    const reidentified = h.fake.waitForIdentify();
    await client.call("discord.enable", {});
    await reidentified;

    // Anyone (even STRANGER) clicking View Response gets the full response ephemerally
    const viewCb = await h.callback(h.press(viewBtn.custom_id, STRANGER));
    expect(viewCb.type).toBe(4);
    expect(viewCb.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(json(viewCb.data.components)).toContain("Secret port details: **8787**.");
  });

  test("Copy copies to clipboard for /paste and keeps the exchange out of session context", async () => {
    await h.configured({ now: () => clock });
    const sessionId = await seedConversation();
    const logBefore = await h.engine.store.readLog(sessionId);

    h.adapter.plan = () => text("Copied side answer.");
    const cb = await h.callback(btwCmd("Give me a snippet"));
    const select = findComponent(cb.data.components, (c) => c.type === ComponentType.StringSelect);

    const copyCb = await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["copy"] }),
    );
    expect(copyCb.type).toBe(4);
    expect(copyCb.data.flags).toBe(EPHEMERAL);
    expect(copyCb.data.content).toBe("-# copied! transfer it anywhere with `/paste`.");

    // Still out of context!
    const logAfter = await h.engine.store.readLog(sessionId);
    expect(logAfter).toHaveLength(logBefore.length);

    // /paste posts the copied /btw response
    const pasteCb = await h.callback(pasteCmd("from /btw", { channel: { id: "C2", type: 0 } }));
    expect(pasteCb.type).toBe(4);
    expect(pasteCb.data.content).toContain("Copied side answer.");
    expect(pasteCb.data.content).toContain("from /btw");
  });
});

describe("Plain message /btw fallback", () => {
  test("replies silently without ping, stays out of context, and offers only Follow Up and Copy", async () => {
    await h.configured({ now: () => clock });
    const sessionId = await seedConversation();
    const logBefore = await h.engine.store.readLog(sessionId);

    h.adapter.plan = () => text("Plain fallback answer.");
    const before = h.posted.length;
    const m = h.message({ content: `<@${BOT.id}> /btw what port again?` });
    h.fake.dispatch("MESSAGE_CREATE", m);

    const reply = await until(() => h.posted.slice(before).find((p) => p.body.message_reference?.message_id === m.id), "plain /btw reply");
    await h.server.discord.idle();

    // Silent + no ping
    expect(reply.body.flags & SUPPRESS_NOTIFICATIONS).toBe(SUPPRESS_NOTIFICATIONS);
    expect(reply.body.allowed_mentions).toEqual({ parse: [], replied_user: false });
    expect(json(reply.body.components)).toContain("Plain fallback answer.");

    // Only Follow Up and Copy buttons (no Share dropdown)
    const followUpBtn = findComponent(reply.body.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");
    const copyBtn = findComponent(reply.body.components, (c) => c.type === ComponentType.Button && c.label === "Copy");
    const select = findComponent(reply.body.components, (c) => c.type === ComponentType.StringSelect);
    expect(followUpBtn).toBeTruthy();
    expect(copyBtn).toBeTruthy();
    expect(select).toBeUndefined();

    // Out of context
    const logAfter = await h.engine.store.readLog(sessionId);
    expect(logAfter).toHaveLength(logBefore.length);

    // Copy button works for anyone (e.g. GUEST)
    const copyCb = await h.callback(h.press(copyBtn.custom_id, GUEST));
    expect(copyCb.data.content).toBe("-# copied! transfer it anywhere with `/paste`.");
    expect(h.server.discord.store!.clipboard(GUEST.id)?.markdown).toBe("Plain fallback answer.");
  });
});
