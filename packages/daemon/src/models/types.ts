import type { SessionSurface } from "../context/system-prompt.ts";
import type {
  AdapterScales,
  AgentRole,
  CacheStats,
  MediaKind,
  ModelInfo,
  ReasoningLevel,
  ServerTimings,
  ToolReview,
  SignedThinking,
  UsageLimit,
  WireStreamChunk,
} from "@teacode/protocol";

export type { SignedThinking };

/**
 * Which earlier thinking a request carries back to the model: all of it,
 * none, or only blocks with a provider signature ("signed": Anthropic and
 * Claude on Bedrock, which verify signatures; unsigned thinking is dropped).
 */
export type ThinkingReplay = boolean | "signed";

export interface ToolResultMedia {
  kind: MediaKind;
  path: string;
  mimeType: string;
}

export type ResearchBackendKind =
  | "agy-native"
  | "pi-native-anthropic"
  | "pi-native-openai"
  | "donsetch";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

/** Token counts a provider reported for one call (see CanonicalMessage assistant `usage`). */
export interface MeasuredUsage {
  /** `provider/id` of the model that was called. */
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Of `output`, the reasoning tokens: left out of the prompt by transports that don't resend thinking. */
  reasoning?: number;
}

export type CanonicalMessage =
  | {
      role: "user";
      content: string;
      /** Files the user attached (already listed in `content`); transports that accept images inline send them natively. */
      media?: ToolResultMedia[];
      /**
       * Parts of `content` the vendor agent already has in its own history
       * (put there between turns by `inject`), so its next prompt leaves them out.
       */
      nativeDelivered?: string[];
    }
  | {
      role: "assistant";
      content: string;
      thinking?: string;
      /** `thinking` as signed blocks, when the provider signed it (see `SignedThinking`). */
      thinkingBlocks?: SignedThinking[];
      /** The model that wrote this reply (`provider/id`): signed thinking goes back only to its provider. */
      model?: string;
      toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      /**
       * What the provider reported for the call that produced this reply (its
       * prompt plus the reply), and which model (`provider/id`) measured it.
       * Only on replies after the latest compaction: the prompt-size estimate
       * starts from the last one instead of counting characters and images.
       */
      usage?: MeasuredUsage;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
      media?: ToolResultMedia[];
    };

export type StreamChunk =
  | { type: "thinking_delta"; delta: string }
  /** At the end of a reply: its thinking blocks with their signatures (Anthropic, Claude on Bedrock). */
  | { type: "thinking_blocks"; blocks: SignedThinking[] }
  | { type: "text_delta"; delta: string }
  /**
   * The agent's text so far ends here: what follows is a new message
   * (a vendor agent's next API round trip, or its next text item), so it
   * lands as a reply of its own, in order with the tools between them.
   */
  | { type: "text_break" }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; name: string; partialArgs: string }
  | { type: "tool_call_done"; id: string; name: string; arguments: Record<string, unknown> }
  | {
      type: "external_tool_update";
      id: string;
      name: string;
      title: string;
      /** "interrupted": the turn was stopped or interrupted while the tool ran (no exit code). */
      status: "running" | "completed" | "failed" | "interrupted";
      command?: string;
      imagePath?: string;
      imageData?: { base64: string; mimeType: string };
      output?: string;
      exitCode?: number | null;
      /** File the tool touched (edits, reads). */
      path?: string;
      /** Unified diff for file edits. */
      diff?: string;
      addedLines?: number;
      removedLines?: number;
      /** Short status text shown on the card, e.g. a line range. */
      detail?: string;
      /** How the agent's own reviewer judged it (Codex auto-review). */
      review?: ToolReview;
      /** Moved to the background: it keeps running after its turn ends (a vendor agent's background command). */
      backgrounded?: boolean;
      /** While it runs, the user can move it to the background (ModelProviderAdapter.backgroundTask). */
      canBackground?: boolean;
    }
  | {
      type: "usage";
      cacheStats: CacheStats;
      usageLimits?: UsageLimit[];
      /** Tokens in the model's context after its last call (when the transport knows). */
      contextTokens?: number;
      /** The context window the provider reported for the call. */
      contextWindow?: number;
      /** The call's price in US dollars, for models with a price list. */
      costUsd?: number;
      /** What a local server reported about the call's speed. */
      timings?: ServerTimings;
    }
  /** A vendor agent compacted its own context. */
  | { type: "compaction"; trigger: "manual" | "auto"; preTokens?: number; postTokens?: number; summary?: string }
  | { type: "done"; stopReason?: string }
  | { type: "error"; message: string };

/**
 * `model.stream` sends StreamChunks between daemons as WireStreamChunk
 * (protocol). These fail to compile if the two ever drift apart.
 */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _streamChunkMatchesWire: Same<StreamChunk, WireStreamChunk> = true;
void _streamChunkMatchesWire;

export interface StreamRequest {
  sessionKey?: string;
  sessionId?: string;
  subagentId?: string;
  role?: AgentRole;
  researchBackend?: ResearchBackendKind;
  model: ModelInfo;
  systemPrompt: string;
  messages: CanonicalMessage[];
  tools: ToolDefinition[];
  reasoning: ReasoningLevel;
  /** The strength of the model's adapters (`ModelInfo.adapters`), by name; left out or 0 is off. */
  adapters?: AdapterScales;
  /**
   * Start the model's server when it is down (server-launcher.ts). Default: only for a session's
   * own turn. A linked device's call is "remote".
   */
  wake?: boolean | "remote";
  cwd?: string;
  /**
   * The session's surface, for a main chat's default agent only (see
   * systemPromptFor): vendor agents add the matching instructions to theirs.
   */
  surface?: SessionSurface;
  /**
   * With `surface` "discord": the session's own writing guide (the prose
   * lab's), in place of the embedded one. Fixed for a session's lifetime.
   */
  prose?: string;
  signal?: AbortSignal;
  /** teacode's memory is on for this agent (see memory/memory-prompt.ts): vendor agents get its line in their instructions. */
  memory?: boolean;
  /** Magic images (`![caption](✨words)`) are enabled on this device. */
  magicImages?: boolean;
  /**
   * Show the turn the agent started by itself (Claude Code after a background
   * task finished; see VendorEvent "self_turn"): nothing is sent to it, the
   * stream is that turn's output from its start.
   */
  attach?: boolean;
}

export type ExternalToolChunk = Extract<StreamChunk, { type: "external_tool_update" }>;

/**
 * What a vendor agent does outside the stream of a teacode turn: a turn it
 * starts by itself, its background work finishing, and its own subagents.
 * `sessionId`/`subagentId` name the teacode agent whose process it is;
 * subagent events are keyed by the vendor's id for that subagent (Claude
 * Code: the Agent tool call's id).
 */
export type VendorEvent =
  /** The agent started a turn by itself; a turn streamed with `attach` shows it. */
  | { type: "self_turn"; sessionId: string; subagentId?: string; model: ModelInfo }
  /** A turn it started by itself went into a teacode turn after all (a message sent meanwhile took it). */
  | { type: "self_turn_taken"; sessionId: string; subagentId?: string }
  /** A tool card of an earlier turn changed (background work ended). */
  | { type: "tool"; sessionId: string; subagentId?: string; chunk: ExternalToolChunk }
  | {
      type: "agent_started";
      sessionId: string;
      subagentId?: string;
      /** The engine's turn key it runs under (sessionId, or sessionId:subagentId). */
      sessionKey: string;
      /** The model of the agent that started it (its own may differ: agent_output says). */
      model: ModelInfo;
      agentId: string;
      taskId: string;
      /** The vendor id of the subagent that started this one, if one did. */
      parentTaskId?: string;
      title: string;
      agentType?: string;
      prompt: string;
      background: boolean;
    }
  /** A subagent's text (`text_delta`, `text_break`) or tool card; `model`: the model it runs on. */
  | { type: "agent_output"; sessionId: string; subagentId?: string; agentId: string; chunk: StreamChunk; model?: string }
  | {
      type: "agent_finished";
      sessionId: string;
      subagentId?: string;
      agentId: string;
      status: "completed" | "failed" | "stopped";
      error?: string;
    };

/** A user message to deliver into a turn that is already running. */
export interface SteerRequest {
  sessionKey: string;
  role?: AgentRole;
  text: string;
}

/**
 * What became of a steer: false, not delivered (the caller keeps it); true,
 * in the agent's context now; `taken`, queued for the agent's next step (Claude
 * Code holds it until then): resolves true once the agent takes it in (or is
 * as good as certain to), false when it never will (cancelled by a stop, the
 * process ended).
 */
export type SteerResult = boolean | { taken: Promise<boolean> };

export interface ModelProviderAdapter {
  stream(req: StreamRequest): AsyncIterable<StreamChunk>;
  /**
   * One-shot, tool-less, history-free side call (e.g. `/btw`): sees `req.messages`
   * read-only, runs no tools, touches no native session binding, and does not
   * wait for or interrupt a running turn.
   */
  sideCall?(req: StreamRequest): AsyncIterable<StreamChunk>;
  /**
   * Deliver `text` into the running turn for `sessionKey`, if the transport
   * supports mid-turn input. Resolves false when it can't (the caller queues it).
   */
  steer?(req: SteerRequest): Promise<SteerResult>;
  /**
   * Add `text` to the agent's own history for `sessionKey` between turns,
   * without running a turn (Codex `thread/inject_items`). Resolves false when
   * it can't (the caller keeps it for the next turn).
   */
  inject?(req: SteerRequest): Promise<boolean>;
  /**
   * Run the agent's own compaction on the conversation for `req.sessionKey`
   * (Claude Code `/compact`, Codex `thread/compact/start`). Streams like a
   * turn; a `compaction` chunk says it happened. `instructions` are passed on
   * when the agent accepts them.
   */
  compact?(req: StreamRequest, instructions?: string): AsyncIterable<StreamChunk>;
  /**
   * Drop the agent's own conversation for `sessionKey` (every role): after a
   * `/clear`, the next turn starts a fresh native session instead of resuming.
   */
  forget?(sessionKey: string): void;
  /**
   * A teacode session was forked: `dstSessionKey` carries on from the agent's
   * own conversation for `srcSessionKey` as it is now, if the agent can copy it.
   * Without this the fork's first turn replays the transcript.
   */
  fork?(srcSessionKey: string, dstSessionKey: string): void;
  /** What the agent does outside teacode's turns (see VendorEvent). */
  onVendorEvent?(listener: (event: VendorEvent) => void): () => void;
  /**
   * Pass `text` to the agent's running subagent `agentId` (see VendorEvent).
   * Null: sent; a string: why it can't be; undefined: not this adapter's.
   */
  messageAgent?(sessionKey: string, agentId: string, text: string): Promise<string | null | undefined>;
  /**
   * Stop background work of `sessionKey`'s agent: the task behind a tool call
   * or subagent (`toolUseId`), else every one still running. True if anything was asked to stop.
   */
  stopTasks?(sessionKey: string, toolUseId?: string): Promise<boolean>;
  /**
   * Move the foreground tool call `toolUseId` of `sessionKey`'s running turn to
   * the background (the user asked, from its card): the agent's call returns at
   * once and the work runs on, ending as the agent's own background work does.
   * True once it was moved.
   */
  backgroundTask?(sessionKey: string, toolUseId: string): Promise<boolean>;
}
