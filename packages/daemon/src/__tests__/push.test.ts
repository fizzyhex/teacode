import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify, type ECDH } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { RpcErrorCodes, type ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk } from "../models/types.ts";
import { buildNotification } from "@teacode/protocol/notification-content";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { bytes, concatBytes, encryptPayload, fromBase64url, toBase64url, utf8 } from "../push/web-push.ts";
import { defaultEndpointAllowed, type PushPayload } from "../push/push-service.ts";
import type { SystemIdle } from "../push/attendance.ts";
import { standardPermissionOptions } from "../models/native/permissions.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

const MODEL: ModelInfo = {
  id: "claude-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Claude Test",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

/** What the mock model answers next; a reply starting "FAIL:" makes the turn throw. */
let reply = "ok";
const instantAdapter: ModelProviderAdapter = {
  async *stream(): AsyncIterable<StreamChunk> {
    if (reply.startsWith("FAIL:")) throw new Error(reply.slice(5).trim());
    yield { type: "text_delta", delta: reply };
    yield { type: "done", stopReason: "stop" };
  },
};

/** The fake OS idle probe: nobody at the machine unless a test says so. */
let machine: SystemIdle | null;

/** A browser's push subscription: its keys stay here so the test can decrypt. */
class FakeBrowser {
  readonly ecdh: ECDH = createECDH("prime256v1");
  readonly auth = bytes(randomBytes(16));
  readonly publicKey: Uint8Array;
  constructor(readonly endpoint: string) {
    this.ecdh.generateKeys();
    this.publicKey = bytes(this.ecdh.getPublicKey());
  }
  get subscription() {
    return {
      endpoint: this.endpoint,
      keys: { p256dh: toBase64url(this.publicKey), auth: toBase64url(this.auth) },
    };
  }
  /** RFC 8291 receiver side. */
  decrypt(body: Uint8Array): PushPayload {
    const salt = body.subarray(0, 16);
    const idLen = body[20]!;
    const senderPublic = body.subarray(21, 21 + idLen);
    const ciphertext = body.subarray(21 + idLen);
    const secret = bytes(this.ecdh.computeSecret(senderPublic));
    const info = concatBytes(utf8("WebPush: info\0"), this.publicKey, senderPublic);
    const ikm = bytes(hkdfSync("sha256", secret, this.auth, info, 32));
    const cek = bytes(hkdfSync("sha256", ikm, salt, utf8("Content-Encoding: aes128gcm\0"), 16));
    const nonce = bytes(hkdfSync("sha256", ikm, salt, utf8("Content-Encoding: nonce\0"), 12));
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    const plain = concatBytes(
      bytes(decipher.update(ciphertext.subarray(0, ciphertext.length - 16))),
      bytes(decipher.final()),
    );
    let end = plain.length - 1;
    while (end > 0 && plain[end] === 0) end--;
    expect(plain[end]).toBe(2);
    return JSON.parse(new TextDecoder().decode(plain.subarray(0, end))) as PushPayload;
  }
}

interface Received {
  path: string;
  headers: Headers;
  body: Uint8Array;
}

let root: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let pushServer: Server<unknown>;
let pushBase: string;
let received: Received[];
let clients: TestClient[];
let pushDown = false;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-push-"));
  received = [];
  pushDown = false;
  reply = "ok";
  machine = { idleMs: 60 * 60_000, locked: false };
  clients = [];
  pushServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      received.push({ path, headers: req.headers, body: bytes(await req.arrayBuffer()) });
      if (path.startsWith("/gone")) return new Response("", { status: 410 });
      if (path.startsWith("/missing")) return new Response("", { status: 404 });
      if (path.startsWith("/down") && pushDown) return new Response("", { status: 503 });
      return new Response("", { status: 201 });
    },
  });
  pushBase = `http://127.0.0.1:${pushServer.port}`;
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", instantAdapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({
    store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
    registry,
  });
  server = new DaemonRpcServer(engine, {
    home: join(root, "home"),
    port: 0,
    hostname: "127.0.0.1",
    sweepIntervalMs: 60_000,
    tailscale: null,
    pwa: null,
    pushEndpointAllowed: (u) => u.origin === pushBase,
    idleProbe: async () => machine,
    pushSettleMs: 0,
  });
  url = server.start().url;
});

afterEach(async () => {
  for (const c of clients) c.close();
  await server.stop();
  await engine.shutdown();
  pushServer.stop(true);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function connect(token: string, kind: "phone" | "browser" = "phone"): Promise<TestClient> {
  const c = await TestClient.connect(url, token, { name: "Phone", kind });
  clients.push(c);
  return c;
}

/** A paired phone with notifications on. */
async function pairedPhone(path: string) {
  const { device, token } = server.access.addDevice("Phone", "phone");
  const c = await connect(token);
  const browser = new FakeBrowser(`${pushBase}${path}`);
  await c.call("push.subscribe", { subscription: browser.subscription });
  return { device, c, browser };
}

async function guestWith(sessionId: string, level: "view" | "chat" | "drive", path: string) {
  const { invite, token } = server.access.addInvite({ sessionId, level });
  const c = await connect(token, "browser");
  const browser = new FakeBrowser(`${pushBase}${path}`);
  await c.call("push.subscribe", { subscription: browser.subscription });
  return { invite, c, browser };
}

/** Asks for approval as a vendor agent would; prompts are on unless `approvals` is false. */
function askApproval(sessionId: string, approvals = true) {
  engine.approvals.load({ ...engine.approvals.getConfig(), mode: approvals ? "manual" : "unrestricted" });
  void engine.registry.permissions.ask({
    sessionId,
    providerId: "p",
    title: "Run a command",
    kind: "execute",
    options: standardPermissionOptions({ allowAlways: false }),
  });
}

describe("web push encryption", () => {
  test("matches the RFC 8291 example", () => {
    const out = encryptPayload(
      utf8("When I grow up, I want to be a watermelon"),
      {
        p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      {
        salt: fromBase64url("DGv6ra1nlYgDCS1FRnbzlw"),
        senderPrivateKey: fromBase64url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
      },
    );
    expect(toBase64url(out)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  test("only the browsers' push services over HTTPS by default", () => {
    expect(defaultEndpointAllowed(new URL("https://fcm.googleapis.com/fcm/send/abc"))).toBe(true);
    expect(defaultEndpointAllowed(new URL("https://web.push.apple.com/QG"))).toBe(true);
    expect(defaultEndpointAllowed(new URL("https://updates.push.services.mozilla.com/wpush/v2/x"))).toBe(true);
    expect(defaultEndpointAllowed(new URL("https://wns2-par02p.notify.windows.com/w/?token=x"))).toBe(true);
    expect(defaultEndpointAllowed(new URL("http://fcm.googleapis.com/x"))).toBe(false);
    expect(defaultEndpointAllowed(new URL("https://127.0.0.1/x"))).toBe(false);
    expect(defaultEndpointAllowed(new URL("https://evilpush.apple.com.example/x"))).toBe(false);
    expect(defaultEndpointAllowed(new URL("https://fcm.googleapis.com:8443/x"))).toBe(false);
  });
});

describe("push.* methods", () => {
  test("push.key is a stable VAPID key kept in a private push.json", async () => {
    const o = await connect(server.access.getOwnerToken());
    const { publicKey } = await o.call<{ publicKey: string }>("push.key");
    expect(fromBase64url(publicKey).length).toBe(65);
    expect((await o.call<{ publicKey: string }>("push.key")).publicKey).toBe(publicKey);
    const file = join(root, "home", "push.json");
    expect(JSON.parse(readFileSync(file, "utf8")).vapid.publicKey).toBe(publicKey);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("bad subscriptions are refused", async () => {
    const o = await connect(server.access.getOwnerToken());
    const good = new FakeBrowser(`${pushBase}/ok`).subscription;
    await expect(
      o.call("push.subscribe", { subscription: { ...good, endpoint: "https://example.com/push" } }),
    ).rejects.toThrow("push service isn't supported");
    await expect(
      o.call("push.subscribe", { subscription: { ...good, keys: { p256dh: "AAAA", auth: good.keys.auth } } }),
    ).rejects.toThrow("isn't valid");
  });
});

describe("notifications", () => {
  test("a finished turn reaches the owner's phone, VAPID-signed and decryptable, with no transcript", async () => {
    const owner = await connect(server.access.getOwnerToken(), "phone");
    const session = await owner.call<{ id: string }>("session.create", { title: "Fix the build" });
    const { browser } = await pairedPhone("/owner-phone");
    const { publicKey } = await owner.call<{ publicKey: string }>("push.key");

    await owner.call("chat.send", { sessionId: session.id, text: "secret words" });
    await owner.waitForEvent((e) => e.type === "turn.finished");
    await server.push.idle();

    expect(received.length).toBe(1);
    const req = received[0]!;
    expect(req.path).toBe("/owner-phone");
    expect(req.headers.get("content-encoding")).toBe("aes128gcm");
    expect(req.headers.get("ttl")).toBe("86400");

    // VAPID: vapid t=<jwt>, k=<our public key>, signed by that key, for this push service.
    const auth = /^vapid t=([^,]+), k=(.+)$/.exec(req.headers.get("authorization") ?? "")!;
    expect(auth).not.toBeNull();
    expect(auth[2]).toBe(publicKey);
    const [h, c, sig] = auth[1]!.split(".");
    expect(JSON.parse(new TextDecoder().decode(fromBase64url(h!)))).toEqual({ typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(c!)));
    expect(claims.aud).toBe(pushBase);
    expect(claims.sub).toMatch(/^(mailto:|https:)/);
    expect(claims.exp * 1000).toBeGreaterThan(Date.now());
    expect(claims.exp * 1000).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
    const pub = fromBase64url(publicKey);
    const key = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: toBase64url(pub.subarray(1, 33)), y: toBase64url(pub.subarray(33)) },
      format: "jwk",
    });
    expect(
      verify("sha256", utf8(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, fromBase64url(sig!)),
    ).toBe(true);

    const payload = browser.decrypt(req.body);
    expect(payload).toMatchObject({
      title: "Claude Test · Fix the build",
      body: "ok",
      fileLines: [],
      url: `/#session=${session.id}`,
      tag: `teacode:${session.id}`,
      kind: "handoff",
      sessionId: session.id,
      actions: [
        { id: "open", title: "Open" },
        { id: "reply", title: "Reply" },
      ],
    });
    expect(Math.abs(payload.timestamp - Date.now())).toBeLessThan(60_000);
    // The push service only ever sees ciphertext; the reply, not the prompt, is what's sent.
    expect(new TextDecoder("latin1").decode(req.body)).not.toContain("Claude Test");
    expect(JSON.stringify(payload)).not.toContain("secret");
    // One topic per session, so an undelivered one is replaced at the push service.
    expect(req.headers.get("topic")).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
  });

  test("a handoff names the files it wrote or linked, one line each, with a type mark", async () => {
    const owner = await connect(server.access.getOwnerToken(), "phone");
    const session = await owner.call<{ id: string }>("session.create", { title: "Market analysis" });
    const { browser } = await pairedPhone("/owner-phone");
    reply = [
      "## Done",
      "",
      "I've finished the market analysis and generated the following files:",
      "",
      "- [report.pdf](file:///C:/work/report.pdf)",
      "- [findings.xlsx](file:///C:/work/findings.xlsx)",
      "- `src/auth.ts`",
      "- ![chart](file:///C:/work/chart.png)",
      "",
      "```ts",
      "const secret = 1;",
      "```",
    ].join("\n");
    await owner.call("chat.send", { sessionId: session.id, text: "go" });
    await owner.waitForEvent((e) => e.type === "turn.finished");
    await server.push.idle();
    expect(received.length).toBe(1);
    const payload = browser.decrypt(received[0]!.body);
    expect(payload.body).toBe("I've finished the market analysis and generated the following files:");
    expect(payload.fileLines).toEqual(["📄 report.pdf", "📊 findings.xlsx", "🖼️ chart.png", "+1 more"]);
    expect(JSON.stringify(payload)).not.toContain("secret");
  });

  test("a failed turn says why", async () => {
    const owner = await connect(server.access.getOwnerToken(), "phone");
    const session = await owner.call<{ id: string }>("session.create", { title: "Fix" });
    const { browser } = await pairedPhone("/owner-phone");
    reply = "FAIL: 429 rate limited";
    await owner.call("chat.send", { sessionId: session.id, text: "go" });
    await owner.waitForEvent((e) => e.type === "turn.finished");
    await server.push.idle();
    expect(received.length).toBe(1);
    const payload = browser.decrypt(received[0]!.body);
    expect(payload.kind).toBe("failure");
    expect(payload.body).toStartWith("Turn failed: ");
    expect(payload.body).toContain("429 rate limited");
    expect(payload.fileLines).toEqual([]);
    expect(payload.actions).toEqual([{ id: "open", title: "Open" }]);
  });

  test("an agent's question: Asked: and its short options, high urgency", async () => {
    const a = await engine.createSession({ title: "A" });
    const { browser } = await pairedPhone("/owner");
    server.push.observe({
      type: "ask.created",
      sessionId: a.id,
      ask: {
        id: "q1",
        sessionId: a.id,
        agent: "Claude Test",
        questions: [
          {
            question: "Which database?",
            header: "DB",
            multiSelect: false,
            options: [
              { label: "Postgres", description: "" },
              { label: "SQLite", description: "" },
            ],
          },
        ],
        status: "pending",
        background: false,
        createdAt: new Date().toISOString(),
        path: "~/.chat/x/ask-q1.md",
      },
    });
    await server.push.idle();
    expect(received.length).toBe(1);
    expect(received[0]!.headers.get("urgency")).toBe("high");
    expect(browser.decrypt(received[0]!.body)).toMatchObject({
      title: "Claude Test · A",
      body: "Asked: Which database? (Postgres / SQLite)",
      kind: "question",
      tag: `teacode:${a.id}`,
    });
  });

  test("guests only hear about their session; approvals only reach drive", async () => {
    const a = await engine.createSession({ title: "A" });
    const b = await engine.createSession({ title: "B" });
    const owner = await pairedPhone("/owner");
    const viewer = await guestWith(a.id, "view", "/viewer-a");
    const driver = await guestWith(a.id, "drive", "/driver-a");
    const otherGuest = await guestWith(b.id, "drive", "/driver-b");

    askApproval(a.id);
    await new Promise((r) => setTimeout(r, 50));
    await server.push.idle();
    expect(received.map((r) => r.path).sort()).toEqual(["/driver-a", "/owner"]);
    const approval = driver.browser.decrypt(received.find((r) => r.path === "/driver-a")!.body);
    expect(approval).toMatchObject({
      title: "A",
      body: "Asked: Allow Run a command? (Allow / Deny)",
      kind: "question",
      url: `/#session=${a.id}`,
    });

    received = [];
    handoff(a.id);
    await server.push.idle();
    expect(received.map((r) => r.path).sort()).toEqual(["/driver-a", "/owner", "/viewer-a"]);
    expect(viewer.browser.decrypt(received.find((r) => r.path === "/viewer-a")!.body).body).toBe("Done.");
    expect(owner.browser.decrypt(received.find((r) => r.path === "/owner")!.body).tag).toBe(`teacode:${a.id}`);
    expect(otherGuest.invite.sessionId).toBe(b.id);
  });

  test("with approvals off (the default), agents' asks send no approval push", async () => {
    const a = await engine.createSession({ title: "A" });
    await pairedPhone("/owner");
    await guestWith(a.id, "drive", "/driver-a");
    expect(engine.registry.permissions.approvalsEnabled).toBe(false);

    askApproval(a.id, false);
    await new Promise((r) => setTimeout(r, 50));
    await server.push.idle();
    expect(received).toEqual([]);
  });

  test("subscriptions go when their device or invite goes, or the push service says gone", async () => {
    const a = await engine.createSession({ title: "A" });
    const owner = await connect(server.access.getOwnerToken());
    const phone = await pairedPhone("/phone");
    const guest = await guestWith(a.id, "view", "/guest");
    await pairedPhone("/gone");
    expect(server.push.list().map((s) => s.endpoint).sort()).toEqual(
      [`${pushBase}/gone`, `${pushBase}/guest`, `${pushBase}/phone`].sort(),
    );

    // The push service says the subscription is gone.
    handoff(a.id);
    await server.push.idle();
    expect(server.push.list().some((s) => s.endpoint.endsWith("/gone"))).toBe(false);

    await owner.call("devices.revoke", { id: phone.device.id });
    expect(server.push.list().some((s) => s.endpoint.endsWith("/phone"))).toBe(false);

    await owner.call("invite.revoke", { id: guest.invite.id });
    expect(server.push.list()).toEqual([]);
    expect(JSON.parse(readFileSync(join(root, "home", "push.json"), "utf8")).subscriptions).toEqual([]);
  });

  test("expired invites lose their subscriptions on the sweep", async () => {
    const a = await engine.createSession({ title: "A" });
    const { invite, token } = server.access.addInvite({ sessionId: a.id, level: "view", expiresInMinutes: 1 });
    const c = await connect(token, "browser");
    await c.call("push.subscribe", { subscription: new FakeBrowser(`${pushBase}/g`).subscription });
    expect(server.push.list().length).toBe(1);
    // Expire it.
    server.access.getInvite(invite.id)!.expiresAt = new Date(Date.now() - 1000).toISOString();
    server.sweepExpired();
    expect(server.push.list()).toEqual([]);
  });

  test("you can only unsubscribe your own subscription", async () => {
    const a = await engine.createSession({ title: "A" });
    const phone = await pairedPhone("/phone");
    const guest = await guestWith(a.id, "chat", "/guest");
    expect(await guest.c.call<{ ok: boolean }>("push.unsubscribe", { endpoint: `${pushBase}/phone` })).toEqual({
      ok: false,
    });
    expect(server.push.list().length).toBe(2);
    expect(await phone.c.call<{ ok: boolean }>("push.unsubscribe", { endpoint: `${pushBase}/phone` })).toEqual({ ok: true });
    expect(server.push.list().map((s) => s.endpoint)).toEqual([`${pushBase}/guest`]);
  });

  test("an endpoint moves to another holder only with the same browser's keys", async () => {
    const a = await engine.createSession({ title: "A" });
    const phone = await pairedPhone("/phone");
    const { token } = server.access.addInvite({ sessionId: a.id, level: "view" });
    const guest = await connect(token, "browser");
    // Someone who only learned the endpoint can't take the owner's notifications.
    const thief = new FakeBrowser(`${pushBase}/phone`);
    expect(
      await guest.call("push.subscribe", { subscription: thief.subscription }).then(
        () => "taken",
        (e: Error) => e.message,
      ),
    ).toContain("belongs to someone else");
    expect(server.push.list().map((s) => s.holder)).toEqual([{ kind: "device", id: phone.device.id }]);
    // The owner's browser re-subscribing with new keys is fine.
    const renewed = new FakeBrowser(`${pushBase}/phone`);
    await phone.c.call("push.subscribe", { subscription: renewed.subscription });
    // The same browser (same keys) signing in as a guest takes it over.
    await guest.call("push.subscribe", { subscription: renewed.subscription });
    expect(server.push.list().map((s) => s.holder.kind)).toEqual(["invite"]);
  });

  test("unauthenticated connections can't use push", async () => {
    const c = await TestClient.open(url);
    clients.push(c);
    expect(await rpcErrorCode(c.call("push.key"))).toBe(RpcErrorCodes.unauthenticated);
  });
});

/** A turn of `sessionId` handing back, as the engine reports it. */
function handoff(sessionId: string, text = "Done."): void {
  const turnId = `t-${Math.random().toString(36).slice(2)}`;
  server.push.observe({ type: "turn.started", sessionId, turnId, agent: "Claude", model: MODEL.id });
  server.push.observe({
    type: "section.updated",
    sessionId,
    section: {
      id: "response-00001",
      path: "/x/response-00001.md",
      displayPath: "~/.chat/x/response-00001.md",
      content: text,
      pinned: false,
      author: { agent: "Claude", provider: "mock", model: MODEL.id, label: "Claude Test" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  });
  server.push.observe({ type: "turn.finished", sessionId, turnId });
}

describe("the gate: only when nobody is at the session's machine", () => {
  test("someone using the machine: no push; idle past the threshold or locked: push", async () => {
    const a = await engine.createSession({ title: "A" });
    await pairedPhone("/owner");

    machine = { idleMs: 30_000, locked: false };
    handoff(a.id);
    await server.push.idle();
    expect(received).toEqual([]);

    machine = { idleMs: 3 * 60_000 + 1, locked: false };
    handoff(a.id);
    await server.push.idle();
    expect(received.length).toBe(1);

    received = [];
    machine = { idleMs: 0, locked: true };
    handoff(a.id);
    await server.push.idle();
    expect(received.length).toBe(1);
  });

  test("the idle threshold is a setting", async () => {
    const a = await engine.createSession({ title: "A" });
    const owner = await connect(server.access.getOwnerToken(), "phone");
    await pairedPhone("/owner");
    machine = { idleMs: 4 * 60_000, locked: false };
    expect((await owner.call<{ pushIdleMinutes: number }>("settings.get")).pushIdleMinutes).toBe(3);
    expect((await owner.call<{ pushIdleMinutes: number }>("settings.set", { pushIdleMinutes: 5 })).pushIdleMinutes).toBe(5);
    handoff(a.id);
    await server.push.idle();
    expect(received).toEqual([]);
    await owner.call("settings.set", { pushIdleMinutes: 4 });
    handoff(a.id);
    await server.push.idle();
    expect(received.length).toBe(1);
  });

  test("without an OS probe, a focused client here that the user is using counts as attended", async () => {
    const a = await engine.createSession({ title: "A" });
    const phone = await pairedPhone("/owner");
    machine = null;
    // The test clients connect over loopback, like the desktop app.
    const desktop = await connect(server.access.getOwnerToken(), "phone");
    await desktop.call("client.presence", { focused: true, visible: true, sessionId: null });
    handoff(a.id);
    await server.push.idle();
    expect(received).toEqual([]);

    await desktop.call("client.presence", { focused: false, visible: false });
    handoff(a.id);
    await server.push.idle();
    expect(received.length).toBe(1);
    expect(phone.browser.decrypt(received[0]!.body).kind).toBe("handoff");
  });

  test("a client showing that very session: no push for it, but for others", async () => {
    const a = await engine.createSession({ title: "A" });
    const b = await engine.createSession({ title: "B" });
    const phone = await pairedPhone("/owner");
    await phone.c.call("client.presence", { focused: true, visible: true, sessionId: a.id });
    handoff(a.id);
    handoff(b.id);
    await server.push.idle();
    expect(received.length).toBe(1);
    expect(phone.browser.decrypt(received[0]!.body).sessionId).toBe(b.id);
  });

  test("a guest's presence only counts for its own session", async () => {
    const a = await engine.createSession({ title: "A" });
    const b = await engine.createSession({ title: "B" });
    await pairedPhone("/owner");
    const guest = await guestWith(a.id, "view", "/guest");
    // Claiming to show another session does nothing.
    await guest.c.call("client.presence", { focused: true, visible: true, sessionId: b.id });
    handoff(b.id);
    await server.push.idle();
    expect(received.map((r) => r.path)).toEqual(["/owner"]);
  });

  test("presence.get: the machine's own answer, for linked devices", async () => {
    const owner = await connect(server.access.getOwnerToken());
    machine = { idleMs: 10 * 60_000, locked: false };
    expect(await owner.call("presence.get")).toEqual({
      unattended: true,
      reason: "idle",
      idleMs: 10 * 60_000,
      idleMinutes: 3,
    });
    machine = { idleMs: 1000, locked: false };
    expect(await owner.call("presence.get")).toMatchObject({ unattended: false, reason: "active" });
    const { token } = server.access.addInvite({ sessionId: (await engine.createSession({})).id, level: "drive" });
    const guest = await connect(token, "browser");
    expect(await rpcErrorCode(guest.call("presence.get"))).toBe(RpcErrorCodes.forbidden);
  });

  test("a peer's session asks the peer; one that can't say still notifies", async () => {
    await pairedPhone("/owner");
    machine = { idleMs: 0, locked: false };
    // No link to that device: it can't say, so the gate lets it through.
    expect(await server.push.decide("@peer1/s1")).toEqual({ push: true, reason: "peer-unknown" });
    // This machine being in use says nothing about the peer's.
    handoff("@peer1/s1");
    await server.push.idle();
    expect(received.length).toBe(1);
  });

  test("a next turn starting straight away (queue, steer) cancels the handoff", async () => {
    const a = await engine.createSession({ title: "A" });
    await pairedPhone("/owner");
    handoff(a.id);
    server.push.observe({ type: "turn.started", sessionId: a.id, turnId: "next", agent: "Claude", model: MODEL.id });
    await server.push.idle();
    expect(received).toEqual([]);
    // Stopped turns and subagents' own turns never notify.
    server.push.observe({ type: "turn.finished", sessionId: a.id, turnId: "next", stopped: true });
    server.push.observe({ type: "turn.finished", sessionId: a.id, turnId: "sub", subagentId: "sa1" });
    await server.push.idle();
    expect(received).toEqual([]);
  });

  test("a push service that can't be reached is retried later, only while still relevant", async () => {
    const a = await engine.createSession({ title: "A" });
    const b = await engine.createSession({ title: "B" });
    await pairedPhone("/down");
    pushDown = true;
    handoff(a.id);
    handoff(b.id);
    await server.push.idle();
    expect(received.length).toBe(2);
    expect(server.push.pendingSessions().sort()).toEqual([a.id, b.id].sort());

    // The user answered in B meanwhile: only A still matters.
    server.push.observe({
      type: "user.message",
      sessionId: b.id,
      message: { id: "m1", text: "hi", author: { kind: "owner", id: "owner", name: "Me" }, createdAt: new Date().toISOString() },
    } as unknown as Parameters<typeof server.push.observe>[0]);
    pushDown = false;
    received = [];
    await server.push.retryPending();
    expect(received.length).toBe(1);
    expect(server.push.pendingSessions()).toEqual([]);
  });

  test("notify() with built content works for any caller (shared builder)", async () => {
    const a = await engine.createSession({ title: "A" });
    const phone = await pairedPhone("/owner");
    await server.push.notify(buildNotification({ kind: "failure", sessionId: a.id, text: "boom" }), "everyone");
    expect(phone.browser.decrypt(received[0]!.body).body).toBe("Turn failed: boom");
  });
});
