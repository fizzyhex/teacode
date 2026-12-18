import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ruleFor } from "../auth/authorization.ts";
import { SANDBOX_BROWSER_REFUSAL } from "../engine/session-engine.ts";
import { grantRef } from "../discord/commands/sandbox.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { networkDecision, type NetworkAnswer, type NetworkDecision } from "../sandbox/types.ts";
import { discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";
import type { TestClient } from "./support/rpc-client.ts";

// Network approval cards (S5): a sandboxed Discord session's command asks for a
// host, and a card in its channel lets the prompter, a friend or the owner answer.
// Also: the browser is off in sandboxed sessions, the sandbox in the status RPC,
// the owner-only grants RPCs and `/teacode sandbox`.

let h: Harness;
let owner: TestClient;
beforeEach(async () => {
  h = await discordHarness();
  owner = await h.configured();
  h.server.discord.store!.setAccess("G1", "user", GUEST.id, "friend");
});
afterEach(async () => {
  await h.close();
});

const json = (x: unknown) => JSON.stringify(x);
const customIds = (body: Record<string, any>): string[] => [...json(body).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]!);
const cardIn = (needle: string) => until(() => h.posted.find((p) => json(p.body.components ?? []).includes(needle)), `card with ${needle}`);

/** A turn that stays running (the adapter is gated) in C1; resolves to the session and the trigger message. */
async function runningTurn(): Promise<{ sessionId: string; trigger: Record<string, any> }> {
  h.adapter.gated = true;
  const trigger = h.message();
  h.fake.dispatch("MESSAGE_CREATE", trigger);
  const sessionId = await until(async () => (await h.engine.listSessions())[0]?.id, "session");
  h.sandbox.running.add(sessionId);
  await until(() => h.adapter.calls.length > 0, "turn started");
  return { sessionId, trigger };
}

const FOLDER = "C:\\Users\\me\\projects\\demo";
const decide = (sessionId: string, host: string, port = 443): Promise<NetworkDecision> =>
  h.sandbox.asker!({ sessionId, cwd: FOLDER, host, port }).then(networkDecision);
const ask = async (sessionId: string, host: string, port = 443): Promise<NetworkAnswer> => (await decide(sessionId, host, port)).answer;

describe("network cards", () => {
  test("a card replies to the trigger, pings the prompter and names the host and folder", async () => {
    const { sessionId, trigger } = await runningTurn();
    const pending = ask(sessionId, "pypi.example.org");
    const card = await cardIn("pypi.example.org");
    expect(card.body.flags).toBe(IS_COMPONENTS_V2);
    expect(card.body.allowed_mentions).toEqual({ parse: [], users: [OWNER.id] });
    expect(card.body.message_reference?.message_id).toBe(trigger.id);
    const shown = json(card.body.components);
    expect(shown).toContain(`<@${OWNER.id}>`);
    expect(shown).toContain("-# network");
    expect(shown).toContain("wants to connect");
    expect(shown).toContain("…/projects/demo");
    expect(shown).not.toContain(" · ");
    for (const label of ["Allow for this folder", "Just this turn", "Deny"]) expect(shown).toContain(`"label":"${label}"`);
    expect(h.server.discord.store!.message(card.id)).toMatchObject({ role: "status", ref: expect.stringMatching(/^net:/) });
    h.adapter.release();
    h.sandbox.running.delete(sessionId);
    await pending;
  });

  test("Allow for this folder, Just this turn and Deny resolve the ask; the card goes; only the folder leaves a note", async () => {
    const { sessionId } = await runningTurn();
    const answers: [string, NetworkAnswer][] = [["f", "folder"], ["t", "turn"], ["d", "deny"]];
    for (const [suffix, want] of answers) {
      const host = `${want}.example.org`;
      const pending = ask(sessionId, host);
      const card = await cardIn(host);
      const id = customIds(card.body).find((c) => c.endsWith(`:${suffix}`))!;
      const before = h.posted.length;
      expect((await h.callback(h.press(id, OWNER))).type).toBe(6);
      expect(await pending).toBe(want);
      await until(() => h.deleted.includes(card.id), "card deleted");
      expect(h.server.discord.store!.message(card.id)).toBeNull();
      const notes = h.posted.slice(before).filter((p) => json([p.body.content ?? "", p.body.components ?? []]).includes("allowed"));
      if (want === "folder") {
        expect(notes).toHaveLength(1);
        expect(notes[0]!.body.content).toBe(`-# allowed \`${host}\` for this folder.`);
        expect(notes[0]!.body.flags).toBe(SUPPRESS_NOTIFICATIONS);
      } else expect(notes).toHaveLength(0);
      // A second press finds it answered.
      expect((await h.callback(h.press(id, OWNER))).data.content).toBe("-# That's already been answered.");
    }
    h.adapter.release();
  });

  test("a friend in the session or the owner may press; a stranger is refused", async () => {
    const { sessionId } = await runningTurn();
    const pending = decide(sessionId, "x.example.org");
    const card = await cardIn("x.example.org");
    const id = customIds(card.body).find((c) => c.endsWith(":t"))!;
    const refused = await h.callback(h.press(id, STRANGER));
    expect(refused.data).toMatchObject({ flags: EPHEMERAL });
    expect(refused.data.content).toContain("Only the person who asked, a friend in this session or the owner");
    expect(h.deleted).not.toContain(card.id);
    expect((await h.callback(h.press(id, GUEST))).type).toBe(6);
    // Who answered goes with the grant (the chip says "approved by Guest").
    expect(await pending).toEqual({ answer: "turn", by: "Guest" });
    h.adapter.release();
  });

  test("the card goes when the turn ends, and the ask is denied", async () => {
    const { sessionId } = await runningTurn();
    const pending = ask(sessionId, "slow.example.org");
    const card = await cardIn("slow.example.org");
    h.sandbox.running.delete(sessionId);
    h.adapter.release();
    await until(() => h.deleted.includes(card.id), "card deleted when the turn ended");
    expect(await pending).toBe("deny");
  });

  test("a session that isn't in Discord is denied without a card", async () => {
    const created = (await owner.call("session.create", {})) as { id?: string; sessionId?: string };
    const before = h.posted.length;
    expect(await ask(created.id ?? created.sessionId ?? "nope", "z.example.org")).toBe("deny");
    expect(h.posted.length).toBe(before);
  });
});

describe("the browser in a sandboxed session", () => {
  test("every browser command is refused with a pointer to web fetch", async () => {
    h.adapter.plan = () => text("Hi.");
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const sessionId = await until(async () => (await h.engine.listSessions())[0]?.id, "session");
    for (const action of ["new", "page", "snapshot"] as const) {
      const res = await h.engine.runBrowserCommand({ sessionId, action, params: { url: "https://pypi.org/" }, sandboxed: true });
      expect(res).toEqual({ ok: false, output: SANDBOX_BROWSER_REFUSAL, isError: true });
    }
    expect(SANDBOX_BROWSER_REFUSAL).toBe("The browser isn't available in a sandboxed session; use web fetch instead.");
  });
});

describe("sandbox status and grants", () => {
  const grant = { cwd: FOLDER, host: "pypi.example.org", port: null, createdAt: 1, lastUsedAt: 2 };

  test("discord.status carries the sandbox: ready, or why not with the setup command", async () => {
    h.sandbox.grants = [grant];
    expect(((await owner.call("discord.status", {})) as any).sandbox).toEqual({ available: true, grants: 1 });
    h.sandbox.state = { ok: false, code: "not-installed", reason: "run `teacode-daemon sandbox install`" };
    expect(((await owner.call("discord.status", {})) as any).sandbox).toEqual({
      available: false,
      reason: "run `teacode-daemon sandbox install`",
      code: "not-installed",
      grants: 1,
    });
  });

  test("grants list and revoke are the owner's, and revoking removes the grant", async () => {
    expect(ruleFor("sandbox.grants.list")).toEqual({ kind: "owner" });
    expect(ruleFor("sandbox.grants.revoke")).toEqual({ kind: "owner" });
    h.sandbox.grants = [grant, { ...grant, host: "other.example.org", port: 8080 }];
    expect(((await owner.call("sandbox.grants.list", {})) as any).grants.map((g: any) => g.host)).toEqual(["pypi.example.org", "other.example.org"]);
    const res = (await owner.call("sandbox.grants.revoke", { cwd: FOLDER, host: "pypi.example.org", port: null })) as any;
    expect(res.revoked).toBe(true);
    expect(res.grants.map((g: any) => g.host)).toEqual(["other.example.org"]);
    expect(((await owner.call("sandbox.grants.revoke", { cwd: FOLDER, host: "pypi.example.org", port: null })) as any).revoked).toBe(false);
  });

  test("/teacode sandbox status and grants (owner only), with a revoke select", async () => {
    h.sandbox.grants = [grant];
    const run = (sub: string, user = OWNER) =>
      h.interaction(2, { id: "cmd", name: "teacode", type: 1, options: [{ type: 2, name: "sandbox", options: [{ type: 1, name: sub, options: [] }] }] }, { user });
    const status = await h.callback(run("status"));
    expect(status.data.content).toContain("The sandbox is ready on this device.");
    expect(status.data.content).toContain("1 folder network grant.");
    expect((await h.callback(run("status", GUEST))).data.content).toBe("-# Only the owner can do that.");

    const grants = await h.callback(run("grants"));
    expect(grants.data.flags).toBe(EPHEMERAL);
    expect(grants.data.content).toContain("pypi.example.org");
    const select = customIds(grants.data).find((c) => c.endsWith("revoke"))!;
    // Another user can't revoke through the select.
    const denied = await h.callback(h.press(select, GUEST, { values: [grantRef(grant)] }));
    expect(denied.data.content).toBe("-# Only the owner can do that.");
    expect(h.sandbox.grants).toHaveLength(1);
    const done = await h.callback(h.press(select, OWNER, { values: [grantRef(grant)] }));
    expect(done.type).toBe(7);
    expect(done.data.content).toContain("Revoked");
    expect(h.sandbox.grants).toHaveLength(0);
  });
});
