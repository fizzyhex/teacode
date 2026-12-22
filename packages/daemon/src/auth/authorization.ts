import type { AccessLevel, Principal, RpcMethodName } from "@teacode/protocol";

/**
 * Where a method names its session, so guest calls can be scoped to the one
 * session they were invited to.
 *  - "sessionId" / "id": that param must equal the guest's session.
 *  - "optional": `sessionId` may be omitted; if given it must match.
 *  - "none": the method has no session param (results are filtered instead).
 *  - "permission": `requestId` must name an approval prompt in the guest's session.
 */
export type SessionParam = "sessionId" | "id" | "optional" | "none" | "permission";

/**
 * The listener a connection came in on: "main" (the daemon itself), "serve"
 * (the tailnet, through `tailscale serve`) or "share" (the internet, through Funnel).
 */
export type GatewayKind = "main" | "serve" | "share";

export type MethodRule =
  /**
   * Accepted before auth.hello; never after. `gateways` limits which listeners
   * accept it (default: all); anywhere else it is refused and the connection closed.
   */
  | { kind: "preauth"; gateways?: readonly GatewayKind[] }
  /** Owner only. Guests are always refused. */
  | { kind: "owner" }
  /** Owner, and guests at `min` or above, within their session. */
  | { kind: "guest"; min: AccessLevel; session: SessionParam; ownItems?: true };

const view = (session: SessionParam): MethodRule => ({ kind: "guest", min: "view", session });
const chat = (session: SessionParam): MethodRule => ({ kind: "guest", min: "chat", session });
const drive = (session: SessionParam): MethodRule => ({ kind: "guest", min: "drive", session });
const owner: MethodRule = { kind: "owner" };
/** Pairing never happens over a public shared link. */
const preauthNotShared: MethodRule = { kind: "preauth", gateways: ["main", "serve"] };

/**
 * Deny by default: every RPC method has exactly one rule here. The type makes
 * a missing method a compile error, and a test checks it at runtime too.
 */
export const METHOD_RULES = {
  "auth.hello": { kind: "preauth" },
  "auth.pair": preauthNotShared,
  "auth.handoff.create": owner,
  // Owner only, and only from a paired device (the server checks): it signs a browser in as that device.
  "auth.handoff.browser": owner,
  "auth.handoff.redeem": preauthNotShared,
  // Daemon-to-daemon link handshake: only from the tailnet, through `tailscale serve`
  // (which sets the Tailscale-User-Login header the server checks).
  "auth.peerLink": { kind: "preauth", gateways: ["serve"] },
  "pair.begin": owner,
  "pair.cancel": owner,
  "devices.list": owner,
  "devices.rename": owner,
  "devices.revoke": owner,
  "invite.create": owner,
  "invite.list": owner,
  "invite.update": owner,
  "invite.revoke": owner,

  // Messages and schedules: chat guests touch only what they wrote (checked
  // against the message or item by the server).
  "message.sendNow": { kind: "guest", min: "chat", session: "sessionId", ownItems: true },
  "message.edit": { kind: "guest", min: "chat", session: "sessionId", ownItems: true },
  "message.retract": { kind: "guest", min: "chat", session: "sessionId", ownItems: true },
  "schedule.update": { kind: "guest", min: "chat", session: "sessionId", ownItems: true },
  "schedule.remove": { kind: "guest", min: "chat", session: "sessionId", ownItems: true },
  "schedule.move": { kind: "guest", min: "chat", session: "sessionId", ownItems: true },
  "schedule.sendNow": { kind: "guest", min: "chat", session: "sessionId", ownItems: true },
  "schedule.resume": drive("sessionId"),

  "remote.status": owner,
  "remote.serve.start": owner,
  "remote.serve.stop": owner,
  "remote.share.start": owner,
  "remote.share.stop": owner,

  // Subscriptions belong to the caller's device or invite.
  "push.key": view("none"),
  "push.subscribe": view("none"),
  "push.unsubscribe": view("none"),
  // A guest's report only counts for its own session (checked by the server).
  "client.presence": view("none"),
  // Linked devices ask before notifying about a session that runs here.
  "presence.get": owner,

  "session.create": owner,
  "session.fork": owner,
  "session.list": view("none"),
  "session.get": view("id"),
  "session.delete": owner,
  "session.resume": owner,
  "session.subscribe": view("id"),
  "session.unsubscribe": view("id"),
  "session.setCwd": owner,
  "session.setAdapters": owner,
  "session.rename": owner,

  "chat.send": chat("sessionId"),
  "chat.stop": drive("sessionId"),
  "subagent.close": drive("sessionId"),
  "tool.stop": drive("sessionId"),
  "tool.background": drive("sessionId"),
  "tool.command": view("sessionId"),
  "section.pin": drive("sessionId"),
  "section.unpin": drive("sessionId"),
  "section.toggleCheckbox": drive("sessionId"),

  "action.runScript": owner,
  "action.recordScriptNote": owner,
  "terminal.open": owner,
  "terminal.input": owner,
  "terminal.resize": owner,
  "terminal.close": owner,
  "terminal.run": owner,
  "terminal.stop": owner,

  "models.list": view("none"),
  "models.setNickname": owner,
  "models.setBehavior": owner,
  "models.setDefault": owner,
  // Command names and descriptions, as `/` offers them in a vendor agent's sessions.
  "agentCommands.list": view("none"),
  "promptSuggestions.watch": chat("sessionId"),
  "providers.list": owner,
  "providers.refresh": owner,
  "providers.install": owner,
  "providers.cancelInstall": owner,
  "providers.authenticate": owner,
  "usage.list": owner,
  "usage.consumeReset": owner,
  "reflection.timeline": owner,
  "reflection.pictures": owner,
  "permission.respond": drive("permission"),
  // Agents' questions: anyone who may chat in the session may answer them.
  "ask.answer": chat("sessionId"),
  "ask.dismiss": chat("sessionId"),
  "ask.list": view("sessionId"),
  "macros.list": view("optional"),
  "files.search": chat("sessionId"),
  // Path chips: whether linked files exist (and where). Owner devices only;
  // guests keep to /files, which applies their stricter rules per file.
  "files.stat": owner,
  "approvals.set": owner,
  "approvals.get": owner,
  "approvals.configure": owner,
  // "Allow once" on a reviewer's denial is answering an approval, like permission.respond.
  "approvals.allowDenied": drive("sessionId"),
  "licensing.set": owner,
  "skills.setEnabled": owner,

  "git.status": owner,
  "git.switch": owner,
  "git.createBranch": owner,
  "git.createWorktree": owner,
  "git.removeWorktree": owner,

  "compaction.run": drive("sessionId"),
  "context.usage": view("sessionId"),
  // `/clear` and its undo: as `/compact`, whoever may drive the session.
  "context.clear": drive("sessionId"),
  "context.restore": drive("sessionId"),

  "browser.opened": owner,
  "browser.stateChanged": owner,
  "browser.closed": owner,
  "browser.commandResult": owner,
  "tab.commandResult": owner,

  "settings.get": owner,
  "settings.set": owner,
  "memory.undo": owner,

  // The bot acts on this machine for whoever Discord lets talk to it: the owner's alone.
  "discord.configure": owner,
  "discord.status": owner,
  "discord.disable": owner,
  "discord.enable": owner,
  "discord.forget": owner,
  // Automations run scripts on this machine: the owner's (in Discord, creators manage their own).
  "discord.automations.list": owner,
  "discord.automations.pause": owner,
  "discord.automations.resume": owner,
  "discord.automations.remove": owner,
  "discord.automations.setEnabled": owner,
  "discord.guestModels.set": owner,
  // Network grants let sandboxed code reach hosts: the owner's alone.
  "sandbox.grants.list": owner,
  "sandbox.grants.revoke": owner,
  // The prose lab runs agents with tools on, and writes a source file: the owner's alone.
  "proseLab.get": owner,
  "proseLab.save": owner,
  "proseLab.run": owner,
  "proseLab.preview": owner,
  "proseLab.discard": owner,
  // Fine Tune's pairs quote sessions' whole prompts: the owner's alone.
  "finetune.list": owner,
  "finetune.review": owner,
  "finetune.export": owner,

  // Tips run commands on this machine when accepted: the owner's alone.
  "tips.list": owner,
  "tip.accept": owner,
  "tip.dismiss": owner,

  // teacode Mesh. Linked daemons sign in as owner devices (ClientKind "daemon").
  "peers.list": owner,
  "peers.discover": owner,
  "peer.link": owner,
  "peer.unlink": owner,
  // Another device's settings, through the link: the owner's alone (secrets never travel; see RemoteSettingsPatchSchema).
  "peer.settings.get": owner,
  "peer.settings.set": owner,
  "peer.dependencies.status": owner,
  "peer.dependencies.install": owner,
  "peer.install": owner,
  "model.stream": owner,
  "model.stream.cancel": owner,

  "mcp.list": owner,
  "mcp.setEnabled": owner,
  "mcp.add": owner,
  "mcp.remove": owner,
  "mcp.restart": owner,
  "mcp.call": owner,
  "web.search": owner,
  "magicImages.register": owner,
  "dependencies.status": owner,
  "dependencies.install": owner,
} as const satisfies Record<RpcMethodName, MethodRule>;

const LEVEL_RANK: Record<AccessLevel, number> = { view: 0, chat: 1, drive: 2 };

export function levelAtLeast(level: AccessLevel, min: AccessLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[min];
}

export function ruleFor(method: string): MethodRule | undefined {
  return (METHOD_RULES as Record<string, MethodRule>)[method];
}

/** Whether `method` may be called before auth.hello on a connection from `gateway`. */
export function preauthAllowed(method: string, gateway: GatewayKind): boolean {
  const rule = ruleFor(method);
  if (rule?.kind !== "preauth") return false;
  return !rule.gateways || rule.gateways.includes(gateway);
}

export type AuthzDecision =
  | { ok: true; ownItemsOnly: boolean }
  | { ok: false; reason: "unauthenticated" | "forbidden"; message: string };

const FORBIDDEN_METHOD = "You don't have access to do that in this session. Ask the session owner for more access.";
const FORBIDDEN_SESSION = "You only have access to the session you were invited to.";

/**
 * Decide whether `principal` may call `method` with `params`. `permissionSession`
 * resolves an approval prompt id to its session (for permission.respond).
 */
export function authorize(
  principal: Principal | null,
  method: string,
  params: Record<string, unknown>,
  permissionSession: (requestId: string) => string | undefined,
): AuthzDecision {
  const rule = ruleFor(method);
  if (!principal) {
    if (rule?.kind === "preauth") return { ok: true, ownItemsOnly: false };
    return {
      ok: false,
      reason: "unauthenticated",
      message: "Sign in first: the connection must start with auth.hello.",
    };
  }
  if (!rule || rule.kind === "preauth") {
    return { ok: false, reason: "forbidden", message: "This connection is already signed in." };
  }
  if (principal.kind === "owner") return { ok: true, ownItemsOnly: false };
  if (rule.kind === "owner" || !principal.level || !principal.sessionId) {
    return { ok: false, reason: "forbidden", message: FORBIDDEN_METHOD };
  }
  if (!levelAtLeast(principal.level, rule.min)) {
    return { ok: false, reason: "forbidden", message: FORBIDDEN_METHOD };
  }
  const own = principal.sessionId;
  switch (rule.session) {
    case "sessionId":
      if (params.sessionId !== own) return { ok: false, reason: "forbidden", message: FORBIDDEN_SESSION };
      break;
    case "id":
      if (params.id !== own) return { ok: false, reason: "forbidden", message: FORBIDDEN_SESSION };
      break;
    case "optional":
      if (params.sessionId !== undefined && params.sessionId !== own) {
        return { ok: false, reason: "forbidden", message: FORBIDDEN_SESSION };
      }
      break;
    case "permission": {
      const sessionId = permissionSession(String(params.requestId ?? ""));
      if (sessionId !== own) return { ok: false, reason: "forbidden", message: FORBIDDEN_SESSION };
      break;
    }
    case "none":
      break;
  }
  const ownItemsOnly = "ownItems" in rule && rule.ownItems === true && principal.level !== "drive";
  return { ok: true, ownItemsOnly };
}
