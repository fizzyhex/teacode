import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { ModelRegistry } from "../models/registry.ts";
import {
  executeEditFile,
  executeReadFile,
  executeWriteFile,
  parseEditBlocks,
} from "../tools/file-tools.ts";

describe("teacode file tools (read/edit/write)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-file-tools-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("write creates parent directories and read supports offset/limit + truncation hints", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const w = await executeWriteFile({ path: "nested/dir/sample.txt", content: lines, cwd: root });
    expect(w.lines).toBe(10);

    const r1 = await executeReadFile({ path: "nested/dir/sample.txt", cwd: root, offset: 3, limit: 4 });
    expect(r1.outputText).toContain("line 3\nline 4\nline 5\nline 6");
    expect(r1.outputText).toContain("Use -o 7 to continue");
    expect(r1.lineRange).toBe("3-6 / 10");
  });

  test("edit batches disjoint replacements, preserves CRLF, and produces compact diff", async () => {
    const target = join(root, "crlf.ts");
    await writeFile(target, "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n", "utf8");

    const edits = parseEditBlocks(`<<<OLD
const a = 1;
===
const a = 10;
>>>NEW
<<<OLD
const c = 3;
===
const c = 30;
>>>NEW`);

    const res = await executeEditFile({ path: "crlf.ts", edits, cwd: root });
    expect(res.editCount).toBe(2);
    expect(res.addedLines).toBe(2);
    expect(res.removedLines).toBe(2);
    expect(res.diff).toContain("-const a = 1;");
    expect(res.diff).toContain("+const a = 10;");

    const finalRaw = await readFile(target, "utf8");
    expect(finalRaw).toBe("const a = 10;\r\nconst b = 2;\r\nconst c = 30;\r\n");
  });

  test("edit supports fuzzy trailing-whitespace/smart-quote matching and rejects ambiguous matches", async () => {
    const target = join(root, "fuzzy.ts");
    await writeFile(target, "const msg = \u201chello\u201d;   \nconst dup = 1;\nconst dup = 1;\n", "utf8");

    const res = await executeEditFile({
      path: "fuzzy.ts",
      edits: [{ oldText: 'const msg = "hello";', newText: 'const msg = "world";' }],
      cwd: root,
    });
    expect(res.addedLines).toBe(1);
    expect(res.removedLines).toBe(1);

    await expect(
      executeEditFile({
        path: "fuzzy.ts",
        edits: [{ oldText: "const dup = 1;", newText: "const dup = 2;" }],
        cwd: root,
      }),
    ).rejects.toThrow("Found 2 occurrences");
  });
});

describe("teacode / tc CLI inside bash + daemon HTTP bridge", () => {
  let root: string;
  let server: DaemonRpcServer;
  let engine: SessionEngine;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-cli-bridge-"));
    const store = new SessionStore({
      chatRoot: join(root, "chat"),
      tmpRoot: join(root, "tmp"),
    });
    const registry = new ModelRegistry({ enableAgyProbe: false });
    engine = new SessionEngine({ store, registry });
    server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0 });
    server.start();
  });

  afterEach(async () => {
    await server.stop();
    await engine.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  test("teacode --help, tc write/read/edit/user_send/notify work inside bash and report first-class events", async () => {
    const session = await engine.createSession({ cwd: root });
    const events: DaemonEvent[] = [];
    engine.onEvent((ev) => events.push(ev));

    // 1. Help
    const helpRes = await engine.shells.runShell({
      sessionId: session.id,
      command: "teacode --help",
      yieldSeconds: 10,
      title: "Show teacode help",
      cwd: root,
    });
    expect(helpRes.tool.tool).toBe("bash");
    expect(helpRes.tool.status).toBe("completed");
    expect(helpRes.outputForAgent).toContain("read");
    expect(helpRes.outputForAgent).toContain("edit");
    expect(helpRes.outputForAgent).toContain("write");
    expect(helpRes.outputForAgent).toContain("user_send");
    expect(helpRes.outputForAgent).toContain("notify");

    // 2. Chained tc write + tc edit + tc read + tc user_send
    const chainRes = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc write demo.txt <<'EOF'
alpha
beta
gamma
EOF
tc edit demo.txt <<'EOF'
<<<OLD
beta
===
BETA_EDITED
>>>NEW
EOF
tc read demo.txt
tc user_send "Updated **demo.txt** successfully."`,
      yieldSeconds: 15,
      title: "Write, edit, read, and send update",
      cwd: root,
    });
    expect(chainRes.tool.status).toBe("completed");
    expect(chainRes.outputForAgent).toContain("BETA_EDITED");
    expect(chainRes.outputForAgent).toContain("Edited demo.txt (+1 -1)");

    const detail = await engine.getSession(session.id);
    expect(detail?.sections.some((s) => s.content.includes("Updated **demo.txt**"))).toBe(true);

    const cliTools = (detail?.tools ?? []).filter((t) => t.parentToolId === chainRes.tool.id);
    expect(cliTools.map((t) => t.tool)).toEqual(["write", "edit", "read", "user_send"]);
    const editTool = cliTools.find((t) => t.tool === "edit")!;
    expect(editTool.addedLines).toBe(1);
    expect(editTool.removedLines).toBe(1);
    expect(editTool.diff).toContain("+BETA_EDITED");
    // Editing a non-response file and creating a new response via user_send must not emit the response edit tip
    expect(chainRes.outputForAgent).not.toContain("the user can see your edits reflected immediately");
    // First response written via user_send must include the first-write note
    expect(chainRes.outputForAgent).toContain(
      "<note>\n You can edit the response file later - the user always sees the latest version.\n</note>",
    );

    // Second response written via user_send must not repeat the first-write note
    const secondSend = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc user_send "Second update."`,
      yieldSeconds: 10,
      title: "Send second update",
      cwd: root,
    });
    expect(secondSend.tool.status).toBe("completed");
    expect(secondSend.outputForAgent).not.toContain(
      "You can edit the response file later - the user always sees the latest version.",
    );

    // After a compaction boundary, the next response written via user_send re-triggers the note
    await engine.store.appendLog(session.id, {
      type: "compaction",
      summary: "Compacted earlier turns.",
      compactedUpToId: "dummy",
      compactedCount: 1,
    });
    const postCompactSend = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc user_send "Post-compaction update."`,
      yieldSeconds: 10,
      title: "Send post-compaction update",
      cwd: root,
    });
    expect(postCompactSend.tool.status).toBe("completed");
    expect(postCompactSend.outputForAgent).toContain(
      "<note>\n You can edit the response file later - the user always sees the latest version.\n</note>",
    );
  });

  test("advises the agent once when editing a response file for the first time via tc edit", async () => {
    const session = await engine.createSession({ cwd: root });
    const section = await engine.store.writeSection(session.id, "# Plan\n- [ ] Step 1\n- [ ] Step 2\n");
    const responsePath = section.path.replace(/\\/g, "/");
    const expectedDisplayPath = `~/.chat/${session.id}/response-00001.md`;

    // User checkbox toggle should NOT consume or emit the tip
    await engine.toggleCheckbox(session.id, section.path, 1, true);
    expect(await engine.store.hasResponseEditTipBeenSent(session.id)).toBe(false);

    // First agent edit via tc edit -> emits exact advice note
    const firstEdit = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc edit "${responsePath}" --old "- [ ] Step 2" --new "- [x] Step 2"`,
      yieldSeconds: 10,
      title: "Check off Step 2",
      cwd: root,
    });
    expect(firstEdit.tool.status).toBe("completed");
    expect(firstEdit.outputForAgent).toContain(
      `Success - the user can see your edits reflected immediately! Rather than re-typing response-00001.md, you can inline it in future responses like this:\n\n\`\`\`md\n![][${expectedDisplayPath}]\n\`\`\``,
    );
    // Ensure it was emitted only once (not duplicated by ShellManager fallback)
    expect(
      firstEdit.outputForAgent.split("Success - the user can see your edits reflected immediately!").length - 1,
    ).toBe(1);

    // Second agent edit -> should NOT emit the advice note again
    const secondEdit = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc edit "${responsePath}" --old "# Plan" --new "# Updated Plan"`,
      yieldSeconds: 10,
      title: "Rename heading",
      cwd: root,
    });
    expect(secondEdit.tool.status).toBe("completed");
    expect(secondEdit.outputForAgent).not.toContain("the user can see your edits reflected immediately");
  });

  test("advises the agent once when overwriting an existing response via tc write or editing via raw bash", async () => {
    // 1. Overwrite via tc write
    const s1 = await engine.createSession({ cwd: root });
    const sec1 = await engine.store.writeSection(s1.id, "Original response\n");
    const p1 = sec1.path.replace(/\\/g, "/");

    const writeRes = await engine.shells.runShell({
      sessionId: s1.id,
      command: `tc write "${p1}" -c "Rewritten response\n"`,
      yieldSeconds: 10,
      title: "Overwrite response",
      cwd: root,
    });
    expect(writeRes.tool.status).toBe("completed");
    expect(writeRes.outputForAgent).toContain(
      `Success - the user can see your edits reflected immediately! Rather than re-typing response-00001.md, you can inline it in future responses like this:\n\n\`\`\`md\n![][~/.chat/${s1.id}/response-00001.md]\n\`\`\``,
    );

    // 2. Direct bash modification (without tc edit / tc write)
    const s2 = await engine.createSession({ cwd: root });
    const sec2 = await engine.store.writeSection(s2.id, "Initial notes\n");
    const p2 = sec2.path.replace(/\\/g, "/");

    const bashEdit1 = await engine.shells.runShell({
      sessionId: s2.id,
      command: `printf "Appended line\\n" >> "${p2}"`,
      yieldSeconds: 10,
      title: "Append to response via bash",
      cwd: root,
    });
    expect(bashEdit1.tool.status).toBe("completed");
    expect(bashEdit1.outputForAgent).toContain(
      `Success - the user can see your edits reflected immediately! Rather than re-typing response-00001.md, you can inline it in future responses like this:\n\n\`\`\`md\n![][~/.chat/${s2.id}/response-00001.md]\n\`\`\``,
    );

    // Second bash edit does not repeat the tip
    const bashEdit2 = await engine.shells.runShell({
      sessionId: s2.id,
      command: `printf "Another line\\n" >> "${p2}"`,
      yieldSeconds: 10,
      title: "Append again via bash",
      cwd: root,
    });
    expect(bashEdit2.tool.status).toBe("completed");
    expect(bashEdit2.outputForAgent).not.toContain("the user can see your edits reflected immediately");
  });

  test("expands explicit @ mentions (including numbered @Gemini #2) into <AGENT model=..., effort=...>", () => {
    engine.registry.registerModels([
      {
        id: "gemini-4-neon",
        provider: "agy",
        transport: "agy-acp",
        displayName: "Gemini 4 Neon",
        agentAlias: "Gemini",
        contextWindow: 1_000_000,
        supportsReasoning: true,
        defaultReasoning: "medium",
        supportsPromptCache: true,
      },
      {
        id: "gemini-4-carbon",
        provider: "agy",
        transport: "agy-acp",
        displayName: "Gemini 4 Carbon",
        agentAlias: "Gemini",
        contextWindow: 1_000_000,
        supportsReasoning: true,
        defaultReasoning: "low",
        supportsPromptCache: true,
      },
    ]);

    const explicit = [
      { agent: "Gemini", provider: "agy", model: "gemini-4-neon", reasoning: "medium" as const },
      { agent: "Gemini", provider: "agy", model: "gemini-4-carbon", reasoning: "low" as const },
    ];
    const expanded = engine.formatAgentFacingText(
      "@Gemini spawn a @Gemini #2 subagent to perform hotel location research in New York",
      explicit,
      explicit,
    );
    expect(expanded).toBe(
      "spawn a <AGENT model=gemini-4-carbon, effort=low> subagent to perform hotel location research in New York",
    );
  });

  test("tc delegate runs without unlock, defaults to parent model & medium effort, supports user chat in subagent tab, and notifies parent on tab close", async () => {
    const calls: Array<{ sessionKey?: string; modelId: string; reasoning: string; text: string }> = [];
    let releaseSlowSubagent: (() => void) | null = null;

    const customAdapters = new Map([
      [
        "mock",
        {
          async *stream(req: {
            sessionKey?: string;
            model: { id: string };
            reasoning: string;
            messages: Array<{ role: string; content: string }>;
            signal?: AbortSignal;
          }) {
            const last = req.messages[req.messages.length - 1]?.content ?? "";
            calls.push({
              sessionKey: req.sessionKey,
              modelId: req.model.id,
              reasoning: req.reasoning,
              text: last,
            });
            if (last.includes("WAIT_FOREVER")) {
              await new Promise<void>((resolve) => {
                releaseSlowSubagent = resolve;
                req.signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              yield { type: "done" as const, stopReason: "aborted" };
              return;
            }
            yield { type: "text_delta" as const, delta: `Result from ${req.model.id} (${req.reasoning})` };
            yield { type: "done" as const, stopReason: "stop" };
          },
        },
      ],
    ]);

    const store2 = new SessionStore({
      chatRoot: join(root, "chat2"),
      tmpRoot: join(root, "tmp2"),
    });
    const reg2 = new ModelRegistry({ enableAgyProbe: false, customAdapters });
    reg2.registerModels([
      {
        id: "gemini-4-neon",
        provider: "mock",
        transport: "pi-ai",
        displayName: "Gemini 4 Neon",
        agentAlias: "Gemini",
        contextWindow: 128_000,
        supportsReasoning: true,
        defaultReasoning: "high",
        supportsPromptCache: true,
      },
    ]);
    const eng2 = new SessionEngine({ store: store2, registry: reg2 });
    const srv2 = new DaemonRpcServer(eng2, { home: join(root, "teacode-home"), port: 0 });
    srv2.start();

    try {
      const session = await eng2.createSession({ cwd: root });
      const events: DaemonEvent[] = [];
      eng2.onEvent((ev) => events.push(ev));

      // 0. First time an inline agent is mentioned in a prompt, delegate --help is inlined once in a <note>
      await eng2.sendMessage({
        sessionId: session.id,
        text: "@Gemini ask @Gemini #2 to check hotels",
        mentions: [
          { agent: "Gemini", provider: "mock", model: "gemini-4-neon", reasoning: "high" },
          { agent: "Gemini", provider: "mock", model: "gemini-4-neon", reasoning: "low" },
        ],
      });
      expect(calls[0]?.text).toContain("<AGENT model=gemini-4-neon, effort=low>");
      expect(calls[0]?.text).toContain("<note>");
      expect(calls[0]?.text).toContain("Usage: teacode delegate");

      // Second turn with an inline agent mention should NOT repeat the delegate --help note
      await eng2.sendMessage({
        sessionId: session.id,
        text: "Now ask @Gemini #2 about flights",
        mentions: [{ agent: "Gemini", provider: "mock", model: "gemini-4-neon", reasoning: "low" }],
      });
      // A model named mid-message stays as typed; a note lists it with a ticket that also works for tc delegate --model.
      expect(calls[1]?.text).toContain("Now ask @Gemini #2 about flights");
      expect(calls[1]?.text).toMatch(/- Gemini 4 Neon: ticket [a-z0-9]+\n/);
      expect(calls[1]?.text).toContain('`tc delegate --model <ticket> "<prompt>"`');
      expect(calls[1]?.text).not.toContain("Usage: teacode delegate");

      // 1. Run `tc delegate` directly via bash without any unlock step
      const res = await eng2.shells.runShell({
        sessionId: session.id,
        command: 'tc delegate "Research NYC hotels"',
        yieldSeconds: 10,
        title: "Delegate NYC hotel research",
        cwd: root,
      });
      expect(res.tool.status).toBe("completed");
      expect(res.outputForAgent).toContain("Result from gemini-4-neon (medium)");

      const detail = await eng2.getSession(session.id);
      expect(detail?.subagents).toHaveLength(1);
      const sub = detail!.subagents[0]!;
      expect(sub.status).toBe("completed");
      expect(sub.messages[0]?.sender).toBe("parent");
      expect(sub.messages[0]?.text).toBe("Research NYC hotels");
      expect(sub.sections[0]?.content).toContain("Result from gemini-4-neon (medium)");

      // 2. User chats directly inside the subagent tab
      await eng2.sendMessage({
        sessionId: session.id,
        subagentId: sub.id,
        text: "Focus on Midtown",
      });
      const detailAfterUser = await eng2.getSession(session.id);
      expect(detailAfterUser?.subagents[0]?.messages).toHaveLength(2);
      expect(detailAfterUser?.subagents[0]?.messages[1]?.sender).toBe("user");
      expect(detailAfterUser?.subagents[0]?.messages[1]?.text).toBe("Focus on Midtown");

      // 3. Closing a running subagent tab stops it and notifies parent
      const slowPromise = eng2.delegateSubagent({
        sessionId: session.id,
        prompt: "WAIT_FOREVER slow research",
        title: "Slow research",
      });
      await new Promise((r) => setTimeout(r, 40));
      const detailRunning = await eng2.getSession(session.id);
      const slowSub = detailRunning!.subagents.find((s) => s.title === "Slow research")!;
      expect(slowSub).toBeDefined();

      const closeRes = await eng2.closeSubagent(session.id, slowSub.id);
      expect(closeRes.stopped).toBe(true);
      const slowResult = await slowPromise;
      expect(slowResult.content).toContain("stopped because the user closed its tab");
      expect(
        events.some(
          (e) =>
            e.type === "note.injected" &&
            e.note.includes("stopped because the user closed its tab"),
        ),
      ).toBe(true);
      if (releaseSlowSubagent) (releaseSlowSubagent as () => void)();
    } finally {
      await srv2.stop();
      await eng2.shutdown();
    }
  });
});
