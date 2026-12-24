import type { ModelServerState } from "@teacode/protocol";
import { estimatePromptTokens } from "../context/context-overflow.ts";
import type { StreamChunk, StreamRequest } from "./types.ts";

/**
 * What the model of a session's turn is doing right now, for a client that shows it while no
 * tool runs (Discord's progress line): held up, reading the prompt, reasoning or writing.
 * Kept in memory only, from the chunks of every model call.
 */
export type ModelPhase =
  /** Nothing is being done for this session yet: its server answers another session, runs another model, or is loading. */
  | { state: "hold"; reason: "session" | "model" | "loading" }
  /** Sent, and nothing back so far. `tokens`: about how much it has to read that it hasn't read before. */
  | { state: "reading"; tokens: number; since: number }
  /** `tokens`: about how much of the reply there is so far; `thought`: the end of its reasoning. */
  | { state: "brewing"; tokens: number; since: number; thought: string }
  | { state: "writing"; tokens: number; since: number };

export interface CallTrackerDeps {
  /** Where the provider's server stands when teacode starts it (server-launcher.ts); null: up, or not teacode's. */
  serverState(provider: string): ModelServerState | null;
  /** A `/v1` or Ollama server of the owner's, which may answer one request at a time. */
  ownServer(provider: string): boolean;
  now?(): number;
}

interface Call {
  provider: string;
  /** Set on a call of a session's main turn. */
  sessionId?: string;
  need: number;
  /** Since when it is this call's turn. */
  since: number;
  /** Calls sent to the same server earlier and still running. */
  ahead: Set<Call>;
  kind: "brewing" | "writing" | null;
  startedAt: number;
  chars: number;
  chunks: number;
  thought: string;
}

const CHARS_PER_TOKEN = 3.5;
/** How much of the reasoning's end is kept: a line's worth and some. */
const THOUGHT_CHARS = 600;

export class CallTracker {
  private readonly calls = new Set<Call>();
  private readonly main = new Map<string, Call>();
  /** Sessions whose next call waits for its server to be up, by session. */
  private readonly preparing = new Map<string, string>();
  /** The last prompt sent for a session: the next one is read from where it ended. */
  private readonly sent = new Map<string, { provider: string; estimate: number }>();
  /** Servers seen answering two calls at once: a call there is never behind another. */
  private readonly parallel = new Set<string>();
  private readonly listeners = new Set<(sessionId: string) => void>();

  constructor(private readonly deps: CallTrackerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Told when a session's phase becomes another one (not as its tokens grow). */
  onChange(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(sessionId: string | undefined): void {
    if (sessionId) for (const l of this.listeners) l(sessionId);
  }

  /** A server started, stopped or waits: the sessions that wait for it may say something else. */
  serversChanged(): void {
    for (const s of new Set([...this.preparing.keys(), ...this.main.keys()])) this.changed(s);
  }

  /** Before a call: its server is being brought up, for as long as `ready` takes. */
  async prepare(sessionId: string, provider: string, ready: Promise<void>): Promise<void> {
    this.preparing.set(sessionId, provider);
    try {
      await ready;
    } finally {
      this.preparing.delete(sessionId);
    }
  }

  phase(sessionId: string): ModelPhase | null {
    const call = this.main.get(sessionId);
    const provider = call?.provider ?? this.preparing.get(sessionId);
    if (!provider) return null;
    if (call?.kind) {
      const tokens = Math.max(call.chunks, Math.round(call.chars / CHARS_PER_TOKEN));
      return call.kind === "brewing"
        ? { state: "brewing", tokens, since: call.startedAt, thought: call.thought }
        : { state: "writing", tokens, since: call.startedAt };
    }
    const server = this.deps.serverState(provider);
    if (server === "waiting") return { state: "hold", reason: "model" };
    if (server === "starting") return { state: "hold", reason: "loading" };
    if (!call) return null;
    if (call.ahead.size > 0) return { state: "hold", reason: "session" };
    return { state: "reading", tokens: call.need, since: call.since };
  }

  /** Passes a call's chunks through, noting what they are. */
  async *track(req: StreamRequest, stream: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const provider = req.model.provider;
    const sessionId = req.sessionKey && !req.subagentId ? req.sessionId : undefined;
    const queues = this.deps.ownServer(provider) && !this.parallel.has(provider);
    const now = this.now();
    const call: Call = {
      provider,
      ...(sessionId ? { sessionId } : {}),
      need: sessionId ? this.unread(sessionId, req) : 0,
      since: now,
      ahead: new Set(queues ? [...this.calls].filter((c) => c.provider === provider) : []),
      kind: null,
      startedAt: now,
      chars: 0,
      chunks: 0,
      thought: "",
    };
    this.calls.add(call);
    if (sessionId) this.main.set(sessionId, call);
    this.changed(sessionId);
    try {
      for await (const chunk of stream) {
        this.note(call, chunk);
        yield chunk;
      }
    } finally {
      this.calls.delete(call);
      for (const c of this.calls) {
        if (!c.ahead.delete(call) || c.ahead.size > 0 || c.kind) continue;
        c.since = this.now();
        this.changed(c.sessionId);
      }
      if (sessionId && this.main.get(sessionId) === call) {
        this.main.delete(sessionId);
        this.changed(sessionId);
      }
    }
  }

  /** About how many tokens of this prompt the model hasn't seen: what came since the last one, or all of it. */
  private unread(sessionId: string, req: StreamRequest): number {
    const estimate = estimatePromptTokens({ systemPrompt: req.systemPrompt, messages: req.messages, tools: req.tools ?? [] });
    const last = this.sent.get(sessionId);
    this.sent.set(sessionId, { provider: req.model.provider, estimate });
    const cached = req.model.supportsPromptCache && last?.provider === req.model.provider && last.estimate < estimate;
    return cached ? estimate - last.estimate : estimate;
  }

  private note(call: Call, chunk: StreamChunk): void {
    if (chunk.type === "external_tool_update") {
      // A vendor agent ran a tool of its own: what comes next is a new reply.
      if (call.kind) this.enter(call, null);
      return;
    }
    const kind = chunk.type === "thinking_delta" ? "brewing" : chunk.type === "text_delta" || chunk.type === "tool_call_start" || chunk.type === "tool_call_delta" ? "writing" : null;
    if (!kind) return;
    if (!call.kind) {
      // It has begun beside one that is still being answered: this server takes several at once.
      if ([...call.ahead].some((c) => c.kind)) this.parallel.add(call.provider);
      call.ahead.clear();
      call.startedAt = this.now();
      call.chars = call.chunks = 0;
      call.thought = "";
    }
    const delta = chunk.type === "tool_call_delta" ? chunk.partialArgs : chunk.type === "thinking_delta" || chunk.type === "text_delta" ? chunk.delta : "";
    call.chars += delta.length;
    if (delta) call.chunks++;
    if (chunk.type === "thinking_delta") call.thought = (call.thought + delta).slice(-THOUGHT_CHARS);
    if (call.kind !== kind) this.enter(call, kind);
  }

  private enter(call: Call, kind: Call["kind"]): void {
    call.kind = kind;
    if (!kind) {
      call.since = this.now();
      call.need = 0;
    }
    this.changed(call.sessionId);
  }
}
