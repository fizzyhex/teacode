import type { SessionLogEntry } from "../storage/session-store.ts";
import type { CanonicalMessage, ToolDefinition } from "../models/types.ts";
import { STATIC_SYSTEM_PROMPT } from "./system-prompt.ts";

export function buildToolDefinitions(opts: {
  delegateUnlocked: boolean;
  allowedDelegateModels?: string[];
}): ToolDefinition[] {
  const tools: ToolDefinition[] = [
    {
      name: "shell",
      description: "chain a bash command.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The bash command (or chained commands) to run.",
          },
          yield: {
            type: "number",
            description: "max time in seconds you'll wait for this to finish - pick 0 to run it in the background.",
          },
          title: {
            type: "string",
            description: "why? 2-12 words.",
          },
        },
        required: ["command", "yield", "title"],
      },
    },
    {
      name: "write",
      description: "responds in markdown to the user.",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "Markdown content to write to the next chat section file.",
          },
        },
        required: ["content"],
      },
    },
  ];

  if (opts.delegateUnlocked) {
    const allowedDesc =
      opts.allowedDelegateModels && opts.allowedDelegateModels.length > 0
        ? `model to use. must be one mentioned by the user: ${opts.allowedDelegateModels.join(", ")}.`
        : "model to use. must be one mentioned by the user.";

    tools.push({
      name: "delegate",
      description: "delegate a task to another agent in a fresh context window.",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "prompt for the agent.",
          },
          model: {
            type: "string",
            description: allowedDesc,
          },
        },
        required: ["prompt", "model"],
      },
    });
  }

  return tools;
}

/**
 * Reconstructs the canonical LLM message prefix from the append-only session log.
 * Respects the latest `compaction` boundary while preserving 100% prefix stability
 * for all entries after it.
 */
export function buildMessagesFromLog(entries: SessionLogEntry[]): {
  systemPrompt: string;
  messages: CanonicalMessage[];
} {
  // Find latest compaction entry
  let startIdx = 0;
  let compactionSummary: string | null = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type === "compaction") {
      compactionSummary = e.summary;
      startIdx = i + 1;
      break;
    }
  }

  const messages: CanonicalMessage[] = [];

  if (compactionSummary) {
    messages.push({
      role: "user",
      content: `<session_summary>\n${compactionSummary}\n</session_summary>`,
    });
  }

  for (let i = startIdx; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.type === "user") {
      messages.push({ role: "user", content: e.text });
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
      messages.push({
        role: "assistant",
        content: e.text,
        thinking: e.thinking,
        toolCalls: e.toolCalls,
      });
    } else if (e.type === "tool_result") {
      messages.push({
        role: "toolResult",
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        content: e.content,
        isError: e.isError,
      });
    }
  }

  return {
    systemPrompt: STATIC_SYSTEM_PROMPT,
    messages,
  };
}
