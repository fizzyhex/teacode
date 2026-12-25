import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Author, ModelInfo } from "@teacode/protocol";
import { SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { discordHarness, EPHEMERAL, GUEST, MODEL, OWNER, until, type Harness } from "./support/discord-harness.ts";
import { sleep, type TestClient } from "./support/rpc-client.ts";

// Guests' models: the owner may use any model; everyone else gets the owner's
// list (`settings.discord.guestModels`, first = their default), on every path.

const DEEP: ModelInfo = {
  ...MODEL,
  id: "deep-test",
  displayName: "Deep Test",
  agentAlias: "Deep",
  supportsReasoning: true,
  defaultReasoning: "medium",
};
const THIRD: ModelInfo = { ...MODEL, id: "third-test", displayName: "Third Test", agentAlias: "Third" };

let h: Harness;
let owner: TestClient;
beforeEach(async () => {
  h = await discordHarness();
  h.engine.registry.registerModels([MODEL, DEEP, THIRD]);
  owner = await h.configured();
  // Guests may chat and drive in G1.
  h.server.discord.store!.setAccess("G1", "user", GUEST.id, "friend");
});
afterEach(async () => {
  await h.close();
});

const store = () => h.server.discord.store!;
const textOf = (x: unknown) => JSON.stringify(x);
const setGuestModels = (models: string[]) => owner.call("discord.guestModels.set", { models });
/** The models that answered so far, in order. */
const answeredBy = () => h.adapter.calls.map((c) => c.model.id);

let nextCommand = 0;
function command(name: string, options: Record<string, string>, over: Record<string, any> = {}) {
  const opts = Object.entries(options).map(([k, v]) => ({ name: k, type: 3, value: v }));
  let nested: unknown[] = opts;
  if (over.sub) nested = [{ name: over.sub, type: 1, options: nested }];
  if (over.group) nested = [{ name: over.group, type: 2, options: nested }];
  return h.interaction(2, { id: `cmd${++nextCommand}`, name, type: 1, options: nested }, over);
}

async function note(id: string): Promise<string> {
  const cb = await h.callback(id);
  expect(cb.type).toBe(4);
  expect(cb.data.flags & EPHEMERAL).toBe(EPHEMERAL);
  return cb.data.content as string;
}

function ask(name: string, focused: string, options: Record<string, string>, over: Record<string, any> = {}) {
  let nested: unknown[] = Object.entries(options).map(([k, v]) => ({ name: k, type: 3, value: v, ...(k === focused ? { focused: true } : {}) }));
  if (over.sub) nested = [{ name: over.sub, type: 1, options: nested }];
  if (over.group) nested = [{ name: over.group, type: 2, options: nested }];
  return h.interaction(4, { id: "cmd", name, type: 1, options: nested }, over);
}
async function choices(id: string): Promise<string[]> {
  const cb = await h.callback(id);
  expect(cb.type).toBe(8);
  return (cb.data.choices as { value: string }[]).map((c) => c.value);
}

/** A message in C1 as `user`, waiting for the bot's next post in reply to it; returns that post. */
async function say(content: string, user = GUEST) {
  const before = h.posted.length;
  const m = h.message({ author: user, content });
  h.fake.dispatch("MESSAGE_CREATE", m);
  const reply = await until(() => h.posted.slice(before).find((p) => p.body.message_reference?.message_id === m.id), "a reply");
  return { trigger: m, reply };
}

const guestAuthor: Author = { id: `discord:${GUEST.id}`, kind: "guest", name: "Guest", via: "discord", discordId: GUEST.id };

describe("the list", () => {
  test("unset: just the daemon's default model; guests may use it and nothing else", async () => {
    const refused = command("prompt", { text: "hi", model: "mock/deep-test" }, { user: GUEST });
    expect(await note(refused)).toBe("-# Deep Test is not in the models the owner allows: Claude Test.");
    expect(await engineSessions()).toBe(0);

    const ok = command("prompt", { text: "hi", model: "mock/claude-test" }, { user: GUEST });
    expect((await h.callback(ok)).type).toBe(4);
    await until(() => answeredBy().length > 0, "an answer");
    expect(answeredBy()).toEqual(["claude-test"]);
  });

  test("set: in order, models that are gone are skipped, and it's in the settings the clients get", async () => {
    const status = (await setGuestModels(["mock/deep-test", "mock/gone", "mock/third-test", "mock/deep-test"])) as { guestModels: string[] };
    // The status shows the list in effect (the gone model isn't); settings keep what the owner set.
    expect(status.guestModels).toEqual(["mock/deep-test", "mock/third-test"]);
    const settings = (await owner.call("settings.get", {})) as { discord: { guestModels: string[] } };
    expect(settings.discord.guestModels).toEqual(["mock/deep-test", "mock/gone", "mock/third-test"]);
    expect(h.server.discord.guestModels().map((m) => m.id)).toEqual(["deep-test", "third-test"]);

    // Nothing valid left: back to the daemon's default.
    await setGuestModels(["mock/gone"]);
    expect(h.server.discord.guestModels().map((m) => m.id)).toEqual(["claude-test"]);
    await setGuestModels([]);
    expect(((await owner.call("settings.get", {})) as { discord: { guestModels?: string[] } }).discord.guestModels).toBeUndefined();
    expect(h.server.discord.guestModels().map((m) => m.id)).toEqual(["claude-test"]);
  });

  test("turning the bot off and on keeps it", async () => {
    await setGuestModels(["mock/deep-test"]);
    await owner.call("discord.disable", {});
    const identified = h.fake.waitForIdentify();
    await owner.call("discord.enable", {});
    await identified;
    expect(h.server.discord.guestModels().map((m) => m.id)).toEqual(["deep-test"]);
  });
});

async function engineSessions(): Promise<number> {
  await sleep(100);
  return (await h.engine.listSessions()).length;
}

describe("/prompt, /thread and the form", () => {
  beforeEach(async () => {
    await setGuestModels(["mock/deep-test", "mock/claude-test"]);
  });

  test("a guest's model outside the list is refused, in /prompt and /thread; the owner's isn't", async () => {
    expect(await note(command("prompt", { text: "hi", model: "mock/third-test" }, { user: GUEST }))).toBe(
      "-# Third Test is not in the models the owner allows: Deep Test, Claude Test.",
    );
    expect(await note(command("thread", { text: "hi", model: "mock/third-test" }, { user: GUEST }))).toContain("Third Test is not in the models");
    expect(await engineSessions()).toBe(0);

    const ok = command("prompt", { text: "hi", model: "mock/third-test" }, { user: OWNER });
    expect((await h.callback(ok)).type).toBe(4);
    await until(() => answeredBy().length > 0, "an answer");
    expect(answeredBy()).toEqual(["third-test"]);
  });

  test("the /prompt form offers a guest only the list; the owner everything", async () => {
    const asGuest = await h.callback(command("prompt", {}, { user: GUEST }));
    expect(asGuest.type).toBe(9);
    const options = (cb: Record<string, any>) => cb.data.components.find((c: any) => c.label === "Model").component.options.map((o: any) => o.value);
    // The model answering now comes first.
    expect(options(asGuest)).toEqual(["mock/claude-test", "mock/deep-test"]);
    const asOwner = await h.callback(command("prompt", {}, { user: OWNER }));
    expect(options(asOwner).sort()).toEqual(["mock/claude-test", "mock/deep-test", "mock/third-test"]);

    // A submit that names another model anyway (a form is the client's to fake) is refused too.
    const submit = h.interaction(
      5,
      {
        custom_id: asGuest.data.custom_id,
        components: [
          { type: 18, id: 1, component: { type: 4, custom_id: "text", value: "hi" } },
          { type: 18, id: 2, component: { type: 3, custom_id: "model", values: ["mock/third-test"] } },
        ],
      },
      { user: GUEST },
    );
    expect(await note(submit)).toContain("Third Test is not in the models");
  });

  test("autocomplete: a guest sees the list, the owner every model", async () => {
    expect((await choices(ask("prompt", "model", { model: "" }, { user: GUEST }))).sort()).toEqual(["mock/claude-test", "mock/deep-test"]);
    expect(await choices(ask("prompt", "model", { model: "third" }, { user: GUEST }))).toEqual([]);
    expect(await choices(ask("session", "model", { model: "" }, { user: GUEST, sub: "model" }))).not.toContain("mock/third-test");
    expect(await choices(ask("prompt", "model", { model: "" }, { user: OWNER }))).toContain("mock/third-test");
  });
});

describe("/session model", () => {
  test("a guest picks only from the list, and the pick is everyone's; the owner picks anything", async () => {
    await setGuestModels(["mock/deep-test"]);
    expect(await note(command("session", { model: "mock/third-test" }, { user: GUEST, sub: "model" }))).toContain("Third Test is not in the models");
    expect(store().scope("C1")).toBeFalsy();

    const ok = await h.callback(command("session", { model: "mock/deep-test" }, { user: GUEST, sub: "model" }));
    expect(textOf(ok.data)).toContain("Switched to");
    const { sessionId } = store().scope("C1")!;
    expect(store().defaultMention(sessionId)).toMatchObject({ model: "deep-test" });

    const owned = await h.callback(command("session", { model: "mock/third-test" }, { user: OWNER, sub: "model" }));
    expect(textOf(owned.data)).toContain("Switched to");
    expect(store().defaultMention(sessionId)).toMatchObject({ model: "third-test" });
  });
});

describe("messages", () => {
  test("a guest typing a model outside the list is refused, quietly; no model runs", async () => {
    await setGuestModels(["mock/deep-test"]);
    const { reply } = await say("<@100> @Third what do you think?");
    expect(reply.body.flags & SUPPRESS_NOTIFICATIONS).toBeTruthy();
    expect(textOf(reply.body.content)).toContain("-# Third Test is not in the models the owner allows: Deep Test.");
    await sleep(100);
    expect(answeredBy()).toEqual([]);
  });

  test("a guest's leading @model inside the list works", async () => {
    await setGuestModels(["mock/deep-test", "mock/claude-test"]);
    await say(`<@100> @Deep what do you think?`);
    expect(answeredBy()).toEqual(["deep-test"]);
  });

  test("a guest in a session whose model isn't allowed is answered by the guests' default; an allowed one keeps its model", async () => {
    await setGuestModels(["mock/deep-test", "mock/claude-test"]);
    // The owner moves the channel's session to a model guests may not use.
    await h.callback(command("session", { model: "mock/third-test" }, { user: OWNER, sub: "model" }));
    await say("<@100> are you there?");
    expect(answeredBy()).toEqual(["deep-test"]);

    // The owner is still answered by the session's model.
    await say("<@100> and you?", OWNER);
    expect(answeredBy()).toEqual(["deep-test", "third-test"]);

    // Inside the list, the session's model stays.
    await h.callback(command("session", { model: "mock/claude-test" }, { user: OWNER, sub: "model" }));
    await say("<@100> again", GUEST);
    expect(answeredBy().at(-1)).toBe("claude-test");
  });

  test("unset: a guest is answered by the daemon's default whatever the session picked", async () => {
    await h.callback(command("session", { model: "mock/third-test" }, { user: OWNER, sub: "model" }));
    await say("<@100> hi");
    expect(answeredBy()).toEqual(["claude-test"]);
  });

  test("the owner may name any model", async () => {
    await setGuestModels(["mock/deep-test"]);
    await say("<@100> @Third hello", OWNER);
    expect(answeredBy()).toEqual(["third-test"]);
  });
});

describe("agents on a guest's turn", () => {
  const ownerAuthor: Author = { id: "owner", kind: "owner", name: "Owner", via: "discord", discordId: OWNER.id };

  /** A turn held open by `author`'s message, so `act` runs while it's in flight. */
  async function duringTurn(author: typeof GUEST, act: (sessionId: string) => Promise<void>) {
    const before = h.adapter.calls.length;
    h.adapter.gated = true;
    const m = h.message({ author, content: "<@100> work on it" });
    h.fake.dispatch("MESSAGE_CREATE", m);
    await until(() => h.adapter.calls.length > before, "the turn to start");
    const { sessionId } = store().scope("C1")!;
    try {
      await act(sessionId);
    } finally {
      h.adapter.release();
    }
    await h.server.discord.idle();
  }

  beforeEach(async () => {
    await setGuestModels(["mock/claude-test", "mock/deep-test"]);
  });

  test("tc delegate --model outside the list is refused to the agent; inside it, and for the owner, it runs", async () => {
    await duringTurn(GUEST, async (sessionId) => {
      const refused = await h.engine.delegateSubagent({ sessionId, prompt: "look", model: "mock/third-test" });
      expect(refused.isError).toBe(true);
      expect(refused.content).toBe(
        "Delegate error: This turn was prompted on Discord by a friend; Third Test is not in the models the owner allows: Claude Test, Deep Test.",
      );
      expect(refused.subagentId).toBeUndefined();
      // No model said: the turn's own, which is in the list.
      h.adapter.gated = false;
      const ok = await h.engine.delegateSubagent({ sessionId, prompt: "look", model: "mock/deep-test" });
      expect(ok.isError).toBeFalsy();
    });
    expect(answeredBy()).toContain("deep-test");
    expect(answeredBy()).not.toContain("third-test");
  });

  test("tc delegate --model on the owner's turn reaches any model", async () => {
    await duringTurn(OWNER, async (sessionId) => {
      h.adapter.gated = false;
      const ok = await h.engine.delegateSubagent({ sessionId, prompt: "look", model: "mock/third-test" });
      expect(ok.isError).toBeFalsy();
    });
    expect(answeredBy()).toContain("third-test");
  });

  test("tc delegate --to can't use a subagent whose model the guest may not reach", async () => {
    let sub = "";
    await duringTurn(OWNER, async (sessionId) => {
      h.adapter.gated = false;
      sub = (await h.engine.delegateSubagent({ sessionId, prompt: "look", model: "mock/third-test" })).subagentId!;
    });
    // Later a guest's turn tries to message it.
    await duringTurn(GUEST, async (sessionId) => {
      const calls = h.adapter.calls.length;
      const refused = await h.engine.messageSubagent({ sessionId, to: sub, prompt: "more" });
      expect(refused.isError).toBe(true);
      expect(refused.content).toContain("Third Test is not in the models the owner allows");
      expect(h.adapter.calls).toHaveLength(calls);
    });
  });

  test("tc switch to a ticket outside the list is refused, and the ticket stays; on the owner's turn it switches", async () => {
    const ticketFor = (sessionId: string, author: Author) =>
      h.engine.switchTickets.mint({
        sessionId,
        target: { agent: "Third", provider: "mock", model: "third-test" },
        targetLabel: "Third Test",
        originText: "hello",
        author,
        group: h.engine.switchTickets.newGroup(),
        kind: "mention",
      });

    await duringTurn(GUEST, async (sessionId) => {
      const t = ticketFor(sessionId, guestAuthor);
      const refused = await h.engine.switchResponder({ sessionId, ticket: t.id });
      expect(refused.ok).toBe(false);
      expect(refused.content).toBe(
        "This turn was prompted on Discord by a friend; Third Test is not in the models the owner allows: Claude Test, Deep Test.",
      );
      expect(h.engine.switchTickets.get(t.id)?.state).toBe("open");
    });

    await duringTurn(OWNER, async (sessionId) => {
      const t = ticketFor(sessionId, ownerAuthor);
      const taken = await h.engine.switchResponder({ sessionId, ticket: t.id });
      expect(taken.ok).toBe(true);
    });
  });
});

describe("/teacode models", () => {
  const models = (sub: string, options: Record<string, string> = {}, user = OWNER) => command("teacode", options, { user, group: "models", sub });
  const keys = () => h.server.discord.guestModels().map((m) => `${m.provider}/${m.id}`);

  test("only the owner may; a guest with drive access is refused", async () => {
    for (const sub of ["list", "add", "remove", "default"]) {
      expect(await note(models(sub, sub === "list" ? {} : { model: "mock/deep-test" }, GUEST))).toBe("-# Only the owner can do that.");
    }
    expect(keys()).toEqual(["mock/claude-test"]);
  });

  test("default ends the model picked with /session model, until one is picked again", async () => {
    await say("hi", OWNER);
    const sessionModel = (model: string) => h.callback(command("session", { model }, { user: OWNER, sub: "model" }));
    await sessionModel("mock/third-test");
    await say("again", OWNER);
    await note(models("default", { model: "mock/deep-test" }));
    await say("and now", OWNER);
    await sessionModel("mock/third-test");
    await say("picked again", OWNER);
    expect(answeredBy()).toEqual(["claude-test", "third-test", "deep-test", "third-test"]);
  });

  test("list, add, default and remove edit the list as it is in effect", async () => {
    expect(textOf((await h.callback(models("list"))).data.content)).toContain("Claude Test (default)");

    // The daemon's default stays when the owner adds to the unset list.
    expect(await note(models("add", { model: "mock/deep-test" }))).toBe("-# Added Deep Test");
    expect(keys()).toEqual(["mock/claude-test", "mock/deep-test"]);
    expect(await note(models("add", { model: "mock/deep-test" }))).toBe("-# Deep Test is already in the list.");
    expect(await note(models("add", { model: "mock/nope" }))).toBe("-# No model called mock/nope.");

    expect(await note(models("default", { model: "mock/deep-test" }))).toBe("-# Deep Test is the default now, for you and friends, in every session");
    // The owner's own sessions too, wherever no model was picked.
    expect(h.engine.registry.resolveMention(undefined)?.model.id).toBe("deep-test");
    expect(keys()).toEqual(["mock/deep-test", "mock/claude-test"]);
    const listed = await note(models("list"));
    expect(listed.split("\n")).toEqual(["-# Deep Test (default)", "-# Claude Test"]);

    // `default` takes in a model that isn't there yet.
    await note(models("default", { model: "mock/third-test" }));
    expect(keys()).toEqual(["mock/third-test", "mock/deep-test", "mock/claude-test"]);

    expect(await note(models("remove", { model: "mock/third-test" }))).toBe("-# removed Third Test.");
    expect(await note(models("remove", { model: "mock/third-test" }))).toBe("-# Third Test isn't in the list.");
    expect(keys()).toEqual(["mock/deep-test", "mock/claude-test"]);

    // The settings the PWA and desktop read follow.
    const settings = (await owner.call("settings.get", {})) as { discord: { guestModels: string[] } };
    expect(settings.discord.guestModels).toEqual(["mock/deep-test", "mock/claude-test"]);
  });

  test("remove offers only the list; add and default offer every model", async () => {
    await setGuestModels(["mock/deep-test"]);
    expect(await choices(ask("teacode", "model", { model: "" }, { user: OWNER, group: "models", sub: "remove" }))).toEqual(["mock/deep-test"]);
    expect((await choices(ask("teacode", "model", { model: "" }, { user: OWNER, group: "models", sub: "add" }))).sort()).toEqual([
      "mock/claude-test",
      "mock/deep-test",
      "mock/third-test",
    ]);
    // A guest gets no suggestions here: it isn't theirs to run.
    expect(await choices(ask("teacode", "model", { model: "" }, { user: GUEST, group: "models", sub: "add" }))).toEqual([]);
  });
});
