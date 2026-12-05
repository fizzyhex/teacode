import { describe, expect, test } from "bun:test";
import { buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";
import { planCompaction } from "../context/compaction.ts";
import { STATIC_SYSTEM_PROMPT, sectionPinnedNote } from "../context/system-prompt.ts";
import type { NewSessionLogEntry, SessionLogEntry } from "../storage/session-store.ts";

function makeEntry(partial: NewSessionLogEntry, idx: number): SessionLogEntry {
  return {
    ...partial,
    id: `e-${idx}`,
    parentId: idx > 0 ? `e-${idx - 1}` : null,
    timestamp: new Date().toISOString(),
  } as SessionLogEntry;
}

describe("Prompt Cache & Compaction", () => {
  test("system prompt stays strictly static across dynamic notes", () => {
    const log1: SessionLogEntry[] = [
      makeEntry({ type: "user", text: "Hello", mentions: [] }, 0),
    ];
    const log2: SessionLogEntry[] = [
      ...log1,
      makeEntry({ type: "assistant", agent: "Claude", model: "anthropic/claude", text: "Hi" }, 1),
      makeEntry({ type: "note", note: sectionPinnedNote("~/.chat/abc/response-00001.md") }, 2),
    ];

    const built1 = buildMessagesFromLog(log1);
    const built2 = buildMessagesFromLog(log2);

    expect(built1.systemPrompt).toBe(STATIC_SYSTEM_PROMPT);
    expect(built2.systemPrompt).toBe(STATIC_SYSTEM_PROMPT);
    // Earlier prefix messages remain untouched
    expect(built2.messages[0]).toEqual(built1.messages[0]);
    expect(built2.messages[2]?.role).toBe("user");
  });

  test("tool definitions stay strictly static (shell and write)", () => {
    const tools = buildToolDefinitions();
    expect(tools.map((t) => t.name)).toEqual(["shell", "write"]);
  });

  test("merges pending notes with the following user turn for strict alternation", () => {
    const log: SessionLogEntry[] = [
      makeEntry({ type: "user", text: "Write a todo list", mentions: [] }, 0),
      makeEntry({ type: "assistant", agent: "Gemini", model: "agy/gemini", text: "- [ ] Task 1" }, 1),
      makeEntry({ type: "note", note: "<note>\n the user checked \"Task 1\"\n</note>" }, 2),
      makeEntry({ type: "user", text: "What did I check?", mentions: [] }, 3),
    ];

    const built = buildMessagesFromLog(log);
    expect(built.messages).toHaveLength(3);
    expect(built.messages[2]?.role).toBe("user");
    expect(built.messages[2]?.role === "user" ? built.messages[2].content : "").toContain("the user checked");
    expect(built.messages[2]?.role === "user" ? built.messages[2].content : "").toContain("What did I check?");
  });

  test("pi-core compaction never splits assistant tool calls from tool results", () => {
    const entries: SessionLogEntry[] = [];
    const big = "x".repeat(4000);
    for (let i = 0; i < 6; i++) {
      entries.push(makeEntry({ type: "user", text: `Turn ${i} ${big}`, mentions: [] }, entries.length));
      entries.push(
        makeEntry(
          {
            type: "assistant",
            agent: "Claude",
            model: "anthropic/claude",
            text: "",
            toolCalls: [{ id: `tc-${i}`, name: "shell", arguments: { command: "echo hi", yield: 5, title: "echo" } }],
          },
          entries.length,
        ),
      );
      entries.push(
        makeEntry(
          {
            type: "tool_result",
            toolCallId: `tc-${i}`,
            toolName: "shell",
            content: `out ${big}`,
          },
          entries.length,
        ),
      );
    }

    const plan = planCompaction(entries, 12_000, { reserveTokens: 2_000, keepRecentTokens: 3_000 });
    expect(plan.shouldCompact).toBe(true);
    expect(plan.entriesToKeep[0]?.type).not.toBe("tool_result");
  });
});
