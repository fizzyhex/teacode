import { TIP_LIMITS, type TipInfo } from "@teacode/protocol";
import type { SessionEngine } from "../engine/session-engine.ts";
import { isSafeId, resolveCwd } from "../storage/paths.ts";
import { normalizeTipId, type TipService } from "../tips/tip-service.ts";

/**
 * `tc tip` (agents leave the user a decision; see tips/tip-service.ts):
 *  - /api/tip:        { title, why?, action?, command?, key?, unless? } -> { id, text }
 *  - /api/tip/status: { tipId } -> { status, text }
 *  - /api/tip/remove: { tipId } -> { text }
 * Nothing here reaches the agent's context except what the CLI prints.
 */
export async function handleTipApi(
  tips: TipService,
  engine: SessionEngine,
  pathname: string,
  body: Record<string, unknown>,
  ctx: { sandboxed: boolean } = { sandboxed: false },
): Promise<Response> {
  const sessionId = String(body.sessionId ?? "");
  const meta = isSafeId(sessionId) ? await engine.store.loadMeta(sessionId).catch(() => null) : null;
  if (!meta) return Response.json({ error: `Session ${sessionId} not found` }, { status: 404 });
  // A prose lab run is a rehearsal: nobody would see its tips.
  if (meta.lab) return Response.json({ ok: false, reason: "lab", text: "Not added: tips are off in this session." });
  const subagentId = typeof body.subagentId === "string" && isSafeId(body.subagentId) ? body.subagentId : undefined;

  if (pathname === "/api/tip") {
    const errors: string[] = [];
    const text = (key: string, max: number, required = false): string | undefined => {
      const raw = body[key];
      if (raw === undefined || raw === null || raw === "") {
        if (required) errors.push(`${key}: required`);
        return undefined;
      }
      // One line each: the card has room for a title and a reason, nothing more.
      const value = String(raw).replace(/\s+/g, " ").trim();
      if (!value && required) errors.push(`${key}: required`);
      if (value.length > max) errors.push(`${key}: at most ${max} characters`);
      return value || undefined;
    };
    const title = text("title", TIP_LIMITS.title, true);
    const why = text("why", TIP_LIMITS.why);
    const key = text("key", TIP_LIMITS.key);
    const command = typeof body.command === "string" && body.command.trim() ? body.command : undefined;
    if (command && command.length > TIP_LIMITS.command) errors.push(`command: at most ${TIP_LIMITS.command} characters`);
    const unless = typeof body.unless === "string" && body.unless.trim() ? body.unless : undefined;
    if (unless && unless.length > TIP_LIMITS.command) errors.push(`unless: at most ${TIP_LIMITS.command} characters`);
    let label = text("action", TIP_LIMITS.label);
    if (label && !command) errors.push("--action needs a command after --");
    if (command && !label) label = "Run it";
    if (errors.length > 0) return Response.json({ error: errors.join("\n") }, { status: 400 });
    // A tip's --unless check and its action run as the user, outside any
    // sandbox: a sandboxed session may leave only a note (title and why).
    if (ctx.sandboxed && (command || unless)) {
      return Response.json(
        { error: "A sandboxed session's tips can't carry a command or an --unless check (they would run outside the sandbox). Leave the title and why only." },
        { status: 403 },
      );
    }

    const cwd = meta.cwd ? resolveCwd(meta.cwd) : undefined;
    // Already true: nothing to leave the user.
    if (unless && (await tips.unlessHolds(unless, cwd))) {
      return Response.json({ ok: false, reason: "applies", text: "Not added: its --unless check already passes." });
    }
    const res = tips.addFromAgent({
      sessionId,
      subagentId,
      agent: engine.askingAgentLabel(sessionId, subagentId),
      title: title!,
      why,
      action: command ? { label: label!, command } : undefined,
      key,
      cwd,
      unless,
    });
    if (!res.ok) {
      const why =
        res.reason === "muted"
          ? "The user chose not to see this tip again; don't ask again."
          : res.reason === "snoozed"
            ? `The user put this tip off until ${res.until?.slice(0, 10)}; don't ask again before then.`
            : `This session already has ${TIP_LIMITS.perSession} open tips; wait for the user.`;
      return Response.json({ ok: false, reason: res.reason, text: why });
    }
    const runs = res.tip.action ? " Its command runs only if they accept." : "";
    return Response.json({
      ok: true,
      id: res.tip.id,
      text: `tip-${res.tip.id} is waiting for the user.${runs} You won't be told; check with \`tc tip --status ${res.tip.id}\`.`,
    });
  }

  const tipId = normalizeTipId(String(body.tipId ?? ""));
  if (!/^[a-z0-9]{4,16}$/.test(tipId)) return Response.json({ error: "Invalid tip id." }, { status: 400 });
  if (pathname === "/api/tip/status") {
    const tip = tips.get(tipId);
    if (!tip || tip.sessionId !== sessionId) return Response.json({ error: `No tip-${tipId} in this session.` }, { status: 404 });
    return Response.json({ ok: true, status: tip.state, text: tipStatusText(tip) });
  }
  if (pathname === "/api/tip/remove") {
    const tip = tips.withdraw(sessionId, tipId);
    if (!tip) return Response.json({ error: `No open tip-${tipId} in this session.` }, { status: 404 });
    return Response.json({ ok: true, text: `Removed tip-${tipId}.` });
  }
  return Response.json({ error: `Unknown API route: ${pathname}` }, { status: 404 });
}

/** What `tc tip --status` prints. */
export function tipStatusText(tip: TipInfo): string {
  const id = `tip-${tip.id}`;
  const out = tip.result?.output ? `\n${tip.result.output}` : "";
  switch (tip.state) {
    case "open":
      return `${id} is waiting for the user.`;
    case "running":
      return `${id}: the user accepted; the command is running.`;
    case "done":
      return `${id}: the user accepted; the command succeeded.${out}`;
    case "failed":
      return `${id}: the user accepted; the command failed${tip.result?.exitCode != null ? ` (exit ${tip.result.exitCode})` : ""}.${out}`;
    case "dismissed":
      return tip.muted ? `${id}: the user doesn't want to see it again.` : `${id}: the user said not now.`;
  }
}
