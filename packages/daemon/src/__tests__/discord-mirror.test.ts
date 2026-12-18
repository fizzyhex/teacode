import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { discordHarness, OWNER, text, until, type Harness } from "./support/discord-harness.ts";
import { foldName, impersonates } from "../discord/mirror.ts";
import { sleep, TestClient } from "./support/rpc-client.ts";

// Webhook mirroring (P6b): a message sent from the PWA or desktop into a
// Discord-bound session shows in its channel, as its writer, and is the turn's
// trigger there.

let h: Harness;
let c: TestClient;
let webhookPosts: { hook: string; query: URLSearchParams; body: Record<string, any>; id: string }[];
let webhooksMade: number;
let nextId: number;

beforeEach(async () => {
  h = await discordHarness();
  webhookPosts = [];
  webhooksMade = 0;
  nextId = 70_000;
  h.fake.route("GET", "/users/:id", (ctx) => ({ id: ctx.params.id, username: "owner", global_name: "Owner Person", avatar: "abc123" }));
  h.fake.route("POST", "/channels/:id/webhooks", () => {
    webhooksMade++;
    return { id: `W${webhooksMade}`, token: `wtok${webhooksMade}`, type: 1, application_id: "555", channel_id: "C1" };
  });
  // Webhook executions, apart from interaction follow-ups (those use the application id).
  h.fake.route("POST", "/webhooks/:app/:token", (ctx) => {
    if (ctx.params.app === "555") {
      h.followups.set(ctx.params.token!, [...(h.followups.get(ctx.params.token!) ?? []), ctx.body as Record<string, any>]);
      return { id: String(++nextId) };
    }
    const body = (ctx.body instanceof FormData ? JSON.parse(String(ctx.body.get("payload_json"))) : ctx.body) as Record<string, any>;
    const id = String(++nextId);
    webhookPosts.push({ hook: ctx.params.app!, query: ctx.query, body, id });
    return { id, channel_id: "C1", webhook_id: ctx.params.app };
  });
});
afterEach(async () => {
  await h.close();
});

/** A Discord mention makes (and binds) the channel's session; returns its id once answered. */
async function boundSession(): Promise<string> {
  c = await h.configured();
  h.adapter.plan = () => text("Hi from Discord's side.");
  const m = h.message();
  h.fake.dispatch("MESSAGE_CREATE", m);
  await until(() => h.posted.find((p) => p.body.message_reference?.message_id === m.id), "first answer");
  await h.server.discord.idle();
  const [session] = await h.engine.listSessions();
  return session!.id;
}

/** Send from the app (the owner's device) and wait for the answer to land. */
async function sendFromApp(sessionId: string, words: string): Promise<void> {
  h.adapter.plan = () => text("Answered the app.");
  await c.call("chat.send", { sessionId, text: words });
  await until(() => h.posted.find((p) => JSON.stringify(p.body).includes("Answered the app.")), "answer to the app's message");
  await h.server.discord.idle();
}

describe("mirroring", () => {
  test("an owner message from the app goes through the channel's webhook as the owner, and the answer replies to it", async () => {
    const sessionId = await boundSession();
    await sendFromApp(sessionId, "Sent from **the app**");

    expect(webhooksMade).toBe(1);
    expect(webhookPosts).toHaveLength(1);
    const post = webhookPosts[0]!;
    expect(post.hook).toBe("W1");
    expect(post.query.get("with_components")).toBe("true");
    expect(post.query.get("wait")).toBe("true");
    expect(post.body).toMatchObject({
      username: "Owner Person",
      avatar_url: `https://cdn.discordapp.com/avatars/${OWNER.id}/abc123.png?size=128`,
      flags: SUPPRESS_NOTIFICATIONS,
      content: "Sent from **the app**",
      allowed_mentions: { parse: [] },
    });
    expect(h.server.discord.store!.message(post.id)).toMatchObject({ role: "mirror", sessionId, channelId: "C1" });

    // The trigger: the answer replies to it; it started the turn, so no reaction went on it.
    const answer = h.posted.find((p) => JSON.stringify(p.body).includes("Answered the app."))!;
    expect(answer.body.message_reference?.message_id).toBe(post.id);
    expect(h.fake.callsTo("PUT", `/channels/C1/messages/${post.id}/reactions/:e/@me`)).toHaveLength(0);

    // The owner's name is fetched once; the webhook is reused.
    await sendFromApp(sessionId, "Again");
    expect(webhooksMade).toBe(1);
    expect(webhookPosts).toHaveLength(2);
    expect(h.fake.callsTo("GET", `/users/${OWNER.id}`)).toHaveLength(1);
  });

  test("into a personal session (no channel bound to it): its channel, and the answer replies to it", async () => {
    await boundSession();
    const personal = h.interaction(2, { id: "cmd", name: "personal", type: 1, options: [] });
    await h.callback(personal);
    h.adapter.plan = () => text("In my own session.");
    h.fake.dispatch("MESSAGE_CREATE", h.message({ content: `<@100> mine now` }));
    await until(() => h.posted.find((p) => JSON.stringify(p.body).includes("In my own session.")), "the personal answer");
    await h.server.discord.idle();
    const own = (await h.engine.listSessions()).find((s) => s.title === "Owner Person in #general")!;
    expect(h.server.discord.store!.scopesOf(own.id)).toEqual([]);
    await sendFromApp(own.id, "From the app, to my own session");
    const post = webhookPosts.find((p) => p.body.content === "From the app, to my own session")!;
    expect(post).toBeDefined();
    const answer = h.posted.find((p) => JSON.stringify(p.body).includes("Answered the app."))!;
    expect(answer.channel).toBe("C1");
    expect(answer.body.message_reference?.message_id).toBe(post.id);
  });

  test("without Manage Webhooks it falls back to a silent bot message that says who wrote it", async () => {
    h.fake.route("POST", "/channels/:id/webhooks", () => Response.json({ message: "Missing Permissions", code: 50013 }, { status: 403 }));
    const sessionId = await boundSession();
    await sendFromApp(sessionId, "No webhook here");

    expect(webhookPosts).toHaveLength(0);
    const fallback = h.posted.find((p) => JSON.stringify(p.body).includes("No webhook here"))!;
    expect(fallback.body.flags).toBe(SUPPRESS_NOTIFICATIONS);
    expect(fallback.body.allowed_mentions).toEqual({ parse: [] });
    expect(fallback.body.content).toBe("-# Owner Person via teacode\nNo webhook here");
    expect(h.server.discord.store!.message(fallback.id)).toMatchObject({ role: "mirror" });
    const answer = h.posted.find((p) => JSON.stringify(p.body).includes("Answered the app."))!;
    expect(answer.body.message_reference?.message_id).toBe(fallback.id);
  });

  test("a deleted webhook (404) is made again, once", async () => {
    const sessionId = await boundSession();
    await sendFromApp(sessionId, "first");
    expect(webhooksMade).toBe(1);

    // W1 is gone: its executions answer 404 from now on.
    h.fake.route("POST", "/webhooks/:app/:token", (ctx) => {
      if (ctx.params.app === "W1") return Response.json({ message: "Unknown Webhook", code: 10015 }, { status: 404 });
      const body = (ctx.body instanceof FormData ? JSON.parse(String(ctx.body.get("payload_json"))) : ctx.body) as Record<string, any>;
      const id = String(++nextId);
      webhookPosts.push({ hook: ctx.params.app!, query: ctx.query, body, id });
      return { id, channel_id: "C1" };
    });
    await sendFromApp(sessionId, "second");
    expect(webhooksMade).toBe(2);
    expect(webhookPosts.at(-1)).toMatchObject({ hook: "W2" });
    expect(h.server.discord.store!.webhook("C1")).toMatchObject({ webhookId: "W2" });
  });

  test("our webhook's own message, as the gateway echoes it, is never routed", async () => {
    const sessionId = await boundSession();
    await sendFromApp(sessionId, "echo me");
    const post = webhookPosts[0]!;
    const before = (await h.engine.getSession(sessionId))!.messages.length;
    const calls = h.adapter.calls.length;
    // As Discord delivers it: the webhook's id, a bot-ish author named like the owner, mentioning the bot.
    h.fake.dispatch(
      "MESSAGE_CREATE",
      h.message({
        id: post.id,
        webhook_id: "W1",
        author: { id: "W1", username: "Owner Person", avatar: "abc123", bot: true },
        content: "<@100> echo me",
      }),
    );
    // And a webhook post replying to a teacode answer.
    const answer = h.posted.find((p) => JSON.stringify(p.body).includes("Answered the app."))!;
    h.fake.dispatch(
      "MESSAGE_CREATE",
      h.message({ webhook_id: "W1", author: { id: "W1", username: "x", bot: true }, message_reference: { message_id: answer.id } }),
    );
    await sleep(250);
    await h.server.discord.idle();
    expect((await h.engine.getSession(sessionId))!.messages).toHaveLength(before);
    expect(h.adapter.calls.length).toBe(calls);
    expect(webhookPosts).toHaveLength(1);
  });

  test("messages written in Discord aren't mirrored back", async () => {
    await boundSession();
    expect(webhookPosts).toHaveLength(0);
    expect(webhooksMade).toBe(0);
  });
});

describe("guests' names", () => {
  test("a guest posts under the owner's label for their invite, marked (guest), whatever their client says", async () => {
    const sessionId = await boundSession();
    const ws = h.http.replace(/^http/, "ws");
    const asGuest = async (label: string | undefined, words: string) => {
      const { token } = await c.call<{ token: string }>("invite.create", { sessionId, level: "chat", ...(label !== undefined ? { label } : {}) });
      const g = await TestClient.connect(ws, token, { name: "Owner Person", kind: "browser" });
      const before = webhookPosts.length;
      h.adapter.plan = () => text("ok");
      await g.call("chat.send", { sessionId, text: words });
      await until(() => webhookPosts.length > before, `the mirror of ${words}`);
      await h.server.discord.idle();
      g.close();
      return webhookPosts.at(-1)!.body.username as string;
    };
    expect(await asGuest("Sam", "hello from Sam")).toBe("Sam (guest)");
    expect(await asGuest(undefined, "no label")).toBe("Guest (guest)");
    // Labels that read as the owner, the bot or teacode (any case, width or invisible characters) are neutralised.
    expect(await asGuest("  owner   PERSON ", "as the owner")).toBe("Guest (guest)");
    expect(await asGuest("ｔｅａｃｏｄｅ", "as teacode")).toBe("Guest (guest)");
    expect(await asGuest("Tea​bot", "as the bot")).toBe("Guest (guest)");
  });

  test("impersonation folding", () => {
    expect(foldName("  Ｏｗｎｅｒ‍  Person ")).toBe("owner person");
    expect(impersonates("TEACODE", ["teacode"])).toBe(true);
    expect(impersonates("teacode fan", ["teacode"])).toBe(false);
    expect(impersonates("​", [])).toBe(true);
  });
});
