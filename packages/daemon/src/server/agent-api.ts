import { parseAskQuestions, type AskInfo } from "@teacode/protocol";
import type { SessionEngine } from "../engine/session-engine.ts";
import { formatAskResult, normalizeAskId } from "../engine/asks.ts";
import { join } from "node:path";
import { snapshotFileInRoots } from "../sandbox/safe-read.ts";
import { getSessionTmpDir, isSafeId, resolveCwd } from "../storage/paths.ts";
import { parseYieldArg } from "../tools/bash-tool-schema.ts";
import { shellAge } from "../context/system-prompt.ts";
import { DISCORD_HOLD_GRACE_MS, type DiscordProxy } from "../discord/proxy/index.ts";

/**
 * Who called `/api/*`, from its bearer token:
 *  - owner:   the owner token (the owner's own CLI): any session.
 *  - agent:   the daemon's agent token (vendor agents' MCP servers): any
 *             session that isn't sandboxed.
 *  - session: a per-session token (agents' shells): that session only, and
 *             sandboxed when it was minted for a sandboxed shell.
 */
export type AgentCaller = { kind: "owner" } | { kind: "agent" } | { kind: "session"; sessionId: string; sandboxed: boolean };

/** What a route may do for its caller: `sandboxed` turns on the daemon-side limits (sandbox/limits.ts). */
export interface AgentCallContext {
  sandboxed: boolean;
}

const forbid = (error: string) => Response.json({ error }, { status: 403 });

/**
 * Binds a request to its caller's session: a session token's session fills a
 * missing body `sessionId` and refuses a different one (a subagent id of the
 * same session is fine: subagents live under their session). The sandbox's
 * limits apply when the token or the session says so; never on loopback
 * origin, which sandboxed code can reach too (srt's anonymous-loopback residual).
 */
export async function authorizeAgentCall(
  engine: SessionEngine,
  caller: AgentCaller,
  body: Record<string, unknown>,
): Promise<{ ok: true; ctx: AgentCallContext } | { ok: false; res: Response }> {
  const named = body.sessionId;
  if (caller.kind === "session") {
    if (named !== undefined && named !== null && named !== "" && named !== caller.sessionId) {
      return { ok: false, res: forbid("This token belongs to another session: an agent can act only for its own session.") };
    }
    body.sessionId = caller.sessionId;
    const sandboxed = caller.sandboxed || (await engine.sandbox.isSandboxed(caller.sessionId));
    return { ok: true, ctx: { sandboxed } };
  }
  const sessionId = typeof named === "string" && isSafeId(named) ? named : "";
  const sandboxed = sessionId ? await engine.sandbox.isSandboxed(sessionId) : false;
  if (caller.kind === "agent" && sandboxed) {
    return { ok: false, res: forbid("A sandboxed session's agents call teacode with their session's own token, not the daemon's.") };
  }
  return { ok: true, ctx: { sandboxed } };
}

/**
 * `/api/*` routes that spawned agents (the `tc` CLI, the MCP bash server) call
 * back into. The caller has already checked the bearer token and bound the
 * body to its session (authorizeAgentCall).
 */
export async function handleAgentApi(
  engine: SessionEngine,
  pathname: string,
  body: Record<string, unknown>,
  ctx: AgentCallContext = { sandboxed: false },
): Promise<Response> {
  // Ids become directory names: refuse anything that isn't a plain id.
  for (const key of ["sessionId", "subagentId"] as const) {
    const value = body[key];
    if (value === undefined || value === null || (key === "subagentId" && value === "")) continue;
    if (typeof value !== "string" || !isSafeId(value)) {
      return Response.json({ error: `Invalid ${key}.` }, { status: 400 });
    }
  }
  if (pathname === "/api/tool-event") {
    // The handover line is the daemon's own; clients hide a `tc switch` row
    // beside it, so an agent must not be able to post one.
    if (String(body.tool ?? "").trim().toLowerCase() === "handover") {
      return Response.json({ error: "Reserved tool name." }, { status: 400 });
    }
    // Media the daemon would read (into the model's context, the UI) stays in a sandboxed session's folders.
    // What is kept is a snapshot taken from a handle checked after it was opened
    // (sandbox/safe-read.ts): later reads by path can't be swapped elsewhere.
    if (ctx.sandboxed) {
      const sessionId = String(body.sessionId ?? "");
      for (const key of ["mediaPath", "imagePath"] as const) {
        const value = body[key];
        if (typeof value !== "string" || !value) continue;
        const refused = await engine.sandboxPathRefusal(sessionId, value, "That file", true);
        if (refused) return forbid(refused);
        const roots = (await engine.sandboxRoots(sessionId, true)) ?? [];
        try {
          body[key] = snapshotFileInRoots(value, roots, join(getSessionTmpDir(engine.store.paths, sessionId), "pinned")).snapshotPath;
        } catch (err) {
          return forbid(`That file (${value}) couldn't be read from this sandboxed session's folders (${err instanceof Error ? err.message : String(err)}).`);
        }
      }
    }
    const result = await engine.reportCliToolEvent({
      sessionId: String(body.sessionId ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
      tool: String(body.tool ?? "tool"),
      title: String(body.title ?? ""),
      status: (body.status === "failed" || body.status === "running" ? body.status : "completed"),
      path: typeof body.path === "string" ? body.path : undefined,
      absolutePath: typeof body.absolutePath === "string" ? body.absolutePath : undefined,
      existed: typeof body.existed === "boolean" ? body.existed : undefined,
      diff: typeof body.diff === "string" ? body.diff : undefined,
      addedLines: typeof body.addedLines === "number" ? body.addedLines : undefined,
      removedLines: typeof body.removedLines === "number" ? body.removedLines : undefined,
      lineRange: typeof body.lineRange === "string" ? body.lineRange : undefined,
      detail: typeof body.detail === "string" ? body.detail : undefined,
      imagePath: typeof body.imagePath === "string" ? body.imagePath : undefined,
      mediaPath: typeof body.mediaPath === "string" ? body.mediaPath : undefined,
      mediaKind:
        body.mediaKind === "image" || body.mediaKind === "video" || body.mediaKind === "audio"
          ? body.mediaKind
          : undefined,
      mimeType: typeof body.mimeType === "string" ? body.mimeType : undefined,
      sizeBytes: typeof body.sizeBytes === "number" ? body.sizeBytes : undefined,
      output: typeof body.output === "string" ? body.output : undefined,
    });
    return Response.json({
      ok: true,
      id: result.info.id,
      mediaSupported: result.mediaSupported,
      mediaHint: result.mediaHint,
      note: result.note,
    });
  }
  if (pathname === "/api/notify") {
    await engine.notifyAgent({
      sessionId: String(body.sessionId ?? ""),
      message: String(body.message ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
    });
    return Response.json({ ok: true });
  }
  if (pathname === "/api/user-send") {
    const result = await engine.sendUserMessage({
      sessionId: String(body.sessionId ?? ""),
      content: String(body.content ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
    });
    return Response.json({ ok: true, ...result });
  }
  if (pathname === "/api/bash") {
    const result = await engine.runBashFromMcp({
      sessionId: String(body.sessionId ?? ""),
      command: String(body.command ?? ""),
      yieldSeconds: parseYieldArg(body.yield),
      background: body.background === true,
      title: String(body.title ?? "Run bash command"),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      agentRole: body.agentRole === "researcher" ? "researcher" : undefined,
      callId: typeof body.callId === "string" && body.callId ? body.callId.slice(0, 64) : undefined,
    });
    return Response.json(result);
  }
  if (pathname === "/api/delegate") {
    if (typeof body.to === "string") {
      // A follow-up to a subagent that already exists (`tc delegate --to <id>`).
      const result = await engine.messageSubagent({
        sessionId: String(body.sessionId ?? ""),
        to: body.to,
        prompt: typeof body.prompt === "string" ? body.prompt : "",
        subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
        sandboxed: ctx.sandboxed,
      });
      return Response.json(result);
    }
    const result = await engine.delegateSubagent({
      sessionId: String(body.sessionId ?? ""),
      prompt: String(body.prompt ?? ""),
      type: typeof body.type === "string" ? body.type : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      effort: typeof body.effort === "string" ? body.effort : undefined,
      title: typeof body.title === "string" ? body.title : undefined,
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
      sandboxed: ctx.sandboxed,
    });
    return Response.json(result);
  }
  if (pathname === "/api/switch") {
    const result = await engine.switchResponder({
      sessionId: String(body.sessionId ?? ""),
      ticket: String(body.ticket ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      background: body.background === true,
      sandboxed: ctx.sandboxed,
    });
    return Response.json(result);
  }
  if (pathname === "/api/web-search") {
    const result = await engine.runWebSearch({
      sessionId: String(body.sessionId ?? ""),
      query: String(body.query ?? ""),
      limit: typeof body.limit === "number" ? body.limit : undefined,
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
    });
    return Response.json(result, { status: result.statusCode ?? 200 });
  }
  if (pathname === "/api/web-fetch") {
    const result = await engine.runWebFetch({
      sessionId: String(body.sessionId ?? ""),
      url: String(body.url ?? ""),
      focus: typeof body.focus === "string" ? body.focus : undefined,
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
      sandboxed: ctx.sandboxed,
    });
    return Response.json(result, { status: result.statusCode ?? 200 });
  }
  if (pathname === "/api/browser") {
    const action = String(body.action ?? "") as
      | "new"
      | "page"
      | "exec"
      | "move"
      | "input"
      | "capture"
      | "resize"
      | "logs"
      | "snapshot";
    const result = await engine.runBrowserCommand({
      sessionId: String(body.sessionId ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
      action,
      tabId: typeof body.tabId === "string" ? body.tabId : undefined,
      params:
        body.params && typeof body.params === "object"
          ? (body.params as Record<string, unknown>)
          : {},
      sandboxed: ctx.sandboxed,
    });
    return Response.json(result);
  }
  if (pathname === "/api/tab") {
    const action = String(body.action ?? "") as "list" | "focus" | "close" | "open";
    const result = await engine.runTabCommand({
      sessionId: String(body.sessionId ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
      action,
      tabId: typeof body.tabId === "string" ? body.tabId : undefined,
      path: typeof body.path === "string" ? body.path : undefined,
      sandboxed: ctx.sandboxed,
    });
    return Response.json(result);
  }
  if (pathname === "/api/skill") {
    const action = body.action === "list" ? "list" : "read";
    const result = await engine.runSkillCommand({
      sessionId: String(body.sessionId ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
      action,
      name: typeof body.name === "string" ? body.name : undefined,
    });
    return Response.json(result);
  }
  if (pathname === "/api/memory") {
    // The memory folder is the owner's, outside any sandbox (runMemoryCommand refuses by the session too).
    if (ctx.sandboxed) {
      return Response.json({ ok: false, isError: true, output: engine.memoryBarredFor({ sandbox: { enabled: true } }) });
    }
    const args = Array.isArray(body.args) ? body.args.filter((a): a is string => typeof a === "string").slice(0, 64) : [];
    const result = await engine.runMemoryCommand({
      sessionId: String(body.sessionId ?? ""),
      subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
      parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
      args,
      stdin: typeof body.stdin === "string" ? body.stdin.slice(0, 64_000) : null,
    });
    return Response.json(result);
  }
  if (pathname === "/api/ask" || pathname.startsWith("/api/ask/")) return handleAskApi(engine, pathname, body);
  if (pathname === "/api/shell/wait") return handleShellWait(engine, body);
  if (pathname === "/api/shell/list") return handleShellList(engine, body);
  if (pathname === "/api/shell/stop") return handleShellStop(engine, body);
  if (pathname.startsWith("/api/mcp/")) return handleMcpApi(engine, pathname, body, ctx);
  return Response.json({ error: `Unknown API route: ${pathname}` }, { status: 404 });
}

/**
 * How long a request's hold on its shell outlasts it (ms): for the `tc`
 * commands that block on purpose by long-polling, the gap before the next
 * poll, so the hold spans the whole wait. Waiting for the user (`tc ask`
 * blocking, and its /api/ask/wait polls, `tc ask --wait`) or for a
 * background shell (`tc wait`). Other requests, `tc delegate` (one request
 * until the subagent is done) and the bounded ones such as `tc browser`
 * (up to its 30s desktop timeout), hold only while open.
 */
function holdGraceMs(pathname: string, body: Record<string, unknown>): number {
  if (pathname === "/api/ask") return body.background === true ? 0 : 5_000;
  return pathname === "/api/ask/wait" || pathname === "/api/shell/wait" ? 5_000 : 0;
}

/**
 * handleAgentApi, keeping the calling shell in the foreground while a `tc`
 * request from it is open: a command waiting on teacode (the user, a
 * subagent, the desktop app) gets its answer, however short its yield.
 */
export async function handleAgentApiHolding(
  engine: SessionEngine,
  pathname: string,
  body: Record<string, unknown>,
  ctx: AgentCallContext = { sandboxed: false },
): Promise<Response> {
  const parentToolId = typeof body.parentToolId === "string" ? body.parentToolId : "";
  // Only the caller's own shell is held (a shell id is no secret across sessions).
  const owner = parentToolId ? engine.shells.shellOwner(parentToolId) : null;
  const release = owner && owner.sessionId === body.sessionId ? engine.shells.holdForeground(parentToolId) : null;
  try {
    return await handleAgentApi(engine, pathname, body, ctx);
  } finally {
    if (release) {
      const grace = holdGraceMs(pathname, body);
      if (grace > 0) setTimeout(release, grace);
      else release();
    }
  }
}

/**
 * `/api/discord/*` (`tc discord`, scripts): authorized by the turn's
 * capability token alone (the bearer), never by the body's sessionId. A call
 * waiting on its card answers 202 "pending" within a poll window and the CLI
 * asks again, so its shell is held in the foreground for DISCORD_HOLD_GRACE_MS
 * after each request, like `tc ask`'s waits (see holdGraceMs).
 */
export async function handleDiscordAgentApi(
  engine: SessionEngine,
  proxy: DiscordProxy,
  pathname: string,
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const sessionId = proxy.sessionOf(token);
  const parentToolId = typeof body.parentToolId === "string" ? body.parentToolId : "";
  const owner = sessionId && parentToolId ? engine.shells.shellOwner(parentToolId) : null;
  const release = owner && owner.sessionId === sessionId ? engine.shells.holdForeground(parentToolId) : null;
  try {
    return await proxy.handle(token, pathname, body);
  } finally {
    if (release) setTimeout(release, DISCORD_HOLD_GRACE_MS);
  }
}

/**
 * Longest one `/api/shell/wait` long-poll is held (`tc wait` polls again until
 * its own timeout). The server no longer drops idle requests (see
 * rpc-server's routeHttp), so this only bounds how long a restarted daemon
 * goes unnoticed.
 */
const SHELL_WAIT_POLL_MAX_MS = 30_000;

const agentOf = (body: Record<string, unknown>) =>
  typeof body.subagentId === "string" && body.subagentId ? body.subagentId : undefined;

/** The most process ids `tc ps` names for one shell; a long tail is only counted. */
const PS_MAX_PIDS = 6;

/** "pid 27220 (+2: 27221, 27230)": the shell's root process, then what it started. */
export function shellPidsText(pids: readonly number[]): string {
  if (pids.length === 0) return "";
  const [root, ...rest] = pids;
  if (rest.length === 0) return `pid ${root}`;
  const shown = rest.slice(0, PS_MAX_PIDS - 1).join(", ");
  return `pid ${root} (+${rest.length}: ${shown}${rest.length > PS_MAX_PIDS - 1 ? ", …" : ""})`;
}

/** The closing line of `tc ps`: PIDs are for telling processes apart, not for killing. */
export const PS_FOOTER =
  "These are the OS process ids of your shells. To end one, run `tc stop <sh-id>`; don't kill or taskkill PIDs, since other processes on this machine (a model server, say) aren't yours.";

/** `tc ps`: the calling agent's running shells, the calling shell aside. -> { shells, text } */
async function handleShellList(engine: SessionEngine, body: Record<string, unknown>): Promise<Response> {
  const sessionId = String(body.sessionId ?? "");
  const shells = engine.shells.listShells(sessionId, {
    subagentId: agentOf(body),
    exclude: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
  });
  const pids = await Promise.all(shells.map((s) => engine.shells.shellPids(s.id)));
  const text =
    shells.length === 0
      ? "No running shells."
      : shells
          .map((s, i) => {
            const where = s.status === "backgrounded" ? "background" : "foreground";
            const cmd = (s.command ?? "").replace(/\s+/g, " ").trim();
            const pidText = shellPidsText(pids[i] ?? []);
            return `${s.id}  ${shellAge(s.startedAt)}  ${where}  ${s.title}\n    $ ${cmd.length > 120 ? `${cmd.slice(0, 119)}…` : cmd}\n    log: ${s.logDisplayPath}${pidText ? `\n    ${pidText}` : ""}`;
          })
          .join("\n") + `\n${PS_FOOTER}`;
  return Response.json({ ok: true, shells: shells.map((s, i) => ({ ...s, pids: pids[i] ?? [] })), text });
}

/**
 * `tc stop <sh-id>` ({ shellId }), or the MCP bash server passing on a
 * client's `notifications/cancelled` ({ callId }): stops one of the calling
 * agent's shells the way the UI's `tool.stop` does.
 */
function handleShellStop(engine: SessionEngine, body: Record<string, unknown>): Response {
  const sessionId = String(body.sessionId ?? "");
  if (typeof body.callId === "string" && body.callId) {
    const shellId = engine.shells.cancelCall(sessionId, body.callId.slice(0, 64));
    const stopped = shellId ? engine.stopTool(sessionId, shellId, { byAgent: true }).stopped : false;
    return Response.json({ ok: true, stopped, shellId });
  }
  const shellId = String(body.shellId ?? "").trim();
  if (!/^sh-[a-zA-Z0-9]{1,32}$/.test(shellId)) {
    return Response.json({ error: `Not a shell id: ${shellId || "(none)"}. Shell ids look like sh-1a2b3c4d.` }, { status: 400 });
  }
  if (shellId === body.parentToolId) {
    return Response.json({ error: "A shell can't stop itself." }, { status: 400 });
  }
  const owner = engine.shells.shellOwner(shellId);
  if (!owner || owner.sessionId !== sessionId || owner.subagentId !== agentOf(body)) {
    return Response.json({ error: `No running shell ${shellId} of yours. \`tc ps\` lists them.` }, { status: 404 });
  }
  const { stopped } = engine.stopTool(sessionId, shellId, { byAgent: true });
  return Response.json({ ok: true, stopped, text: stopped ? `Stopped ${shellId}.` : `${shellId} had already ended.` });
}

/**
 * `tc wait <sh-id>`: { shellId, timeoutMs? } -> { state: done|running|lost, exitCode?, text?, logPath? };
 * still running: with `message` when one arrived for the agent, `quietMs` and the `tail` of its output.
 */
async function handleShellWait(engine: SessionEngine, body: Record<string, unknown>): Promise<Response> {
  const sessionId = String(body.sessionId ?? "");
  const shellId = String(body.shellId ?? "").trim();
  if (!/^sh-[a-zA-Z0-9]{1,32}$/.test(shellId)) {
    return Response.json({ error: `Not a shell id: ${shellId || "(none)"}. Shell ids look like sh-1a2b3c4d.` }, { status: 400 });
  }
  if (shellId === body.parentToolId) {
    return Response.json({ error: "A shell can't wait for itself." }, { status: 400 });
  }
  const timeoutMs = Math.min(SHELL_WAIT_POLL_MAX_MS, Math.max(0, Number(body.timeoutMs ?? SHELL_WAIT_POLL_MAX_MS) || 0));
  const waiting = engine.shells.waitForShell(sessionId, shellId, timeoutMs, agentOf(body));
  // One that came in between two polls: asked once this wait is open, so none slips past both.
  if (await engine.hasMessageWaiting(sessionId, agentOf(body))) engine.shells.endWaits(sessionId, agentOf(body));
  const res = await waiting;
  if (res.state === "done") return Response.json({ ok: true, state: "done", exitCode: res.exitCode, text: res.text });
  if (res.state === "running") {
    return Response.json({ ok: true, state: "running", logPath: res.logDisplayPath, quietMs: res.quietMs, tail: res.tail, message: res.message === true });
  }
  // Not one this daemon ran (or long gone): what the session log kept of it.
  const detail = await engine.store.getSessionDetail(sessionId, 0, 0, false).catch(() => null);
  const tool = detail?.tools.find((t) => t.id === shellId);
  if (!tool) return Response.json({ error: `No shell ${shellId} in this session.` }, { status: 404 });
  const ended = tool.status !== "running" && tool.status !== "backgrounded";
  const text = `${tool.exitCode !== undefined && tool.exitCode !== null ? `[exit ${tool.exitCode}]
` : ""}${tool.output ?? ""}`.trim();
  return Response.json({
    ok: true,
    state: ended ? "done" : "lost",
    exitCode: tool.exitCode ?? null,
    text: ended ? text : "",
    logPath: tool.logPath,
  });
}

/** Longest a `/api/ask/wait` long-poll is held (the CLI polls again until there's an answer). */
const ASK_POLL_MAX_MS = 30_000;

/**
 * `tc ask`:
 *  - /api/ask:        { questions, background? } -> { id, path, displayPath } (400 with `error` lines if invalid)
 *  - /api/ask/wait:   { askId, timeoutMs? } -> { status, text, ask } once resolved or after the poll window
 *  - /api/ask/status: { askId } -> { status, text, ask }
 */
async function handleAskApi(engine: SessionEngine, pathname: string, body: Record<string, unknown>): Promise<Response> {
  const sessionId = String(body.sessionId ?? "");
  const meta = sessionId ? await engine.store.loadMeta(sessionId).catch(() => null) : null;
  if (!meta) return Response.json({ error: `Session ${sessionId} not found` }, { status: 404 });
  const subagentId = typeof body.subagentId === "string" && body.subagentId ? body.subagentId : undefined;
  if (pathname === "/api/ask") {
    const parsed = parseAskQuestions(body.questions);
    if (!parsed.ok) return Response.json({ error: parsed.errors.join("\n") }, { status: 400 });
    const ask = await engine.asks.create({
      sessionId,
      subagentId,
      questions: parsed.questions,
      background: body.background === true,
      agent: engine.askingAgentLabel(sessionId, subagentId),
    });
    return Response.json({ ok: true, id: ask.id, path: engine.asks.absolutePath(ask), displayPath: ask.path });
  }
  const askId = normalizeAskId(String(body.askId ?? ""));
  if (!/^[a-z0-9]{4,16}$/.test(askId)) return Response.json({ error: "Invalid ask id." }, { status: 400 });
  let ask: AskInfo | null;
  if (pathname === "/api/ask/wait") {
    const timeoutMs = Math.min(ASK_POLL_MAX_MS, Math.max(0, Number(body.timeoutMs ?? ASK_POLL_MAX_MS) || 0));
    ask = await engine.asks.wait(sessionId, askId, timeoutMs);
  } else if (pathname === "/api/ask/status") {
    ask = await engine.asks.get(sessionId, askId);
  } else {
    return Response.json({ error: `Unknown API route: ${pathname}` }, { status: 404 });
  }
  if (!ask) return Response.json({ error: `No question ask-${askId} in this session.` }, { status: 404 });
  return Response.json({ ok: true, status: ask.status, text: formatAskResult(ask), path: engine.asks.absolutePath(ask), ask });
}

/**
 * The MCP aggregator (`mcp-bash-server`) and `tc mcp`:
 *  - /api/mcp/version: { version }, cheap, polled to notice toggles and tool changes
 *  - /api/mcp/tools:   { version, tools, servers } the session's agents get
 *  - /api/mcp/call:    { name, arguments } -> the MCP tools/call result
 */
async function handleMcpApi(engine: SessionEngine, pathname: string, body: Record<string, unknown>, ctx: AgentCallContext): Promise<Response> {
  if (pathname === "/api/mcp/version") return Response.json({ version: engine.mcp.version });
  // MCP servers run as the user, outside any sandbox: a sandboxed session gets none.
  if (ctx.sandboxed) {
    if (pathname === "/api/mcp/tools") return Response.json({ version: engine.mcp.version, tools: [], servers: [] });
    if (pathname === "/api/mcp/call") {
      return Response.json({
        content: [{ type: "text", text: "MCP servers aren't available in a sandboxed session: they run outside the sandbox." }],
        isError: true,
      });
    }
  }
  const sessionId = String(body.sessionId ?? "");
  const meta = sessionId ? await engine.store.loadMeta(sessionId).catch(() => null) : null;
  if (!meta) return Response.json({ error: `Session ${sessionId} not found` }, { status: 404 });
  const cwd = meta.cwd ? resolveCwd(meta.cwd) : undefined;
  if (pathname === "/api/mcp/tools") {
    const version = engine.mcp.version;
    const tools = await engine.mcp.agentTools(cwd);
    // `servers` is the index `tc mcp list` prints (one entry per server, with its tool count).
    const servers = await engine.mcp.agentServers(cwd);
    return Response.json({ version, tools, servers });
  }
  if (pathname === "/api/mcp/call") {
    const name = String(body.name ?? "");
    const args =
      body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
        ? (body.arguments as Record<string, unknown>)
        : {};
    try {
      return Response.json(await engine.mcp.callAgentTool(cwd, name, args));
    } catch (err) {
      return Response.json({
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      });
    }
  }
  return Response.json({ error: `Unknown API route: ${pathname}` }, { status: 404 });
}
