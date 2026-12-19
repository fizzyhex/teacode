import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeAgentInstructions, stockDrops, vendorInstructions } from "../../context/model-behavior.ts";
import { selfCommand } from "../../runtime.ts";
import { computeCompactDiff } from "../../tools/file-tools.ts";
import type { CanonicalMessage, StreamChunk, StreamRequest } from "../types.ts";
import {
  DISCORD_IDENTITY,
  DISCORD_SURFACE_PROMPT,
  discordSurfacePrompt,
  LICENSING_SYSTEM_PROMPT,
  VOICE_SURFACE_PROMPT,
  VOICE_TEXT_SURFACE_PROMPT,
  type SessionSurface,
} from "../../context/system-prompt.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const MCP_BASH_SERVER_PATH = resolve(__dirname, "../../tools/mcp-bash-server.ts");

/**
 * Standing instructions for vendor agents. They keep their own tools and
 * system prompt; this only tells them what TeaCode adds on top, so it stays
 * short and static (it is part of the cached prefix where the agent allows).
 * Stock mode and prose vary it per model: see vendorInstructions in
 * context/model-behavior.ts, which the adapters use.
 */
export const NATIVE_AGENT_INSTRUCTIONS = nativeAgentInstructions();

/** NATIVE_AGENT_INSTRUCTIONS with the memory line (its own static variant, so each stays cacheable). */
export const NATIVE_AGENT_INSTRUCTIONS_WITH_MEMORY = nativeAgentInstructions(new Set(), { memory: true });

/**
 * A vendor agent's standing instructions for `req`: the licensing prompt, or
 * TeaCode's (vendorInstructions: stock mode, the memory line, the model's
 * optional prose), with how to write for the session's surface (Discord) when
 * the main chat's replies are read there. On Discord the writing guide stands
 * in for the model's optional prose (both shape tone and formatting; the
 * guide is how Discord replies must read), while stock mode and memory still
 * apply. Static per surface and settings, so cacheable.
 */
export function vendorInstructionsFor(req: Pick<StreamRequest, "role" | "surface" | "prose" | "memory" | "magicImages"> & { model?: StreamRequest["model"] }): string {
  if (req.role === "licensing") return LICENSING_SYSTEM_PROMPT;
  const opts = { memory: req.memory, magicImages: req.magicImages };
  if (req.surface !== "discord" && req.surface !== "voice" && req.surface !== "voice-text") {
    return req.model ? vendorInstructions(req.model, req.role, opts) : nativeAgentInstructions(new Set(), opts);
  }
  const teacode = nativeAgentInstructions(req.model ? stockDrops(req.model) : new Set(), opts);
  return `${DISCORD_IDENTITY}\n\n${teacode}\n\n${surfacePromptFor(req)}`;
}

/** The Discord surface prompt for `req`: its own writing guide (the prose lab's), else the embedded one; in a voice call, the call's. */
export function surfacePromptFor(req: Pick<StreamRequest, "prose"> & { surface?: SessionSurface }): string {
  if (req.surface === "voice") return VOICE_SURFACE_PROMPT;
  if (req.surface === "voice-text") return `${DISCORD_SURFACE_PROMPT}\n\n${VOICE_TEXT_SURFACE_PROMPT}`;
  return req.prose === undefined ? DISCORD_SURFACE_PROMPT : discordSurfacePrompt(req.prose);
}

/** A session surface as a vendor binding keeps it: "" for TeaCode alone. */
export function surfaceKey(surface: SessionSurface | undefined): string {
  return surface ?? "";
}

/**
 * For a vendor conversation that carries on (resumed or live) under
 * instructions written for another surface, and can't change them: a note
 * for the next prompt saying how to write now. Null when nothing changed.
 */
export function surfaceChangeNote(req: Pick<StreamRequest, "role" | "surface" | "prose">, instructedFor: string | undefined): string | null {
  if (req.role === "licensing") return null;
  if ((instructedFor ?? "") === surfaceKey(req.surface)) return null;
  const body =
    req.surface === "voice" || req.surface === "voice-text"
      ? `From now on this session is a Discord voice call. ${DISCORD_IDENTITY}\n\n${surfacePromptFor(req)}`
      : req.surface === "discord"
      ? `From now on this session's replies are posted to Discord. ${DISCORD_IDENTITY}\n\n${surfacePromptFor(req)}`
      : "This session's replies are no longer posted to Discord: write for TeaCode, which renders your replies as Markdown, and set the Discord writing guide aside.";
  return `<teacode_context>\n${body}\n</teacode_context>`;
}

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** TeaCode's MCP `bash` server, bound to one TeaCode session. */
export function teacodeMcpServer(
  daemonHttpUrl: string | undefined,
  req: StreamRequest,
  daemonToken?: string,
  /** A sandboxed vendor agent's: the file its token is read from on each call (it changes per turn), instead of `daemonToken`. */
  daemonTokenFile?: string,
): McpServerSpec | null {
  if (!daemonHttpUrl || !req.sessionId) return null;
  const env: Record<string, string> = {
    TEACODE_DAEMON_HTTP: daemonHttpUrl,
    TEACODE_SESSION_ID: req.sessionId,
  };
  if (daemonTokenFile) env.TEACODE_DAEMON_TOKEN_FILE = daemonTokenFile;
  else if (daemonToken) env.TEACODE_DAEMON_TOKEN = daemonToken;
  if (req.subagentId) env.TEACODE_SUBAGENT_ID = req.subagentId;
  if (req.role === "researcher") env.TEACODE_AGENT_ROLE = "researcher";
  return { name: "teacode", ...selfCommand("mcp-bash", MCP_BASH_SERVER_PATH), env };
}

/** True for TeaCode's own MCP bash tool, whose cards ShellManager already emits. */
export function isTeacodeBashTool(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "mcp__teacode__bash" ||
    lower === "teacode__bash" ||
    lower === "teacode/bash" ||
    lower === "teacode:bash" ||
    lower === "mcp_teacode_bash" ||
    (lower.includes("teacode") && lower.endsWith("bash"))
  );
}

export function oneLine(text: string, max = 90): string {
  const first = text.split(/\r?\n/)[0]?.trim() ?? "";
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

export interface DiffSummary {
  diff: string;
  addedLines: number;
  removedLines: number;
}

/** Unified diff in TeaCode's tool-card format. */
export function buildDiff(oldText: string | null | undefined, newText: string): DiffSummary {
  // A final newline would otherwise show up as an extra empty "+" line.
  const lf = (s: string) => s.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const result = computeCompactDiff(lf(oldText ?? ""), lf(newText));
  return { diff: result.diff, addedLines: result.addedLines, removedLines: result.removedLines };
}

/** Counts +/- lines of a unified diff produced by the agent. */
export function countDiffLines(diff: string): { addedLines: number; removedLines: number } {
  let addedLines = 0;
  let removedLines = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) addedLines++;
    else if (line.startsWith("-")) removedLines++;
  }
  return { addedLines, removedLines };
}

/**
 * `messages` without what the vendor agent already has in its own history
 * (`nativeDelivered`, put there between turns), for a session that carries on
 * rather than starting fresh: only the newest user message can hold any.
 */
export function withoutNativeDelivered(messages: CanonicalMessage[]): CanonicalMessage[] {
  const i = messages.findLastIndex((m) => m.role === "user");
  const last = messages[i];
  if (!last || last.role !== "user" || !last.nativeDelivered?.length) return messages;
  let content = last.content;
  for (const part of last.nativeDelivered) {
    const at = content.indexOf(part);
    if (at < 0) continue;
    content = `${content.slice(0, at)}${content.slice(at + part.length)}`;
  }
  content = content.replace(/(\r?\n){3,}/g, "\n\n").trim();
  const { nativeDelivered: _delivered, ...rest } = last;
  return [...messages.slice(0, i), { ...rest, content }, ...messages.slice(i + 1)];
}

/**
 * The text to send when a vendor session starts fresh but the TeaCode
 * conversation already has history (e.g. after a daemon restart without a
 * resumable vendor session, or after switching providers mid-chat).
 */
export function promptForTurn(
  messages: CanonicalMessage[],
  opts: { fresh: boolean; instructions?: string },
): string {
  const last = [...messages].reverse().find((m) => m.role === "user");
  const latest = last && last.role === "user" ? last.content : "";
  const parts: string[] = [];
  if (opts.fresh && opts.instructions) {
    parts.push(`<teacode_context>\n${opts.instructions}\n</teacode_context>`);
  }
  if (opts.fresh && messages.length > 1) {
    const prior = messages
      .slice(0, messages.lastIndexOf(last as CanonicalMessage))
      .map((m) => {
        if (m.role === "user") return `[User]\n${m.content}`;
        if (m.role === "assistant") return `[Assistant]\n${m.content}`;
        return `[Tool:${m.toolName}]\n${m.content.slice(0, 4000)}`;
      })
      .filter((s) => s.trim().length > 0)
      .join("\n\n");
    if (prior) parts.push(`<prior_conversation>\n${prior}\n</prior_conversation>`);
  }
  parts.push(latest);
  return parts.join("\n\n");
}

/**
 * The text a vendor agent puts in a tool's result when the turn is interrupted
 * mid-tool (Claude Code's rejection boilerplate, or TeaCode's own denial of a
 * prompt the interrupt cancelled). Not the tool's output, so cards drop it.
 */
export function isInterruptRejection(text: string | undefined): boolean {
  if (!text) return false;
  return /The user doesn't want to (proceed with|take) this|\[Request interrupted by user|^The user denied this action\.?$/.test(text.trim());
}

/** Whether two working folders are the same (case-insensitive on Windows). */
export function sameCwd(a: string, b: string): boolean {
  const norm = (p: string) => normalize(resolve(p)).replace(/[\\/]+$/, "");
  const na = norm(a);
  const nb = norm(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export interface NativeSessionBinding {
  providerId: string;
  /** The vendor's own session id; empty while a fork (`forkOf`) has not been made yet. */
  vendorSessionId: string;
  cwd?: string;
  updatedAt: string;
  /**
   * A forked teacode session whose vendor copy is made at its first turn: the
   * source's vendor session id. Cleared once the vendor reports the copy's own id.
   */
  forkOf?: string;
  /** Where in `forkOf` the copy ends (Claude Code: the last message's uuid at fork time). */
  forkAt?: string;
  /** When the teacode session was forked (Codex forks through the last turn finished by then). */
  forkedAt?: string;
  /**
   * The session surface the vendor conversation was told to write for (in its
   * instructions, or a note since): "discord", or unset for TeaCode alone. A
   * turn for another surface tells it once (surfaceChangeNote).
   */
  surface?: string;
}

/**
 * Remembers which vendor session (ACP session id, Claude session id, Codex
 * thread id) backs each TeaCode session, so a daemon restart resumes the
 * vendor's own context instead of replaying the transcript.
 */
export class NativeSessionBindings {
  private cache: Record<string, NativeSessionBinding> | null = null;

  constructor(private readonly file: string) {}

  get(key: string, providerId: string): NativeSessionBinding | undefined {
    const entry = this.load()[key];
    return entry && entry.providerId === providerId ? entry : undefined;
  }

  set(key: string, binding: Omit<NativeSessionBinding, "updatedAt">): void {
    const all = this.load();
    all[key] = { ...binding, updatedAt: new Date().toISOString() };
    this.save(all);
  }

  delete(key: string): void {
    const all = this.load();
    if (!(key in all)) return;
    delete all[key];
    this.save(all);
  }

  /**
   * A fork of `srcSessionKey` as `dstSessionKey`: for each of the source's role
   * bindings (not its subagents'), a pending binding on the same role whose
   * vendor copy is made at the fork's first turn. `pin` adds where the copy
   * ends, or returns null when the vendor session can't be forked (no binding:
   * the fork's first turn replays the transcript). Returns how many were written.
   */
  fork(
    srcSessionKey: string,
    dstSessionKey: string,
    pin: (binding: NativeSessionBinding) => Pick<NativeSessionBinding, "forkAt"> | null = () => ({}),
  ): number {
    const all = this.load();
    const forkedAt = new Date().toISOString();
    let n = 0;
    for (const [key, binding] of Object.entries(all)) {
      if (!isSessionKeyOf(key, srcSessionKey)) continue;
      // A source that is itself a fork not made yet forks from the same place.
      const from = binding.forkOf ?? binding.vendorSessionId;
      if (!from) continue;
      const pinned = binding.forkOf ? { forkAt: binding.forkAt } : pin(binding);
      if (!pinned) continue;
      const role = key.slice(srcSessionKey.length + 1);
      all[`${dstSessionKey}:${role}`] = {
        providerId: binding.providerId,
        vendorSessionId: "",
        ...(binding.cwd ? { cwd: binding.cwd } : {}),
        ...(binding.surface ? { surface: binding.surface } : {}),
        forkOf: from,
        ...(pinned.forkAt ? { forkAt: pinned.forkAt } : {}),
        forkedAt: binding.forkOf ? (binding.forkedAt ?? forkedAt) : forkedAt,
        updatedAt: forkedAt,
      };
      n++;
    }
    if (n > 0) this.save(all);
    return n;
  }

  /**
   * Forget forks of `vendorSessionId` not made yet, for vendors that can't fork
   * at a point in the past: once the source runs another turn, a copy made now
   * would carry it. Those forks replay the transcript instead.
   */
  dropPendingForksOf(providerId: string, vendorSessionId: string): void {
    const all = this.load();
    const doomed = Object.keys(all).filter((k) => all[k]!.providerId === providerId && all[k]!.forkOf === vendorSessionId);
    if (doomed.length === 0) return;
    for (const k of doomed) delete all[k];
    this.save(all);
  }

  /** Forget every role's binding for `sessionKey` (`<sessionKey>:<role>`), not its subagents'. */
  deleteSession(sessionKey: string): void {
    const all = this.load();
    const doomed = Object.keys(all).filter((k) => isSessionKeyOf(k, sessionKey));
    if (doomed.length === 0) return;
    for (const k of doomed) delete all[k];
    this.save(all);
  }

  private load(): Record<string, NativeSessionBinding> {
    if (this.cache) return this.cache;
    try {
      this.cache = existsSync(this.file)
        ? (JSON.parse(readFileSync(this.file, "utf8")) as Record<string, NativeSessionBinding>)
        : {};
    } catch {
      this.cache = {};
    }
    return this.cache;
  }

  private save(all: Record<string, NativeSessionBinding>): void {
    this.cache = all;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(all, null, 2), "utf8");
    } catch {
      // Losing a binding only costs a transcript replay on the next turn.
    }
  }
}

/**
 * Whether an adapter's map key (`<sessionKey>:<role>`) belongs to `sessionKey`
 * itself. A subagent's key is `<sessionId>:<subagentId>:<role>`, so the main
 * session's prefix alone would also match its subagents.
 */
export function isSessionKeyOf(key: string, sessionKey: string): boolean {
  const prefix = `${sessionKey}:`;
  return key.startsWith(prefix) && !key.slice(prefix.length).includes(":");
}

export function defaultBindingsFile(): string {
  return join(teacodeHome(), "native-sessions.json");
}

export function teacodeHome(): string {
  const home = process.env.USERPROFILE || process.env.HOME || ".";
  return process.env.TEACODE_HOME ? resolve(process.env.TEACODE_HOME) : join(home, ".teacode");
}

/**
 * Single-consumer async queue that adapters push stream chunks into from
 * callbacks, and `stream()` drains as an async iterable.
 */
export class ChunkQueue {
  private readonly items: StreamChunk[] = [];
  private wake: (() => void) | null = null;
  private done = false;
  private readonly closeHooks: Array<() => void> = [];

  push(chunk: StreamChunk): void {
    if (this.done) return;
    this.items.push(chunk);
    this.flush();
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.flush();
    for (const hook of this.closeHooks.splice(0)) {
      try {
        hook();
      } catch {
        // Cleanup hooks must not break the stream.
      }
    }
  }

  /** Runs `hook` once the queue closes (immediately if it already has). */
  onClose(hook: () => void): void {
    if (this.done) hook();
    else this.closeHooks.push(hook);
  }

  get closed(): boolean {
    return this.done;
  }

  /** The chunks waiting to be drained, taken out (a turn handed to another queue). */
  take(): StreamChunk[] {
    return this.items.splice(0);
  }

  async *drain(): AsyncIterable<StreamChunk> {
    while (true) {
      while (this.items.length > 0) yield this.items.shift()!;
      if (this.done) return;
      await new Promise<void>((r) => {
        this.wake = r;
      });
    }
  }

  private flush(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
}

/** Maps a provider's effort vocabulary onto TeaCode's reasoning levels. */
export function reasoningFromVendor(value: string): "none" | "low" | "medium" | "high" | "xhigh" | null {
  const v = value.toLowerCase().replace(/[\s_-]+/g, "");
  if (v === "none" || v === "off" || v === "minimal" || v === "disabled") return "none";
  if (v === "low") return "low";
  if (v === "medium" || v === "med" || v === "default" || v === "auto") return "medium";
  if (v === "high") return "high";
  if (v === "xhigh" || v === "extrahigh" || v === "max" || v === "maximum" || v === "ultra") return "xhigh";
  return null;
}
