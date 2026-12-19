import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ComponentType, InteractionType } from "discord-api-types/v10";
import type { ModelInfo } from "@teacode/protocol";
import type { StreamChunk } from "../models/types.ts";
import { BTW_TOKEN_TTL_MS } from "../discord/commands/btw.ts";
import { COLLAPSIBLE, COLLAPSIBLE_LABEL_CHARS, IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/components.ts";
import { BOT, discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";

let h: Harness;
let clock: number;

beforeEach(async () => {
  h = await discordHarness();
  clock = Date.now();
  // Route DM creation for token-expiry DM handoff tests.
  h.fake.route("POST", "/users/@me/channels", () => ({ id: "DM1", type: 1 }));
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

const bashCall = (id: string, command: string): StreamChunk[] => [
  { type: "tool_call_start", id, name: "bash" },
  { type: "tool_call_done", id, name: "bash", arguments: { command, title: "Check staging port" } },
  { type: "done", stopReason: "tool_use" },
];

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

/** Dispatch `/btw <question>`, wait for ephemeral defer + final `@original` edit containing Follow Up. */
async function runBtw(question: string, over: Record<string, any> = {}): Promise<{ id: string; defer: Record<string, any>; reply: Record<string, any> }> {
  const id = btwCmd(question, over);
  const defer = await h.callback(id);
  const reply = await until(
    () => h.followups.get(`tok-${id}`)?.find((f) => findComponent(f.components ?? [], (c) => c.type === ComponentType.Button && c.label === "Follow Up")),
    "/btw final reply",
  );
  return { id, defer, reply };
}

describe("/btw slash command", () => {
  test("defers ephemerally, runs with tools & normal context, hides from UI subagents, and stays out of session.jsonl", async () => {
    await h.configured({ now: () => clock });
    const reg = h.fake.callsTo("PUT", "/applications/555/commands")[0]?.body as Array<{ name: string }>;
    expect(reg.some((c) => c.name === "btw")).toBe(true);

    const sessionId = await seedConversation();
    const logBefore = await h.engine.store.readLog(sessionId);

    h.adapter.plan = () => text("Port **8787**.");
    const callIdx = h.adapter.calls.length;
    const { defer, reply } = await runBtw("What port did we pick?");

    // Deferred ephemerally, then edited @original with V2 answer
    expect(defer.type).toBe(5);
    expect(defer.data.flags).toBe(EPHEMERAL);
    expect(reply.flags & IS_COMPONENTS_V2).toBe(IS_COMPONENTS_V2);
    expect(json(reply.components)).toContain("Port **8787**.");

    // Follow Up button + Share dropdown with exact strings and icons
    const followUp = findComponent(reply.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");
    expect(followUp).toBeTruthy();
    const select = findComponent(reply.components, (c) => c.type === ComponentType.StringSelect);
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

    // Model saw the conversation read-only AND has normal tools available
    const sideReq = h.adapter.calls[callIdx]!;
    expect(sideReq.tools.length).toBeGreaterThan(0);
    expect(json(sideReq.messages)).toContain("port 8787");
    expect(json(sideReq.messages)).toContain("What port did we pick?");

    // Hidden from desktop/PWA subagent list
    const detail = await h.engine.getSession(sessionId);
    expect(detail?.subagents ?? []).toHaveLength(0);
    expect(await h.engine.store.listSubagentMetas(sessionId)).toHaveLength(0);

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

  test("uses the session's model at its normal reasoning, not forced low", async () => {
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
    await runBtw("Quick check?");
    expect(h.adapter.calls[callIdx]!.model.id).toBe("claude-reason");
    expect(h.adapter.calls[callIdx]!.reasoning).toBe("high");
    expect(h.adapter.calls[callIdx]!.tools.length).toBeGreaterThan(0);
  });

  test("runs tools, streams progress edits onto the ephemeral message, and attaches Details", async () => {
    await h.configured({ now: () => clock, progressEditGapMs: 5 });
    const sessionId = await seedConversation();

    let step = 0;
    h.adapter.plan = () => {
      step++;
      if (step === 1) return bashCall("tc1", "echo 8787");
      return text("Confirmed via bash: port **8787**.");
    };

    const { id, reply } = await runBtw("Check the port with bash");
    const edits = h.followups.get(`tok-${id}`) ?? [];
    // At least one progress edit before the final answer
    expect(edits.length).toBeGreaterThanOrEqual(2);
    expect(json(edits[0])).toContain("Check staging port");
    expect(json(reply.components)).toContain("Confirmed via bash: port **8787**.");

    // Details button appears beside Follow Up and shows the tool run ephemerally
    const detailsBtn = findComponent(reply.components, (c) => c.type === ComponentType.Button && String(c.custom_id).startsWith("tc:btw:d:"));
    expect(detailsBtn).toBeTruthy();
    const detailsCb = await h.callback(h.press(detailsBtn.custom_id, OWNER));
    expect(detailsCb.type).toBe(4);
    expect(detailsCb.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(json(detailsCb.data.components)).toContain("Check staging port");

    // Still completely out of the main session's log
    const mainLog = await h.engine.store.readLog(sessionId);
    expect(json(mainLog)).not.toContain("Confirmed via bash");
  });

  test("answers immediately even while a main turn is actively running", async () => {
    await h.configured({ now: () => clock });
    await seedConversation();

    h.adapter.gated = true;
    const m = h.message({ content: `<@${BOT.id}> Do a long task.` });
    h.fake.dispatch("MESSAGE_CREATE", m);
    await until(() => h.adapter.calls.length >= 2, "main turn started");

    h.adapter.gated = false;
    h.adapter.plan = () => text("Side answer while busy!");
    const { reply } = await runBtw("Quick question while you work?");
    expect(json(reply.components)).toContain("Side answer while busy!");

    h.adapter.release();
    await h.server.discord.idle();
  });

  test("reads the asker's personal session when they have one", async () => {
    await h.configured({ now: () => clock });
    await seedConversation("Channel secret is ALPHA.", "Channel noted.");

    await h.callback(h.interaction(2, { id: "cmd-p", name: "personal", type: 1, options: [] }));
    const mPersonal = h.message({ content: `<@${BOT.id}> Personal secret is OMEGA.` });
    h.adapter.plan = () => text("Personal noted.");
    const before = h.posted.length;
    h.fake.dispatch("MESSAGE_CREATE", mPersonal);
    await until(() => h.posted.slice(before).find((p) => p.body.message_reference?.message_id === mPersonal.id), "personal reply");
    await h.server.discord.idle();

    const callIdx = h.adapter.calls.length;
    h.adapter.plan = () => text("OMEGA.");
    await runBtw("What is the secret?");
    const sideReq = h.adapter.calls[callIdx]!;
    expect(json(sideReq.messages)).toContain("OMEGA");
    expect(json(sideReq.messages)).not.toContain("ALPHA");
  });

  test("long run outliving the 15-minute token warns on @original and delivers the answer by DM", async () => {
    // Shorten tokenLifeMs via answerOnlyMs so the handoff triggers while the tool call is gated.
    await h.configured({ now: () => clock, answerOnlyMs: 80 });
    await seedConversation();

    h.adapter.gated = true;
    h.adapter.plan = () => text("Late finished answer.");
    const id = btwCmd("Do a very long lookup");
    await h.callback(id);

    // Wait for the 14-min handoff warning to land on @original
    const warning = await until(
      () => h.followups.get(`tok-${id}`)?.find((f) => json(f).includes("DM you the answer")),
      "DM handoff warning",
    );
    expect(json(warning)).toContain("15-minute window");

    // Let the run finish: answer should arrive in DM1
    const beforePosts = h.posted.length;
    h.adapter.release();
    const dmPost = await until(() => h.posted.slice(beforePosts).find((p) => p.channel === "DM1"), "DM delivery");
    expect(json(dmPost.body.components)).toContain("Late finished answer.");
    expect(findComponent(dmPost.body.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up")).toBeTruthy();
  });
});

describe("Follow Up modal and token expiry", () => {
  test("Follow Up continues the same side history, can run tools, and updates the ephemeral message in place", async () => {
    await h.configured({ now: () => clock });
    await seedConversation();

    h.adapter.plan = () => text("This is a rather wordy initial explanation of port 8787.");
    const { reply } = await runBtw("Explain the port");
    const followUpBtn = findComponent(reply.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");

    const modalCb = await h.callback(h.press(followUpBtn.custom_id, OWNER));
    expect(modalCb.type).toBe(9);
    expect(modalCb.data.custom_id).toMatch(/^tc:btw:m:/);

    // Follow Up runs a tool and refines using the same side history
    let step = 0;
    h.adapter.plan = () => {
      step++;
      if (step === 1) return bashCall("tc-fu", "echo ok");
      return text("Port 8787 (verified).");
    };
    const callIdx = h.adapter.calls.length;
    const submitId = modalSubmit(modalCb.data.custom_id, "verify and tighten");
    const ack = await h.callback(submitId);
    expect(ack.type).toBe(6);

    const patch = await until(
      () => h.followups.get(`tok-${submitId}`)?.find((f) => json(f).includes("Port 8787 (verified).")),
      "refined ephemeral edit",
    );
    expect(findComponent(patch.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up")).toBeTruthy();
    expect(findComponent(patch.components, (c) => c.type === ComponentType.StringSelect)).toBeTruthy();

    // Refine call saw the previous /btw exchange AND had tools available
    const refineReq = h.adapter.calls[callIdx]!;
    expect(refineReq.tools.length).toBeGreaterThan(0);
    expect(json(refineReq.messages)).toContain("Explain the port");
    expect(json(refineReq.messages)).toContain("wordy initial explanation");
    expect(json(refineReq.messages)).toContain("verify and tighten");
  });

  test("expired 15-minute token returns a plain fresh ephemeral reply on Follow Up", async () => {
    await h.configured({ now: () => clock });
    await seedConversation();
    h.adapter.plan = () => text("Initial answer.");
    const { reply } = await runBtw("Quick Q");
    const followUpBtn = findComponent(reply.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");

    clock += BTW_TOKEN_TTL_MS + 1_000;

    const expired = await h.callback(h.press(followUpBtn.custom_id, OWNER));
    expect(expired.type).toBe(4);
    expect(expired.data.flags).toBe(EPHEMERAL);
    expect(expired.data.content).toContain("expired");
    expect(expired.data.content).toContain("15 minutes");
  });

  test("Follow Up works after a daemon restart within the 15-minute window, and reports expiry if modal is submitted after 15 minutes", async () => {
    const client = await h.configured({ now: () => clock });
    await seedConversation();
    h.adapter.plan = () => text("First draft.");
    const { reply } = await runBtw("Draft a note");
    const followUpBtn = findComponent(reply.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");

    await client.call("discord.disable", {});
    const reidentified = h.fake.waitForIdentify();
    await client.call("discord.enable", {});
    await reidentified;

    const modalCb = await h.callback(h.press(followUpBtn.custom_id, OWNER));
    expect(modalCb.type).toBe(9);

    clock += BTW_TOKEN_TTL_MS + 1_000;
    const lateSubmit = await h.callback(modalSubmit(modalCb.data.custom_id, "shorter please"));
    expect(lateSubmit.type).toBe(4);
    expect(lateSubmit.data.flags).toBe(EPHEMERAL);
    expect(lateSubmit.data.content).toContain("expired");
  });
});

describe("Share dropdown options", () => {
  test("Share dropdown stays after every option; context note is added once per answer version and again after Follow Up", async () => {
    await h.configured({ now: () => clock });
    const sessionId = await seedConversation();

    const longQuestion = "Why does the staging server use port 8787 instead of the standard port 8080 when running behind our reverse proxy in production?";
    h.adapter.plan = () => text("Because 8080 is taken by the health monitor.");
    const { reply } = await runBtw(longQuestion);
    const select = findComponent(reply.components, (c) => c.type === ComponentType.StringSelect);
    const followUpBtn = findComponent(reply.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");

    // 1st share: Share as Collapsible
    const before1 = h.posted.length;
    const share1 = await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["collapsible"] }),
    );
    const post1 = await until(() => h.posted.slice(before1).find((p) => p.channel === "C1"), "collapsible post");
    expect(post1.body.flags & IS_COMPONENTS_V2).toBe(IS_COMPONENTS_V2);
    const card = post1.body.components[0];
    expect(card.type).toBe(COLLAPSIBLE);
    expect(card.items[0].label.length).toBeLessThanOrEqual(COLLAPSIBLE_LABEL_CHARS);
    expect(card.items[0].label).toContain("Owner Person asked /btw:");
    expect(json(card.items[0].components)).toContain("8080 is taken by the health monitor.");

    // Ephemeral copy shows "Shared to the channel." AND keeps the Share dropdown!
    expect(share1.type).toBe(7);
    expect(json(share1.data.components)).toContain("Shared to the channel.");
    expect(findComponent(share1.data.components, (c) => c.type === ComponentType.StringSelect)).toBeTruthy();

    // Exactly 1 context note added
    const notes1 = (await h.engine.store.readLog(sessionId)).filter((e) => e.type === "note" && e.note.includes("shared a /btw"));
    expect(notes1).toHaveLength(1);

    // 2nd share of the SAME answer (Share as Button): posts again, keeps dropdown, does NOT add a second context note
    const before2 = h.posted.length;
    const share2 = await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["button"] }),
    );
    const post2 = await until(() => h.posted.slice(before2).find((p) => p.channel === "C1"), "second share post");
    expect(findComponent(post2.body.components, (c) => c.type === ComponentType.Button && c.label === "View Response")).toBeTruthy();
    expect(findComponent(share2.data.components, (c) => c.type === ComponentType.StringSelect)).toBeTruthy();

    const notes2 = (await h.engine.store.readLog(sessionId)).filter((e) => e.type === "note" && e.note.includes("shared a /btw"));
    expect(notes2).toHaveLength(1);

    // Copy still works after public shares
    const copyCb = await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["copy"] }),
    );
    expect(copyCb.data.content).toBe("-# copied! transfer it anywhere with `/paste`.");

    // Follow Up refines to a new answer version -> sharing again DOES add a second context note!
    const modalCb = await h.callback(h.press(followUpBtn.custom_id, OWNER));
    h.adapter.plan = () => text("Updated: 8080 is reserved for health checks.");
    const submitId = modalSubmit(modalCb.data.custom_id, "make it punchier");
    await h.callback(submitId);
    await until(() => h.followups.get(`tok-${submitId}`)?.find((f) => json(f).includes("Updated: 8080")), "refined answer");

    await h.callback(h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["collapsible"] }));
    const notes3 = (await h.engine.store.readLog(sessionId)).filter((e) => e.type === "note" && e.note.includes("shared a /btw"));
    expect(notes3).toHaveLength(2);
    expect(notes3[1]!.type === "note" ? notes3[1]!.note : "").toContain("Updated: 8080 is reserved for health checks.");
  });

  test("Share as Button View Response works after 15-min expiry and daemon restart", async () => {
    const client = await h.configured({ now: () => clock });
    const sessionId = await seedConversation();

    h.adapter.plan = () => text("Secret port details: **8787**.");
    const { reply } = await runBtw("Port details?");
    const select = findComponent(reply.components, (c) => c.type === ComponentType.StringSelect);

    const beforePosts = h.posted.length;
    await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["button"] }),
    );
    const publicPost = await until(() => h.posted.slice(beforePosts).find((p) => p.channel === "C1"), "button share post");
    expect(json(publicPost.body)).toContain("Owner Person asked /btw: Port details?");
    const viewBtn = findComponent(publicPost.body.components, (c) => c.type === ComponentType.Button && c.label === "View Response");
    expect(viewBtn).toBeTruthy();

    const log = await h.engine.store.readLog(sessionId);
    expect(log.some((e) => e.type === "note" && e.note.includes("Secret port details: **8787**."))).toBe(true);

    clock += BTW_TOKEN_TTL_MS + 60_000;
    await client.call("discord.disable", {});
    const reidentified = h.fake.waitForIdentify();
    await client.call("discord.enable", {});
    await reidentified;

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
    const { reply } = await runBtw("Give me a snippet");
    const select = findComponent(reply.components, (c) => c.type === ComponentType.StringSelect);

    const copyCb = await h.callback(
      h.press(select.custom_id, OWNER, { component_type: ComponentType.StringSelect, values: ["copy"] }),
    );
    expect(copyCb.type).toBe(4);
    expect(copyCb.data.flags).toBe(EPHEMERAL);
    expect(copyCb.data.content).toBe("-# copied! transfer it anywhere with `/paste`.");

    const logAfter = await h.engine.store.readLog(sessionId);
    expect(logAfter).toHaveLength(logBefore.length);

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

    expect(reply.body.flags & SUPPRESS_NOTIFICATIONS).toBe(SUPPRESS_NOTIFICATIONS);
    expect(reply.body.allowed_mentions).toEqual({ parse: [], replied_user: false });
    expect(json(reply.body.components)).toContain("Plain fallback answer.");

    const followUpBtn = findComponent(reply.body.components, (c) => c.type === ComponentType.Button && c.label === "Follow Up");
    const copyBtn = findComponent(reply.body.components, (c) => c.type === ComponentType.Button && c.label === "Copy");
    const select = findComponent(reply.body.components, (c) => c.type === ComponentType.StringSelect);
    expect(followUpBtn).toBeTruthy();
    expect(copyBtn).toBeTruthy();
    expect(select).toBeUndefined();

    const logAfter = await h.engine.store.readLog(sessionId);
    expect(logAfter).toHaveLength(logBefore.length);

    const copyCb = await h.callback(h.press(copyBtn.custom_id, GUEST));
    expect(copyCb.data.content).toBe("-# copied! transfer it anywhere with `/paste`.");
    expect(h.server.discord.store!.clipboard(GUEST.id)?.markdown).toBe("Plain fallback answer.");
  });
});
