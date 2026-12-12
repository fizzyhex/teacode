import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GatewayIntentBits, PermissionFlagsBits as P } from "discord-api-types/v10";
import type { DaemonEvent, PermissionRequest } from "@teacode/protocol";
import { describeCron, nextCronTime, parseCron } from "../discord/automations/cron.ts";
import { compileMatch, eventFacts, triggerMatches } from "../discord/automations/triggers.ts";
import { parseCategories } from "../discord/automations/index.ts";
import { inheritedEnvAllowed, runScript } from "../discord/automations/runner.ts";
import { BOT, discordHarness, GUEST, OWNER, STRANGER, until, type Harness } from "./support/discord-harness.ts";
import type { TestClient } from "./support/rpc-client.ts";

// P7: persistent Discord automations (discord/automations).

const CLI = resolve(import.meta.dir, "../tools/teacode-cli.ts");
const GUILD = "G1";
const MOD_ROLE = "7001";
const NEW_ROLE = "7002";
const BOT_ROLE = "7003";
const JOINER = "500";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------------------
// cron, triggers, categories (pure)
// ---------------------------------------------------------------------------

describe("cron", () => {
  const at = (s: string) => new Date(s).getTime();

  test("steps, ranges, lists and names", () => {
    const every5 = parseCron("*/5 * * * *");
    expect(nextCronTime(every5, at("2026-12-11T10:02:30"))).toBe(at("2026-12-11T10:05:00"));
    expect(nextCronTime(every5, at("2026-12-11T10:05:00"))).toBe(at("2026-12-11T10:10:00"));
    const weekdays = parseCron("30 9 * * mon-fri");
    // 2026-12-12 is a Saturday: the next is Monday the 14th.
    expect(nextCronTime(weekdays, at("2026-12-11T09:30:00"))).toBe(at("2026-12-14T09:30:00"));
    const list = parseCron("0 8,20 1 jan,jul *");
    expect(nextCronTime(list, at("2026-12-11T00:00:00"))).toBe(at("2027-01-01T08:00:00"));
    expect(nextCronTime(parseCron("@daily"), at("2026-12-11T10:00:00"))).toBe(at("2026-12-12T00:00:00"));
    expect(nextCronTime(parseCron("0 0 * * 7"), at("2026-12-11T10:00:00"))).toBe(at("2026-12-13T00:00:00"));
  });

  test("day of month and day of week: either matches when both are set", () => {
    const spec = parseCron("0 12 13 * fri");
    // Friday the 11th matches by weekday, the 13th by date.
    expect(nextCronTime(spec, at("2026-12-11T00:00:00"))).toBe(at("2026-12-11T12:00:00"));
    expect(nextCronTime(spec, at("2026-12-11T12:00:00"))).toBe(at("2026-12-13T12:00:00"));
  });

  test("bad expressions are refused; one that never fires finds nothing", () => {
    expect(() => parseCron("* * * *")).toThrow(/5 fields/);
    expect(() => parseCron("61 * * * *")).toThrow(/outside/);
    expect(() => parseCron("*/0 * * * *")).toThrow(/step/);
    expect(() => parseCron("5-1 * * * *")).toThrow(/Backwards/);
    expect(nextCronTime(parseCron("0 0 31 2 *"), Date.now())).toBeNull();
    expect(describeCron(parseCron("*/15 * * * *"))).toBe("every 15 minutes");
    expect(describeCron(parseCron("@hourly"))).toBe("hourly");
  });
});

describe("triggers", () => {
  test("bots, webhooks and the bot itself never trigger; guild, channel and match filter", () => {
    const t = { kind: "event" as const, event: "message" as const, channels: ["C1"], match: "^!hello" };
    const re = compileMatch(t.match);
    const msg = (over: Record<string, unknown>) => eventFacts("message", { id: "1", guild_id: GUILD, channel_id: "C1", author: { id: "9" }, content: "!hello there", ...over }, BOT.id);
    expect(triggerMatches(t, GUILD, msg({}), re)).toBe(true);
    expect(triggerMatches(t, GUILD, msg({ author: BOT }), re)).toBe(false);
    expect(triggerMatches(t, GUILD, msg({ author: { id: "8", bot: true } }), re)).toBe(false);
    expect(triggerMatches(t, GUILD, msg({ webhook_id: "77" }), re)).toBe(false);
    expect(triggerMatches(t, GUILD, msg({ channel_id: "C2" }), re)).toBe(false);
    expect(triggerMatches(t, GUILD, msg({ guild_id: "G2" }), re)).toBe(false);
    expect(triggerMatches(t, GUILD, msg({ content: "hello" }), re)).toBe(false);
  });

  test("patterns that could hang are refused", () => {
    expect(() => compileMatch("(a+)+$")).toThrow(/nest/);
    expect(() => compileMatch("(\\w*)*x")).toThrow(/nest/);
    expect(() => compileMatch("(a)\\1")).toThrow(/backreferences/);
    expect(() => compileMatch("[")).toThrow(/not a valid/);
    expect(compileMatch("^!(hi|hello)\\b").test("!HELLO")).toBe(true);
  });

  test("--may words", () => {
    expect(parseCategories(undefined)).toEqual(["additive"]);
    expect(parseCategories(["read,delete"])).toEqual(["read-elsewhere", "destructive"]);
    expect(parseCategories(["all"])).toEqual(["read-elsewhere", "additive", "destructive"]);
    expect(() => parseCategories(["everything"])).toThrow(/--may/);
  });
});

// ---------------------------------------------------------------------------
// A daemon with the bot against a fake Discord
// ---------------------------------------------------------------------------

let h: Harness;
let owner: TestClient;
let scripts: string;
let clock: number;
let guestRoles: string[];
let members: Map<string, string[]>;
let roleChanges: Array<{ method: string; user: string; role: string }>;

/** Server options for automations: a fake clock, a short timeout, no cron timer. */
const AUTOMATION_OPTS = { discordAutomations: { now: () => clock, timeoutMs: 1_500, cronTimer: false } };

beforeEach(async () => {
  h = await discordHarness();
  scripts = await mkdtemp(join(tmpdir(), "teacode-automation-scripts-"));
  clock = new Date("2026-12-11T10:02:00").getTime();
  guestRoles = [];
  roleChanges = [];
  members = new Map([
    [OWNER.id, [MOD_ROLE]],
    [BOT.id, [BOT_ROLE]],
    [JOINER, []],
  ]);
  const { fake } = h;
  fake.route("GET", `/guilds/${GUILD}`, () => ({ id: GUILD, name: "Catppuccin", owner_id: "99" }));
  fake.route("GET", "/guilds/G2", () => ({ id: "G2", name: "Elsewhere", owner_id: "99" }));
  fake.route("GET", `/guilds/${GUILD}/roles`, () => [
    { id: GUILD, name: "@everyone", position: 0, permissions: String(P.ViewChannel | P.SendMessages | P.ReadMessageHistory | P.AddReactions) },
    { id: NEW_ROLE, name: "Newcomer", position: 1, permissions: "0" },
    { id: MOD_ROLE, name: "Mod", position: 2, permissions: String(P.ManageRoles) },
    { id: BOT_ROLE, name: "Teabot", position: 3, permissions: String(P.Administrator) },
  ]);
  fake.route("GET", "/guilds/:g/members/:u", (c) => {
    const roles = c.params.u === GUEST.id ? guestRoles : members.get(c.params.u!);
    if (c.params.g !== GUILD || !roles) return Response.json({ message: "Unknown Member", code: 10007 }, { status: 404 });
    return { user: { id: c.params.u }, roles, joined_at: "2026-01-01T00:00:00Z", nick: null };
  });
  fake.route("PUT", "/guilds/:g/members/:u/roles/:r", (c) => {
    roleChanges.push({ method: "PUT", user: c.params.u!, role: c.params.r! });
    return undefined;
  });
  fake.route("DELETE", "/guilds/:g/members/:u/roles/:r", (c) => {
    roleChanges.push({ method: "DELETE", user: c.params.u!, role: c.params.r! });
    return undefined;
  });
  fake.route("POST", "/users/@me/channels", (c) => ({ id: "DM9", type: 1, recipients: [{ id: (c.body as { recipient_id: string }).recipient_id }] }));
  owner = await h.configured({}, AUTOMATION_OPTS);
  await until(() => h.server.discord.proxyContext, "the bot running");
});

afterEach(async () => {
  h.adapter.release();
  await h.server?.discordAutomations.idle();
  await h.close();
  await rm(scripts, { recursive: true, force: true }).catch(() => {});
});

const automations = () => h.server.discordAutomations;

/** A Discord message from `author` starts a turn (held open); its session and cap. */
async function startTurn(author: typeof OWNER = OWNER) {
  h.adapter.gated = true;
  const before = h.adapter.calls.length;
  h.fake.dispatch("MESSAGE_CREATE", h.message({ author, member: { roles: author.id === OWNER.id ? [MOD_ROLE] : guestRoles, nick: null } }));
  await until(() => h.adapter.calls.length > before, "the turn to start");
  const sessionId = await until(() => h.server.discord.store?.scope("C1")?.sessionId, "a bound session");
  const cap = await until(() => h.server.discordProxy.caps.current(sessionId), "a cap");
  return { sessionId, cap: cap.token };
}

async function agentApi(cap: string, verb: string, body: Record<string, unknown>) {
  // An agent shell holds its session's token beside the turn's cap.
  const sessionId = h.server.discordProxy.sessionOf(cap);
  const agentToken = sessionId ? h.engine.agentTokens.issue(sessionId, { sandboxed: false }) : "";
  const res = await fetch(`${h.http}/api/discord/${verb}`, {
    method: "POST",
    headers: { authorization: `Bearer ${cap}`, "x-teacode-agent-token": agentToken, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

/** The next automation card in the session (raised after this call). */
const cardFor = (sessionId: string) => {
  const mark = owner.events.length;
  return owner
    .waitForEvent<Extract<DaemonEvent, { type: "permission.requested" }>>(
      (e) =>
        e.type === "permission.requested" && e.sessionId === sessionId && e.request.kind === "discord:automation" && owner.events.indexOf(e) >= mark,
      8_000,
    )
    .then((e) => e.request as PermissionRequest);
};

/** Write a script to the temp dir. */
async function script(name: string, source: string): Promise<string> {
  const path = join(scripts, name);
  await writeFile(path, source);
  return path;
}

const callApi = (call: string) => `
const ev = await Bun.stdin.json();
async function api(method, route, body) {
  const r = await fetch(process.env.TEACODE_DAEMON_HTTP + "/api/discord/api", { method: "POST",
    headers: { authorization: "Bearer " + process.env.TEACODE_DISCORD_CAP, "content-type": "application/json" },
    body: JSON.stringify({ method, route, body }) });
  const j = await r.json();
  console.log(method, route, r.status, j.error ?? "ok");
  return r.status;
}
${call}
`;

/** Through the agent API: add, see the card, allow it; returns the new id. Releases the turn. */
async function addApproved(body: Record<string, unknown>, author: typeof OWNER = OWNER): Promise<{ id: string; card: PermissionRequest }> {
  const { sessionId, cap } = await startTurn(author);
  const cardP = cardFor(sessionId);
  const first = await agentApi(cap, "automation/add", { ...body, waitMs: 100 });
  expect(first.status).toBe(202);
  const card = await cardP;
  await owner.call("permission.respond", { requestId: card.requestId, optionId: "allow" });
  const done = await agentApi(cap, "automation/add", body);
  expect(done.status).toBe(200);
  // Polling again after it's made answers the same, and makes nothing new.
  const again = await agentApi(cap, "automation/add", body);
  expect(again.json.id).toBe(done.json.id);
  h.adapter.release();
  return { id: done.json.id as string, card };
}

const runsOf = (id: string) => automations().logs(id);

/** An automation a friend made (stored directly: the agent API no longer lets them). */
function legacyFriendAutomation(state: "active" | "paused", name = "Guest job"): string {
  const id = `legacy${Math.random().toString(16).slice(2, 8)}`;
  const now = Date.now();
  automations().store.insert({
    id,
    name,
    script: "g.ts",
    sha256: sha256("console.log('guest run')"),
    lines: 1,
    trigger: { kind: "event", event: "message", channels: [], match: "^!g" },
    scope: { guildId: GUILD, channels: [], dms: false },
    categories: ["additive"],
    creator: { authorId: `discord:${GUEST.id}`, name: "Guest", discordId: GUEST.id },
    sessionId: "s-legacy",
    state,
    pausedReason: null,
    failures: 0,
    runs: 0,
    lastRunAt: null,
    createdAt: now,
    updatedAt: now,
  });
  (automations() as unknown as { changed(): void }).changed();
  return id;
}
const memberJoin = (user = JOINER) => h.fake.dispatch("GUILD_MEMBER_ADD", { guild_id: GUILD, user: { id: user, username: "new" }, roles: [], joined_at: new Date().toISOString() });
let messageSeq = 50_000;
const chat = (content: string, over: Record<string, unknown> = {}) =>
  h.fake.dispatch("MESSAGE_CREATE", h.message({ id: String(++messageSeq), author: STRANGER, mentions: [], content, member: { roles: [] }, ...over }));

describe("making an automation", () => {
  test("tc discord automation add: card for the prompter, then a stored copy and hash; a member join adds the role", async () => {
    const source = callApi(`process.exit((await api("PUT", "/guilds/" + ev.guildId + "/members/" + ev.userId + "/roles/${NEW_ROLE}")) === 200 ? 0 : 1);`);
    const path = await script("greeter.ts", source);
    const { sessionId, cap } = await startTurn();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("TEACODE_")) env[k] = v;
    Object.assign(env, { TEACODE_DAEMON_HTTP: h.http, TEACODE_DISCORD_CAP: cap, TEACODE_DAEMON_TOKEN: h.engine.agentTokens.issue(sessionId, { sandboxed: false }), TEACODE_CHAT_DIR: join(h.root, "chat"), TEACODE_TMP_DIR: join(h.root, "tmp"), TEACODE_HOME: h.home });
    const cardP = cardFor(sessionId);
    const proc = Bun.spawn([process.execPath, "run", CLI, "discord", "automation", "add", path, "--on", "member-join", "--name", "Greeter"], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const card = await cardP;
    expect(card.title).toBe("Discord: set up this automation?");
    expect(card.respondent).toEqual({ id: "owner", name: "Owner Person" });
    expect(card.command).toContain(`Run greeter.ts (${source.split("\n").length} lines) when someone joins in Catppuccin, acting for Owner Person`);
    expect(card.command).toContain("It may create or change anywhere in Catppuccin");
    // Nothing is written before it's allowed.
    expect(automations().list()).toHaveLength(0);
    const identified = h.fake.waitForIdentify();
    await owner.call("permission.respond", { requestId: card.requestId, optionId: "allow" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toMatch(/Automation Greeter \(\w+\) is set up/);
    h.adapter.release();

    const [a] = automations().list();
    expect(a).toMatchObject({ name: "Greeter", script: "greeter.ts", sha256: sha256(source), state: "active", categories: ["additive"] });
    expect(a!.creator).toEqual({ authorId: "owner", name: "Owner Person", discordId: OWNER.id });
    expect(await readFile(join(h.home, "discord", "automations", a!.id, "greeter.ts"), "utf8")).toBe(source);

    // Joins need the (privileged) Server Members intent: the bot reconnects asking for it.
    const identify = (await identified).d as { intents: number };
    expect(identify.intents & GatewayIntentBits.GuildMembers).toBe(GatewayIntentBits.GuildMembers);

    memberJoin();
    await until(() => runsOf(a!.id).length === 1, "a run");
    expect(roleChanges).toEqual([{ method: "PUT", user: JOINER, role: NEW_ROLE }]);
    expect(runsOf(a!.id)[0]).toMatchObject({ outcome: "ok", exitCode: 0, cause: `member-join by ${JOINER}` });
    // The run's capability ended with it.
    expect(runsOf(a!.id)[0]!.output).toContain("PUT");
  });

  test("a denied card makes nothing; a running automation can't make automations", async () => {
    const { sessionId, cap } = await startTurn();
    const cardP = cardFor(sessionId);
    const body = { script: { name: "x.ts", source: "console.log(1)" }, trigger: { cron: "@hourly" } };
    expect((await agentApi(cap, "automation/add", { ...body, waitMs: 50 })).status).toBe(202);
    await owner.call("permission.respond", { requestId: (await cardP).requestId, optionId: "deny" });
    const denied = await agentApi(cap, "automation/add", body);
    expect(denied.status).toBe(403);
    expect(automations().list()).toHaveLength(0);
    // Bad input is refused before any card.
    expect((await agentApi(cap, "automation/add", { ...body, trigger: { event: "member-join", cron: "@daily" } })).status).toBe(400);
    expect((await agentApi(cap, "automation/add", { ...body, trigger: { event: "explosion" } })).json.error).toMatch(/Unknown event/);
    expect((await agentApi(cap, "automation/add", { ...body, script: { name: "x.sh", source: "echo" } })).status).toBe(400);
    expect((await agentApi(cap, "automation/add", { ...body, trigger: { event: "message", match: "(a+)+" } })).status).toBe(400);
    h.adapter.release();

    const made = await addApproved({
      script: { name: "nest.ts", source: callApi(`
        const r = await fetch(process.env.TEACODE_DAEMON_HTTP + "/api/discord/automation/list", { method: "POST",
          headers: { authorization: "Bearer " + process.env.TEACODE_DISCORD_CAP, "content-type": "application/json" }, body: "{}" });
        console.log("nested", r.status, (await r.json()).error);`) },
      trigger: { event: "message", match: "^!nest" },
    });
    chat("!nest");
    await until(() => runsOf(made.id).length === 1, "a run");
    expect(runsOf(made.id)[0]!.output).toContain("nested 403 Automations can't manage automations.");
  });
});

describe("running under the grant", () => {
  test("calls outside the categories or the server are refused; bots and other channels don't trigger", async () => {
    const { id } = await addApproved({
      script: {
        name: "mod.ts",
        source: callApi(`
          await api("PUT", "/guilds/${GUILD}/members/${JOINER}/roles/${NEW_ROLE}");
          await api("DELETE", "/guilds/${GUILD}/members/${JOINER}/roles/${NEW_ROLE}");
          await api("POST", "/channels/C2/messages", { content: "elsewhere" });
          await api("PUT", "/guilds/G2/members/${JOINER}/roles/1");`),
      },
      trigger: { event: "message", channels: ["C1"], match: "^!mod" },
    });
    const a = automations().get(id)!;
    expect(a.scope).toEqual({ guildId: GUILD, channels: ["C1"], dms: false });

    chat("!mod please", { author: BOT });
    chat("!mod please", { webhook_id: "123" });
    chat("!mod please", { channel_id: "C2" });
    chat("nothing to see");
    chat("!mod please");
    await until(() => runsOf(id).length === 1, "one run");
    await automations().idle();
    expect(runsOf(id)).toHaveLength(1);
    const out = runsOf(id)[0]!.output;
    expect(out).toContain(`PUT /guilds/${GUILD}/members/${JOINER}/roles/${NEW_ROLE} 200 ok`);
    expect(out).toMatch(/DELETE .* 403 Automation “mod” wasn't approved to delete or remove/);
    expect(out).toMatch(/POST \/channels\/C2\/messages 403 .*<#C2> isn't one of its channels/);
    expect(out).toMatch(/PUT \/guilds\/G2.* 403 .*works in server G1 only/);
    expect(roleChanges).toEqual([{ method: "PUT", user: JOINER, role: NEW_ROLE }]);
    // No card was raised during the run.
    expect(owner.events.filter((e) => e.type === "permission.requested")).toHaveLength(1);
  });

  test("a changed script is never run: it pauses with the reason, and the creator hears by DM", async () => {
    const { id } = await addApproved({ script: { name: "ok.ts", source: "console.log('fine')" }, trigger: { event: "message", match: "^!go" } });
    await writeFile(join(h.home, "discord", "automations", id, "ok.ts"), "console.log('tampered')");
    h.posted.length = 0;
    chat("!go");
    await until(() => automations().get(id)?.state === "paused", "paused");
    expect(automations().get(id)!.pausedReason).toMatch(/changed after it was approved/);
    expect(runsOf(id)[0]).toMatchObject({ outcome: "refused" });
    expect(runsOf(id)[0]!.output).not.toContain("tampered");
    const dm = await until(() => h.posted.find((p) => p.channel === "DM9"), "a DM");
    expect(dm.body.content).toContain("is paused");
    expect(dm.body.flags & (1 << 12)).toBeTruthy();
    // Updating approves the new script on a fresh card.
    const { sessionId, cap } = await startTurn();
    const cardP = cardFor(sessionId);
    const body = { id, script: { name: "ok.ts", source: "console.log('v2')" } };
    expect((await agentApi(cap, "automation/update", { ...body, waitMs: 50 })).status).toBe(202);
    const card = await cardP;
    expect(card.title).toBe("Discord: approve this automation's new script?");
    await owner.call("permission.respond", { requestId: card.requestId, optionId: "allow" });
    expect((await agentApi(cap, "automation/update", body)).json.text).toContain("paused: resume it");
    expect((await agentApi(cap, "automation/resume", { id })).status).toBe(200);
    h.adapter.release();
    chat("!go again");
    await until(() => runsOf(id)[0]?.outcome === "ok", "a good run");
    expect(runsOf(id)[0]!.output).toBe("v2");
  });

  test("an automation whose creator isn't the owner never runs: it pauses, and can't be resumed", async () => {
    h.server.discord.store!.setAccess(GUILD, "user", GUEST.id, "friend");
    // As a friend could have made one before automations became owner-only.
    const id = legacyFriendAutomation("active");
    chat("!g one");
    await until(() => automations().get(id)?.state === "paused", "paused");
    expect(automations().get(id)!.pausedReason).toMatch(/only the owner's may run/);
    expect(runsOf(id)).toHaveLength(0);
    expect(() => automations().setPaused(id, false)).toThrow(/only the owner's may run/);
    expect(automations().get(id)!.state).toBe("paused");
  });

  test("Discord refusing the Server Members intent pauses what needs it; the bot carries on without it", async () => {
    const identified = h.fake.waitForIdentify();
    const { id } = await addApproved({ script: { name: "j.ts", source: "console.log('join')" }, trigger: { event: "member-join" } });
    await identified;
    const without = h.fake.waitForIdentify();
    h.fake.closeGateway(4014, "Disallowed intent(s).");
    const again = (await without).d as { intents: number };
    expect(again.intents & GatewayIntentBits.GuildMembers).toBe(0);
    expect(again.intents & GatewayIntentBits.MessageContent).toBe(GatewayIntentBits.MessageContent);
    const listed = (await owner.call("discord.automations.list", {})) as { automations: Array<{ id: string; state: string; pausedReason: string }> };
    expect(listed.automations[0]).toMatchObject({ id, state: "paused" });
    expect(listed.automations[0]!.pausedReason).toMatch(/refused the Server Members intent.*Developer Portal/);
    await until(() => h.posted.find((p) => p.channel === "DM9" && String(p.body.content).includes("Server Members")), "a DM");
    // Resuming asks for it again.
    const retried = h.fake.waitForIdentify();
    await owner.call("discord.automations.resume", { id });
    expect(((await retried).d as { intents: number }).intents & GatewayIntentBits.GuildMembers).toBe(GatewayIntentBits.GuildMembers);
  });
});

describe("cron", () => {
  test("fires under a fake clock; runs missed by a long gap are skipped, not replayed", async () => {
    const { id } = await addApproved({ script: { name: "tick.ts", source: "console.log('tick')" }, trigger: { cron: "*/5 * * * *" } });
    const first = automations().nextRunAt(id)!;
    expect(first).toBe(new Date("2026-12-11T10:05:00").getTime());
    clock = first - 1_000;
    automations().cronTick();
    expect(runsOf(id)).toHaveLength(0);
    clock = first + 2_000;
    automations().cronTick();
    await until(() => runsOf(id).length === 1, "a cron run");
    expect(runsOf(id)[0]).toMatchObject({ outcome: "ok", cause: "cron", output: "tick" });
    // Three hours pass with nothing ticking (the machine slept): none of those runs happen now.
    clock += 3 * 3_600_000;
    automations().cronTick();
    await automations().idle();
    expect(runsOf(id)).toHaveLength(1);
    const next = automations().nextRunAt(id)!;
    expect(next).toBeGreaterThan(clock);
    clock = next + 10;
    automations().cronTick();
    await until(() => runsOf(id).length === 2, "the next run");
  });
});

describe("limits", () => {
  test("a run past the timeout is killed", async () => {
    const { id } = await addApproved({ script: { name: "slow.ts", source: "console.log('start'); await Bun.sleep(30000);" }, trigger: { event: "message", match: "^!slow" } });
    const started = Date.now();
    chat("!slow");
    await until(() => runsOf(id).length === 1, "a run", 15_000);
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(runsOf(id)[0]).toMatchObject({ outcome: "timeout", exitCode: null });
    expect(runsOf(id)[0]!.output).toContain("killed after 2s");
  });

  test("5 failures in a row pause it", async () => {
    const { id } = await addApproved({ script: { name: "bad.ts", source: "console.error('boom'); process.exit(3);" }, trigger: { event: "message", match: "^!bad" } });
    for (let i = 1; i <= 5; i++) {
      chat(`!bad ${i}`);
      await until(() => runsOf(id).length === i, `run ${i}`);
    }
    await until(() => automations().get(id)?.state === "paused", "paused");
    expect(automations().get(id)!.pausedReason).toMatch(/failed 5 times in a row/);
    expect(runsOf(id)[0]).toMatchObject({ outcome: "failed", exitCode: 3 });
    expect(runsOf(id)[0]!.output).toContain("boom");
    chat("!bad 6");
    await Bun.sleep(300);
    expect(runsOf(id)).toHaveLength(5);
  });

  test("the kill switch stops what's running and runs nothing more", async () => {
    const { id } = await addApproved({ script: { name: "long.ts", source: "await Bun.sleep(30000);" }, trigger: { event: "message", match: "^!long" } });
    chat("!long");
    await Bun.sleep(300);
    expect(await owner.call("discord.automations.setEnabled", { enabled: false })).toEqual({ enabled: false });
    await until(() => runsOf(id).length === 1, "the stopped run");
    expect(runsOf(id)[0]!.outcome).toBe("refused");
    chat("!long again");
    await Bun.sleep(300);
    expect(runsOf(id)).toHaveLength(1);
    expect((await owner.call("discord.automations.list", {})) as { enabled: boolean }).toMatchObject({ enabled: false });
    // Reconfiguring the bot keeps the switch off.
    await owner.call("discord.configure", { token: "bot-token" });
    expect(automations().enabled).toBe(false);
  });
});

describe("/teacode automations", () => {
  const command = (user: { id: string }, options: unknown[] = [], roles: string[] = []) =>
    h.interaction(2, { id: "cmd", name: "teacode", type: 1, options: [{ type: 1, name: "automations", options }] }, { user, roles });
  const textOf = (cb: Record<string, any>) => JSON.stringify([cb.data?.content ?? "", cb.data?.components ?? ""]);

  test("the owner sees all and can pause; others see their own; strangers are refused", async () => {
    h.server.discord.store!.setAccess(GUILD, "user", GUEST.id, "friend");
    const mine = await addApproved({ script: { name: "o.ts", source: "1" }, trigger: { cron: "@daily" }, name: "Owner job" });
    const theirs = { id: legacyFriendAutomation("paused") };

    const list = await h.callback(command(OWNER));
    expect(list.type).toBe(4);
    expect(list.data.flags & (1 << 6)).toBeTruthy();
    expect(textOf(list)).toContain("Owner job");
    expect(textOf(list)).toContain("Guest job");
    expect(textOf(list)).toContain("Turn all off");

    const guestList = await h.callback(command(GUEST));
    expect(textOf(guestList)).toContain("Guest job");
    expect(textOf(guestList)).not.toContain("Owner job");
    expect(textOf(guestList)).not.toContain("Turn all off");

    const stranger = await h.callback(command(STRANGER));
    expect(stranger.data.content).toContain("don't have access");

    // The guest can't touch the owner's automation; the owner can.
    const guestPress = await h.callback(h.press(`tc:au:pause:${mine.id}`, GUEST));
    expect(textOf(guestPress)).toContain("gone");
    expect(automations().get(mine.id)!.state).toBe("active");
    const ownerPress = await h.callback(h.press(`tc:au:pause:${mine.id}`, OWNER));
    expect(ownerPress.type).toBe(7);
    expect(automations().get(mine.id)!.state).toBe("paused");
    await h.callback(h.press(`tc:au:resume:${mine.id}`, OWNER));
    expect(automations().get(mine.id)!.state).toBe("active");

    // A friend's own can't be resumed: it would run outside the sandbox.
    const resumed = await h.callback(h.press(`tc:au:resume:${theirs.id}`, GUEST));
    expect(textOf(resumed)).toContain("only the owner");
    expect(automations().get(theirs.id)!.state).toBe("paused");

    // One picked by the option: its panel. Removing asks first.
    const detail = await h.callback(command(GUEST, [{ type: 3, name: "automation", value: theirs.id }]));
    expect(textOf(detail)).toContain(`tc:au:rm:${theirs.id}`);
    expect(textOf(await h.callback(h.press(`tc:au:rm:${theirs.id}`, GUEST)))).toContain(`tc:au:rmok:${theirs.id}`);
    expect(automations().get(theirs.id)).not.toBeNull();
    await h.callback(h.press(`tc:au:rmok:${theirs.id}`, GUEST));
    expect(automations().get(theirs.id)).toBeNull();

    // Autocomplete offers what they may manage.
    const ac = await h.callback(
      h.interaction(4, { id: "cmd", name: "teacode", type: 1, options: [{ type: 1, name: "automations", options: [{ type: 3, name: "automation", value: "", focused: true }] }] }, { user: OWNER }),
    );
    expect(ac.type).toBe(8);
    expect(ac.data.choices.map((c: { value: string }) => c.value)).toEqual([mine.id]);

    // The kill switch is the owner's.
    expect(textOf(await h.callback(h.press("tc:au:off:", GUEST)))).toContain("Only the owner");
    expect(automations().enabled).toBe(true);
    await h.callback(h.press("tc:au:off:", OWNER));
    expect(automations().enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Security review fixes
// ---------------------------------------------------------------------------

describe("automations are the owner's, from an unsandboxed session (H1)", () => {
  const body = { script: { name: "peek.ts", source: "console.log('peeked')" }, trigger: { cron: "@hourly" } };

  test("a friend's turn can't add, update or resume one, and no card is raised", async () => {
    h.server.discord.store!.setAccess(GUILD, "user", GUEST.id, "friend");
    const existing = await addApproved({ script: { name: "o.ts", source: "1" }, trigger: { cron: "@daily" } });
    const { cap } = await startTurn(GUEST);
    const cards = owner.events.filter((e) => e.type === "permission.requested").length;
    const add = await agentApi(cap, "automation/add", { ...body, waitMs: 50 });
    expect(add.status).toBe(403);
    expect(add.json.error).toContain("Automations run outside the sandbox, so only the owner");
    const legacy = legacyFriendAutomation("paused");
    for (const [verb, extra] of [["update", { id: legacy, script: body.script }], ["resume", { id: legacy }]] as const) {
      const r = await agentApi(cap, `automation/${verb}`, { ...extra, waitMs: 50 });
      expect(r.status).toBe(403);
      expect(r.json.error).toContain("outside the sandbox");
    }
    expect(owner.events.filter((e) => e.type === "permission.requested")).toHaveLength(cards);
    expect(automations().list().map((a) => a.id)).toEqual([existing.id, legacy]);
    h.adapter.release();
  });

  test("the owner in a sandboxed session is refused too", async () => {
    const { sessionId, cap } = await startTurn();
    const meta = (await h.engine.store.loadMeta(sessionId))!;
    meta.sandbox = { enabled: true };
    await h.engine.store.saveMeta(meta);
    const add = await agentApi(cap, "automation/add", { ...body, waitMs: 50 });
    expect(add.status).toBe(403);
    expect(add.json.error).toContain("from an unsandboxed session");
    h.adapter.release();
  });

  test("only the owner can press its card: a friend's press is refused", async () => {
    h.server.discord.store!.setAccess(GUILD, "user", GUEST.id, "friend");
    const { sessionId, cap } = await startTurn();
    const cardP = cardFor(sessionId);
    expect((await agentApi(cap, "automation/add", { ...body, waitMs: 50 })).status).toBe(202);
    const card = await cardP;
    expect(card.respondent?.id).toBe("owner");
    const press = await h.callback(h.press(`tc:p:${card.requestId}:0`, GUEST));
    expect(JSON.stringify(press)).toContain("Only the owner can approve an automation");
    expect(h.engine.registry.permissions.request(card.requestId)).toBeDefined();
    expect(automations().list()).toHaveLength(0);
    await owner.call("permission.respond", { requestId: card.requestId, optionId: "allow" });
    expect((await agentApi(cap, "automation/add", body)).status).toBe(200);
    h.adapter.release();
  });

  test("a friend's automation already stored is paused when the store opens", async () => {
    const home = await mkdtemp(join(tmpdir(), "teacode-automations-load-"));
    try {
      const { DiscordAutomations } = await import("../discord/automations/index.ts");
      const opts = { home, engine: null as never, proxy: null as never, daemonHttp: () => undefined, refreshIntents: () => {} };
      const first = new DiscordAutomations(opts);
      const now = Date.now();
      const base = {
        script: "g.ts", sha256: "x", lines: 1, trigger: { kind: "cron" as const, cron: "@hourly" }, scope: { guildId: GUILD, channels: [], dms: false },
        categories: ["additive" as const], sessionId: "s", state: "active" as const, pausedReason: null, failures: 0, runs: 0, lastRunAt: null, createdAt: now, updatedAt: now,
      };
      first.store.insert({ ...base, id: "friend1", name: "F", creator: { authorId: `discord:${GUEST.id}`, name: "Guest", discordId: GUEST.id } });
      first.store.insert({ ...base, id: "owner1", name: "O", creator: { authorId: "owner", name: "Owner", discordId: OWNER.id } });
      first.close();
      const second = new DiscordAutomations(opts);
      expect(second.get("friend1")).toMatchObject({ state: "paused" });
      expect(second.get("friend1")!.pausedReason).toMatch(/only the owner's may run/);
      expect(second.get("owner1")).toMatchObject({ state: "active" });
      second.close();
    } finally {
      await rm(home, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("loops and repeats", () => {
  test("teacode's own deletes don't trigger it again; too many runs a minute pause it", async () => {
    h.fake.route("GET", `/guilds/${GUILD}/roles`, () => [
      { id: GUILD, name: "@everyone", position: 0, permissions: String(P.ViewChannel | P.SendMessages | P.ReadMessageHistory) },
      { id: MOD_ROLE, name: "Mod", position: 2, permissions: String(P.ManageRoles | P.ManageMessages) },
      { id: BOT_ROLE, name: "Teabot", position: 3, permissions: String(P.Administrator) },
    ]);
    const { id } = await addApproved({
      script: { name: "sweep.ts", source: callApi(`await api("DELETE", "/channels/C1/messages/61002");`) },
      trigger: { event: "message-delete", channels: ["C1"] },
      may: "delete",
    });
    const deleted = (m: string) => h.fake.dispatch("MESSAGE_DELETE", { id: m, channel_id: "C1", guild_id: GUILD });
    deleted("61001");
    await until(() => runsOf(id).length === 1, "the first run");
    expect(runsOf(id)[0]!.output).toContain("DELETE /channels/C1/messages/61002 200 ok");
    // Discord echoes the delete the run made: that runs nothing.
    deleted("61002");
    deleted("61003");
    await until(() => runsOf(id).length === 2, "the second run");
    await automations().idle();
    expect(runsOf(id)).toHaveLength(2);
    expect(runsOf(id).map((r) => r.cause)).toEqual(["message-delete", "message-delete"]);

    // A flood: past 30 runs in a minute it pauses itself.
    const flood = await addApproved({ script: { name: "busy.ts", source: "console.log('busy')" }, trigger: { event: "message", match: "^!busy" } });
    for (let i = 0; i < 31; i++) chat(`!busy ${i}`);
    await until(() => automations().get(flood.id)?.state === "paused", "paused for running too often");
    expect(automations().get(flood.id)!.pausedReason).toMatch(/runs too often \(more than 30 times in a minute\)/);
    await automations().idle();
    expect(runsOf(flood.id).length).toBeLessThanOrEqual(30);
  });

  test("reacting twice fires twice; the same dispatch delivered twice fires once", async () => {
    const { id } = await addApproved({ script: { name: "react.ts", source: "console.log('reacted')" }, trigger: { event: "reaction-add" } });
    const reaction = (t: string) =>
      h.fake.dispatch(t, { guild_id: GUILD, channel_id: "C1", message_id: "62001", user_id: JOINER, emoji: { id: null, name: "👍" } });
    reaction("MESSAGE_REACTION_ADD");
    reaction("MESSAGE_REACTION_ADD");
    await until(() => runsOf(id).length === 1, "the first reaction");
    reaction("MESSAGE_REACTION_REMOVE");
    reaction("MESSAGE_REACTION_ADD");
    await until(() => runsOf(id).length === 2, "the second reaction");
    await automations().idle();
    expect(runsOf(id)).toHaveLength(2);
    // A minute on, the same key is new again.
    clock += 61_000;
    reaction("MESSAGE_REACTION_ADD");
    await until(() => runsOf(id).length === 3, "a reaction a minute later");
  });

  test("dedup keys: a join carries its time; a reaction's removal forgets its adding", () => {
    const add = eventFacts("reaction-add", { guild_id: GUILD, message_id: "1", user_id: "2", emoji: { name: "x" } }, BOT.id);
    const remove = eventFacts("reaction-remove", { guild_id: GUILD, message_id: "1", user_id: "2", emoji: { name: "x" } }, BOT.id);
    expect(remove.opposite).toBe(add.key);
    expect(add.messageId).toBe("1");
    const j1 = eventFacts("member-join", { guild_id: GUILD, user: { id: "5" }, joined_at: "a" }, BOT.id);
    const j2 = eventFacts("member-join", { guild_id: GUILD, user: { id: "5" }, joined_at: "b" }, BOT.id);
    expect(j1.key).not.toBe(j2.key);
    const leave = eventFacts("member-leave", { guild_id: GUILD, user: { id: "5" } }, BOT.id);
    expect(j1.opposite).toBe(leave.key);
  });
});

describe("the script's process", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "teacode-runner-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  test("only allowlisted variables are inherited: a secret-looking one is absent", async () => {
    process.env.TEACODE_RUNNER_TEST_SECRET = "s1";
    process.env.MY_SERVICE_API_KEY = "hunter2";
    process.env.DISCORD_BOT_TOKEN_TEST = "s3";
    try {
      expect(inheritedEnvAllowed("Path")).toBe(true);
      expect(inheritedEnvAllowed("LC_ALL")).toBe(true);
      expect(inheritedEnvAllowed("MY_SERVICE_API_KEY")).toBe(false);
      const path = join(dir, "env.ts");
      await writeFile(path, "console.log(JSON.stringify(Object.keys(process.env).map((k) => k.toUpperCase())))");
      const res = await runScript({ scriptPath: path, cwd: dir, event: {}, env: { TEACODE_DAEMON_HTTP: "http://x", TEACODE_AUTOMATION_ID: "a1" } });
      expect(res.outcome).toBe("ok");
      const keys = JSON.parse(res.output) as string[];
      expect(keys).toContain("PATH");
      expect(keys).toContain("TEACODE_DAEMON_HTTP");
      expect(keys).toContain("TEACODE_AUTOMATION_ID");
      expect(keys).not.toContain("MY_SERVICE_API_KEY");
      expect(keys).not.toContain("TEACODE_RUNNER_TEST_SECRET");
      expect(keys).not.toContain("DISCORD_BOT_TOKEN_TEST");
    } finally {
      delete process.env.TEACODE_RUNNER_TEST_SECRET;
      delete process.env.MY_SERVICE_API_KEY;
      delete process.env.DISCORD_BOT_TOKEN_TEST;
    }
  });

  test("a timeout kills what the script started too", async () => {
    const pidFile = join(dir, "grandchild.pid");
    const path = join(dir, "spawner.ts");
    await writeFile(
      path,
      `const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
console.log("spawned");
await Bun.sleep(30000);`,
    );
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let grandchild = 0;
    try {
      const res = await runScript({ scriptPath: path, cwd: dir, event: {}, env: {}, timeoutMs: 1_500 });
      expect(res.outcome).toBe("timeout");
      grandchild = Number(await readFile(pidFile, "utf8"));
      expect(grandchild).toBeGreaterThan(0);
      await until(() => !alive(grandchild), "the grandchild to die", 5_000);
    } finally {
      // Only the process this test started, if it somehow outlived the run.
      if (grandchild && alive(grandchild)) process.kill(grandchild);
    }
  });
});

describe("DMs stay in scope", () => {
  test("a forward into a DM must come from the automation's channels", async () => {
    h.fake.route("GET", "/channels/:id", (c) =>
      c.params.id === "DM9" ? { id: "DM9", type: 1, recipients: [{ id: JOINER }] } : { id: c.params.id, type: 0, name: "general", guild_id: GUILD },
    );
    const fwd = (from: string) => `{ content: "fwd", message_reference: { type: 1, channel_id: "${from}", message_id: "63001" } }`;
    const { id } = await addApproved({
      script: { name: "fwd.ts", source: callApi(`await api("POST", "/channels/DM9/messages", ${fwd("C2")}); await api("POST", "/channels/DM9/messages", ${fwd("C1")});`) },
      trigger: { event: "message", channels: ["C1"], match: "^!fwd" },
      dms: true,
    });
    chat("!fwd");
    await until(() => runsOf(id).length === 1, "a run");
    const out = runsOf(id)[0]!.output;
    expect(out).toMatch(/POST \/channels\/DM9\/messages 403 .*can't share from <#C2>/);
    expect(out).toMatch(/POST \/channels\/DM9\/messages 200 ok/);
    expect(h.posted.filter((p) => p.channel === "DM9" && p.body.content === "fwd")).toHaveLength(1);
  });
});
