import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { buildPwa } from "../build.ts";
import { formatPairingCodeInput, formatScheduleTrigger, shortenCwd } from "../src/lib/format.ts";
import { isSafeUrl, renderMarkdown } from "../src/lib/markdown.ts";
import { extractMediaRelativePath } from "../src/lib/media.ts";
import type { SessionDetail } from "../src/lib/protocol.ts";
import { normalizeRecoveryUrl, parseHashRoute } from "../src/lib/routing.ts";
import { applyDaemonEvent, type SessionViewPatch } from "../src/state/reducer.ts";
import { vendorSubagentComposer } from "../src/lib/vendor-subagents.ts";

describe("buildPwa", () => {
  test("builds CSP-safe dist assets with hashed JS/CSS, manifest, sw.js, icons, and no zod", async () => {
    const distDir = await buildPwa();
    expect(path.isAbsolute(distDir)).toBe(true);

    const topEntries = await readdir(distDir);
    expect(topEntries).toContain("index.html");
    expect(topEntries).toContain("manifest.webmanifest");
    expect(topEntries).toContain("sw.js");
    expect(topEntries).toContain("assets");
    expect(topEntries).toContain("icons");
    expect(topEntries).toContain("terminal");

    const terminalSheets = await readdir(path.join(distDir, "terminal"));
    expect(terminalSheets).toContain("idle-sheet.svg");
    expect(terminalSheets).toContain("running-sheet.svg");
    const idleSheet = await readFile(path.join(distDir, "terminal", "idle-sheet.svg"), "utf8");
    const runningSheet = await readFile(path.join(distDir, "terminal", "running-sheet.svg"), "utf8");
    expect(idleSheet).toContain('viewBox="0 0 48 24"');
    expect(idleSheet).toContain("#86ba78");
    expect(runningSheet).toContain('viewBox="0 0 192 24"');
    expect(runningSheet).toContain("#86ba78");

    const assets = await readdir(path.join(distDir, "assets"));
    const html = await readFile(path.join(distDir, "index.html"), "utf8");
    // The entry script and the stylesheets index.html loads (Pele and
    // Tree-sitter are chunks of their own, loaded on first use).
    const jsFiles = [/src="\/assets\/([^"]+\.js)"/.exec(html)![1]!];
    const cssFiles = [...html.matchAll(/href="\/assets\/([^"]+\.css)"/g)].map((m) => m[1]!);
    expect(assets).toContain(jsFiles[0]);
    expect(cssFiles.length).toBe(2);
    for (const css of cssFiles) expect(assets).toContain(css);
    expect(assets.some((f) => /^treesitter-.*\.js$/.test(f))).toBe(true);
    expect(assets.some((f) => /^lazy-.*\.js$/.test(f))).toBe(true);
    expect(assets.some((f) => /^tree-sitter-[0-9a-f]+\.wasm$/.test(f))).toBe(true);
    expect(assets.some((f) => /^hl-python-[0-9a-f]+\.scm$/.test(f))).toBe(true);
    const highlightCss = await readFile(path.join(distDir, "assets", cssFiles[1]!), "utf8");
    expect(highlightCss).toContain(".hl-keyword{color:#dc96cf}");

    // No inline scripts or styles (strict CSP)
    expect(html).not.toMatch(/<style[\s>]/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    // No third-party CDN URLs
    expect(html).not.toMatch(/https?:\/\//i);
    // References hashed assets and manifest
    expect(html).toContain(`/assets/${jsFiles[0]}`);
    expect(html).toContain(`/assets/${cssFiles[0]}`);
    expect(html).toContain("/manifest.webmanifest");

    // Verify zod is not bundled into the JS output
    const jsContent = await readFile(path.join(distDir, "assets", jsFiles[0]), "utf8");
    expect(jsContent).not.toContain("ZodError");
    expect(jsContent).not.toContain("invalid_type");
    // Nor Pele or web-tree-sitter: they load on first use.
    expect(jsContent).not.toContain("pele-flowchart");
    expect(jsContent).not.toContain("ts_parser_new");

    // Verify manifest
    const manifest = JSON.parse(await readFile(path.join(distDir, "manifest.webmanifest"), "utf8"));
    expect(manifest.name).toBe("teacode");
    expect(manifest.background_color).toBe("#050505");
    expect(Array.isArray(manifest.icons)).toBe(true);
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    // Verify service worker precaches the app shell, handles offline navigation, and handles push
    const sw = await readFile(path.join(distDir, "sw.js"), "utf8");
    expect(sw).toContain("teacode-shell-");
    expect(sw).toContain(`/assets/${jsFiles[0]}`);
    expect(sw).toContain(`/assets/${cssFiles[0]}`);
    expect(sw).toContain("navigate");
    expect(sw).toContain("visibilityState");
    expect(sw).toContain("renotify");
    expect(sw).toContain("notificationclick");
    expect(sw).toContain("showNotification");
  });
});

describe("markdown rendering", () => {
  test("escapes raw HTML and blocks unsafe links", () => {
    const html = renderMarkdown(
      'Hello <script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com)',
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  test("validates safe protocols only", () => {
    expect(isSafeUrl("https://teacode.dev")).toBe(true);
    expect(isSafeUrl("http://127.0.0.1:4789")).toBe(true);
    expect(isSafeUrl("mailto:hi@example.com")).toBe(true);
    expect(isSafeUrl("javascript:void(0)")).toBe(false);
    expect(isSafeUrl("data:text/html,<h1>hi</h1>")).toBe(false);
  });
});

describe("routing and formatting", () => {
  test("parses hash routes", () => {
    expect(parseHashRoute("")).toEqual({ kind: "home" });
    expect(parseHashRoute("#pair=ABCD-EFGH")).toEqual({ kind: "pair", code: "ABCD-EFGH" });
    expect(parseHashRoute("#invite=inv_tok_123")).toEqual({ kind: "invite", token: "inv_tok_123" });
    expect(parseHashRoute("#session=sess_42")).toEqual({ kind: "session", sessionId: "sess_42" });
  });

  test("normalizes and validates recovery URLs", () => {
    expect(normalizeRecoveryUrl("https://box.tail1234.ts.net")).toBe("https://box.tail1234.ts.net/");
    expect(normalizeRecoveryUrl("http://127.0.0.1:4789")).toBe("http://127.0.0.1:4789/");
    expect(normalizeRecoveryUrl("box.tail1234.ts.net:4443")).toBe("https://box.tail1234.ts.net:4443/");
    expect(normalizeRecoveryUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeRecoveryUrl("data:text/html,hi")).toBeNull();
    expect(normalizeRecoveryUrl("   ")).toBeNull();
  });

  test("formats pairing codes, triggers, and cwds", () => {
    expect(formatPairingCodeInput("abcd1234")).toBe("ABCD-1234");
    expect(formatScheduleTrigger({ kind: "turnEnd" })).toBe("After this turn");
    expect(formatScheduleTrigger({ kind: "delay", minutes: 25 })).toBe("In 25 min");
    expect(formatScheduleTrigger({ kind: "usageReset", agent: "Claude" })).toBe(
      "When Claude resets",
    );
    expect(shortenCwd("C:\\Users\\dev\\projects\\teacode")).toBe("…/projects/teacode");
  });

  test("extracts media relative paths", () => {
    expect(extractMediaRelativePath("sess1", "~/.chat/sess1/media/image-1.png")).toBe(
      "media/image-1.png",
    );
    expect(
      extractMediaRelativePath("sess1", "C:\\tmp\\chat\\sess1\\screenshots\\cap.png"),
    ).toBe("screenshots/cap.png");
    expect(extractMediaRelativePath("sess1", "media/photo.jpg")).toBe("media/photo.jpg");
    // A linked device's session: its paths don't say `@<device>/`.
    expect(extractMediaRelativePath("@dev-a/sess1", "~/.chat/sess1/sub-12/media/image-1.png")).toBe(
      "sub-12/media/image-1.png",
    );
  });
});

describe("session state reducer", () => {
  function makeSession(): SessionDetail {
    return {
      id: "sess1",
      compactions: [],
      title: "Test session",
      createdAt: "2026-12-06T10:00:00.000Z",
      updatedAt: "2026-12-06T10:00:00.000Z",
      pinnedSections: [],
      activeAgents: [],
      delegateUnlocked: false,
      runningTools: 0,
      runningSubagents: 0,
      activeTurn: false,
      messages: [],
      sections: [],
      tools: [],
      turns: [],
      subagents: [],
      browsers: [],
      schedules: [],
      hasInterruptedWork: false,
    };
  }

  function makePatch(): SessionViewPatch {
    return {
      session: makeSession(),
      sessions: [],
      permissions: [],
      thinkingByKey: {},
      toolOutputs: {},
    };
  }

  test("applies unread message, read update, and retraction", () => {
    let state = makePatch();
    state = applyDaemonEvent(state, {
      type: "user.message",
      sessionId: "sess1",
      message: {
        id: "m1",
        text: "Steer me",
        mentions: [],
        timestamp: "2026-12-06T10:01:00.000Z",
        delivery: "unread",
        author: { id: "owner", kind: "owner", name: "cayde" },
      },
    });
    expect(state.session?.messages.length).toBe(1);
    expect(state.session?.messages[0].delivery).toBe("unread");

    state = applyDaemonEvent(state, {
      type: "message.updated",
      sessionId: "sess1",
      messageId: "m1",
      message: {
        id: "m1",
        text: "Steer me edited",
        mentions: [],
        timestamp: "2026-12-06T10:01:00.000Z",
        delivery: "read",
        readAt: "2026-12-06T10:01:12.000Z",
        author: { id: "owner", kind: "owner", name: "cayde" },
      },
    });
    expect(state.session?.messages[0].text).toBe("Steer me edited");
    expect(state.session?.messages[0].delivery).toBe("read");
    expect(state.session?.messages[0].readAt).toBe("2026-12-06T10:01:12.000Z");

    state = applyDaemonEvent(state, {
      type: "message.updated",
      sessionId: "sess1",
      messageId: "m1",
    });
    expect(state.session?.messages.length).toBe(0);
  });

  test("applies section streaming, schedules, permissions, and subagents", () => {
    let state = makePatch();
    state = applyDaemonEvent(state, {
      type: "section.delta",
      sessionId: "sess1",
      sectionId: "response-00001",
      displayPath: "~/.chat/sess1/response-00001.md",
      delta: "Hello ",
    });
    state = applyDaemonEvent(state, {
      type: "section.delta",
      sessionId: "sess1",
      sectionId: "response-00001",
      displayPath: "~/.chat/sess1/response-00001.md",
      delta: "world",
    });
    expect(state.session?.sections[0].content).toBe("Hello world");

    // A reply streamed with its author names it while it streams.
    const author = { agent: "Ollama", provider: "ollama", model: "qwen", label: "Qwen" };
    state = applyDaemonEvent(state, {
      type: "section.delta",
      sessionId: "sess1",
      sectionId: "response-00002",
      displayPath: "~/.chat/sess1/response-00002.md",
      delta: "Let me look:",
      author,
    });
    expect(state.session?.sections[1].author).toEqual(author);
    expect(state.session?.sections[1].agentId).toBe("Ollama");

    // A reply cut off before saying anything usable is taken back.
    state = applyDaemonEvent(state, {
      type: "section.delta",
      sessionId: "sess1",
      sectionId: "response-00003",
      displayPath: "~/.chat/sess1/response-00003.md",
      delta: "<tool_call>",
    });
    expect(state.session?.sections.length).toBe(3);
    state = applyDaemonEvent(state, { type: "section.dropped", sessionId: "sess1", sectionId: "response-00003" });
    expect(state.session?.sections.map((s) => s.id)).toEqual(["response-00001", "response-00002"]);

    state = applyDaemonEvent(state, {
      type: "schedule.updated",
      sessionId: "sess1",
      schedule: {
        paused: true,
        items: [
          {
            id: "sch1",
            text: "Follow up",
            author: { id: "owner", kind: "owner", name: "cayde" },
            createdAt: "2026-12-06T10:02:00.000Z",
            trigger: { kind: "turnEnd" },
            state: "waiting",
            attachmentCount: 0,
            fileCount: 0,
          },
        ],
      },
    });
    expect(state.session?.schedules.length).toBe(1);
    expect(state.session?.schedules[0].paused).toBe(true);

    state = applyDaemonEvent(state, {
      type: "permission.requested",
      sessionId: "sess1",
      request: {
        requestId: "req1",
        sessionId: "sess1",
        providerId: "claude-code",
        title: "Run tests",
        command: "bun test",
        options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
        createdAt: "2026-12-06T10:03:00.000Z",
      },
    });
    expect(state.permissions.length).toBe(1);

    state = applyDaemonEvent(state, {
      type: "permission.resolved",
      sessionId: "sess1",
      requestId: "req1",
      optionId: "allow",
    });
    expect(state.permissions.length).toBe(0);

    state = applyDaemonEvent(state, {
      type: "subagent.spawned",
      sessionId: "sess1",
      subagentId: "sub1",
      title: "Researcher",
      model: "claude-sonnet",
      prompt: "Check docs",
    });
    expect(state.session?.subagents.length).toBe(1);
    expect(state.session?.subagents[0].status).toBe("running");

    state = applyDaemonEvent(state, {
      type: "subagent.finished",
      sessionId: "sess1",
      subagentId: "sub1",
      summary: "Done",
    });
    expect(state.session?.subagents[0].status).toBe("completed");
  });

  test("a Claude subagent: its tab knows it is one, and its composer is open only while it runs", () => {
    let state = makePatch();
    state = applyDaemonEvent(state, {
      type: "subagent.spawned",
      sessionId: "sess1",
      subagentId: "cc1",
      title: "Run echo hi",
      model: "claude-code/default",
      prompt: "Use Bash to run echo hi",
      vendor: "claude-code",
      agentType: "general-purpose",
    });
    const sub = state.session!.subagents.find((s) => s.id === "cc1")!;
    expect(sub).toMatchObject({ vendor: "claude-code", agentType: "general-purpose", status: "running" });
    expect(vendorSubagentComposer(state.session!.subagents, "cc1")).toBe("open");
    expect(vendorSubagentComposer(state.session!.subagents, null)).toBe("none");
    state = applyDaemonEvent(state, { type: "subagent.finished", sessionId: "sess1", subagentId: "cc1", summary: "hi" });
    expect(vendorSubagentComposer(state.session!.subagents, "cc1")).toBe("finished");
    // A teacode subagent keeps its composer whatever its status.
    state = applyDaemonEvent(state, { type: "subagent.spawned", sessionId: "sess1", subagentId: "tc1", model: "m", prompt: "p" });
    state = applyDaemonEvent(state, { type: "subagent.finished", sessionId: "sess1", subagentId: "tc1", summary: "" });
    expect(vendorSubagentComposer(state.session!.subagents, "tc1")).toBe("none");
  });

  test("a vendor turn's text, tools and text keep their order; live reasoning follows it", () => {
    let state = makePatch();
    const at = (s: number) => `2026-12-13T10:00:${String(s).padStart(2, "0")}.000Z`;
    const tool = (id: string, s: number) => ({
      id,
      sessionId: "sess1",
      tool: "read",
      title: `Read ${id}`,
      status: "running" as const,
      startedAt: at(s),
    });
    const section = (id: string, content: string, s: number) => ({
      id,
      path: `/c/${id}.md`,
      displayPath: `~/.chat/sess1/${id}.md`,
      content,
      pinned: false,
      createdAt: at(s),
      updatedAt: at(s),
    });
    state = applyDaemonEvent(state, { type: "turn.started", sessionId: "sess1", turnId: "t1", agent: "Claude", model: "cc/opus" });
    state = applyDaemonEvent(state, { type: "thinking.delta", sessionId: "sess1", turnId: "t1", delta: "plan it" });
    expect(state.thinkingByKey.sess1?.text).toBe("plan it");
    // The daemon's clock places a streaming reply, not the client's.
    state = applyDaemonEvent(state, {
      type: "section.delta",
      sessionId: "sess1",
      sectionId: "response-00001",
      displayPath: "~/.chat/sess1/response-00001.md",
      delta: "Let me look.",
      createdAt: at(1),
    });
    expect(state.session?.sections[0].createdAt).toBe(at(1));
    // Its reasoning came before it: kept, but the next reasoning starts afresh.
    expect(state.thinkingByKey.sess1).toMatchObject({ text: "plan it", stale: true });
    state = applyDaemonEvent(state, { type: "section.updated", sessionId: "sess1", section: section("response-00001", "Let me look.", 2) });
    expect(state.thinkingByKey.sess1?.text).toBe("");
    state = applyDaemonEvent(state, { type: "thinking.delta", sessionId: "sess1", turnId: "t1", delta: "read it" });
    state = applyDaemonEvent(state, { type: "tool.started", sessionId: "sess1", tool: tool("tool-a", 3) });
    // A tool that starts ends the reasoning before it.
    expect(state.thinkingByKey.sess1?.text).toBe("");
    state = applyDaemonEvent(state, { type: "thinking.delta", sessionId: "sess1", turnId: "t1", delta: "now answer" });
    expect(state.thinkingByKey.sess1?.text).toBe("now answer");
    state = applyDaemonEvent(state, {
      type: "section.delta",
      sessionId: "sess1",
      sectionId: "response-00002",
      displayPath: "~/.chat/sess1/response-00002.md",
      delta: "Found it.",
      createdAt: at(4),
    });
    state = applyDaemonEvent(state, { type: "thinking.delta", sessionId: "sess1", turnId: "t1", delta: "more" });
    // Reasoning after the answer began streaming starts afresh.
    expect(state.thinkingByKey.sess1?.text).toBe("more");
    expect(state.thinkingByKey.sess1?.stale).toBeFalsy();

    // In time order: the first reply, its tool, then the answer.
    const items = [
      ...state.session!.sections.map((s) => ({ key: s.createdAt, id: s.id })),
      ...state.session!.tools.map((t) => ({ key: t.startedAt, id: t.id })),
    ].sort((a, b) => a.key.localeCompare(b.key));
    expect(items.map((i) => i.id)).toEqual(["response-00001", "tool-a", "response-00002"]);
  });
});
