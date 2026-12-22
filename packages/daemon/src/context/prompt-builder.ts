import type { AgentRole } from "@teacode/protocol";
import type { SessionLogEntry } from "../storage/session-store.ts";
import type { CanonicalMessage, ToolDefinition, ToolResultMedia } from "../models/types.ts";
import { activeContext, latestBoundaryIndex } from "./active-context.ts";
import { reasoningTokensOf } from "./compaction.ts";
import {
  BASH_TOOL_DESCRIPTION,
  BASH_TOOL_INPUT_SCHEMA,
  shellToolDescription,
  shellToolInputSchema,
} from "../tools/bash-tool-schema.ts";
import { STATIC_SYSTEM_PROMPT, systemPromptFor, type SessionSurface } from "./system-prompt.ts";
import { withMemorySection } from "./model-behavior.ts";

/** The default system prompt with memory on: the static prompt plus the static memory section (both cacheable). */
export const STATIC_SYSTEM_PROMPT_WITH_MEMORY = withMemorySection(STATIC_SYSTEM_PROMPT, true);

/**
 * Read-only tool set for `licensing` agents (pure text + read_file, no shell).
 */
export function buildLicensingToolDefinitions(): ToolDefinition[] {
  return [
    {
      name: "read_file",
      description:
        "Read a local file (e.g. LICENSE, NOTICE, or project brief) to verify licensing context. Read-only.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path to the file to read (absolute or relative to the working directory).",
          },
          offset: {
            type: "number",
            description: "Optional 1-based starting line number.",
          },
          limit: {
            type: "number",
            description: "Optional maximum number of lines to read.",
          },
        },
        required: ["path"],
      },
    },
  ];
}

/**
 * Returns the strictly static minimal tool set (`bash`).
 * Keeping this array invariant guarantees 100% prompt-cache prefix stability.
 */
export function buildToolDefinitions(
  opts: { shellKind?: "bash" | "wsl" | "cmd" | "powershell" } = {},
): ToolDefinition[] {
  const kind = opts.shellKind ?? "bash";
  return [
    {
      name: "bash",
      description: kind === "cmd" ? shellToolDescription(kind) : BASH_TOOL_DESCRIPTION,
      parameters: kind === "cmd" ? shellToolInputSchema(kind) : BASH_TOOL_INPUT_SCHEMA,
    },
  ];
}

/**
 * Reconstructs the canonical LLM message prefix from the append-only session log.
 * Respects the latest `compaction` boundary while preserving 100% prefix stability
 * for all entries after it.
 */
export function buildMessagesFromLog(
  entries: SessionLogEntry[],
  role: AgentRole = "default",
  opts: {
    /** teacode's memory is on for this agent: the static memory section follows the static prompt. */
    memory?: boolean;
    /** Magic images (`![caption](✨words)`) are enabled on this device. */
    magicImages?: boolean;
    /** Whether `tc web_search` has a working backend (false omits it from the prompt). */
    webSearch?: boolean;
    /** Whether `tc browser` can run (desktop UI or agent-browser installed). */
    browser?: boolean;
    /** Resolved shell kind ("cmd" avoids advertising bash). */
    shellKind?: "bash" | "wsl" | "cmd" | "powershell";
    /** The session's surface, for a main chat (see systemPromptFor). */
    surface?: SessionSurface;
    /** The session's own Discord writing guide (the prose lab's), if any. */
    prose?: string;
  } = {},
): {
  systemPrompt: string;
  messages: CanonicalMessage[];
} {
  // The latest compaction's summary, then what it didn't fold in.
  const active = activeContext(entries);
  const compactionSummary = active.summary?.summary ?? null;

  const messages: CanonicalMessage[] = [];
  // Attachments of a message read mid-turn live on its original user entry.
  const attachmentsById = new Map<string, ToolResultMedia[]>();
  for (const e of entries) {
    if (e.type === "user" && e.attachments?.length) {
      attachmentsById.set(
        e.id,
        e.attachments.map((a) => ({ kind: a.kind, path: a.path, mimeType: a.mimeType })),
      );
    }
  }

  if (compactionSummary) {
    messages.push({
      role: "user",
      content: `<session_summary>\n${compactionSummary}\n</session_summary>`,
    });
  }

  // Replies kept verbatim through a compaction were measured before it, at the old size.
  const boundary = latestBoundaryIndex(entries);
  const measuredBefore = new Set(boundary >= 0 ? entries.slice(0, boundary).map((e) => e.id) : []);

  for (const e of active.entries) {
    // A message sent while the agent was busy enters the context where it was
    // read (its `read` entry), not where it was sent; unread ones not at all.
    const userText =
      e.type === "user"
        ? e.delivery === "unread"
          ? null
          : (e.agentText ?? e.text)
        : e.type === "message_state" && e.change === "read"
          ? e.agentText
          : null;
    if (userText !== null) {
      // Merge with any preceding pending <note> user turn to preserve strict alternation
      // and ensure single-turn transports (like ACP) receive both notes and the prompt.
      const text = userText;
      const media = attachmentsById.get(e.type === "user" ? e.id : e.type === "message_state" ? e.messageId : "");
      const native = e.type === "message_state" && e.change === "read" && e.nativeDelivered === true;
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "user") {
        prev.content = `${prev.content}\n\n${text}`;
        if (media) prev.media = [...(prev.media ?? []), ...media];
        if (native) prev.nativeDelivered = [...(prev.nativeDelivered ?? []), text];
      } else {
        messages.push({
          role: "user",
          content: text,
          ...(media ? { media } : {}),
          ...(native ? { nativeDelivered: [text] } : {}),
        });
      }
    } else if (e.type === "note") {
      // Notes are appended as user messages (or merged if immediately following a user message)
      // so earlier turns are never mutated.
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "user") {
        prev.content = `${prev.content}\n\n${e.note}`;
      } else {
        messages.push({ role: "user", content: e.note });
      }
    } else if (e.type === "assistant") {
      const u = e.usage;
      const reasoning = u ? reasoningTokensOf(e) : 0;
      const measured =
        u && !u.wholeTurn && !e.context && !measuredBefore.has(e.id)
          ? {
              model: e.model,
              input: u.inputTokens ?? 0,
              output: u.outputTokens ?? 0,
              cacheRead: u.cacheReadTokens ?? 0,
              cacheWrite: u.cacheWriteTokens ?? 0,
              ...(reasoning > 0 ? { reasoning } : {}),
            }
          : undefined;
      messages.push({
        role: "assistant",
        content: e.text,
        thinking: e.thinking,
        ...(e.thinkingBlocks?.length ? { thinkingBlocks: e.thinkingBlocks } : {}),
        model: e.model,
        toolCalls: e.toolCalls,
        ...(measured && measured.input + measured.cacheRead + measured.cacheWrite > 0 ? { usage: measured } : {}),
      });
    } else if (e.type === "tool_result") {
      messages.push({
        role: "toolResult",
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        content: e.content,
        isError: e.isError,
        media: e.media,
      });
    }
  }

  return {
    systemPrompt: systemPromptFor(role, opts.surface, opts.prose, {
      memory: opts.memory,
      magicImages: opts.magicImages,
      webSearch: opts.webSearch,
      browser: opts.browser,
      shellKind: opts.shellKind,
    }),
    messages,
  };
}
