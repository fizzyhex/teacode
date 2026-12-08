import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionStore } from "../storage/session-store.ts";
import { extractLinkedTabIds, SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { BROWSER_HELP, TAB_HELP } from "../context/system-prompt.ts";

let tempDirs: string[] = [];
let servers: DaemonRpcServer[] = [];
let engines: SessionEngine[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "teacode-browser-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of servers) await s.stop();
  servers = [];
  for (const e of engines) await e.shutdown();
  engines = [];
  for (const d of tempDirs) await rm(d, { recursive: true, force: true });
  tempDirs = [];
});

function makeStore(root: string): SessionStore {
  return new SessionStore({
    chatRoot: join(root, "chat"),
    tmpRoot: join(root, "tmp"),
  });
}

describe("Tab ID extraction & lazy help inlining", () => {
  test("extractLinkedTabIds recognizes chat, sub, term, and browser tab IDs", () => {
    const refs = extractLinkedTabIds(
      "Check s-1234abcd:browser:b-1111, also look at `s-1234abcd:term:t-2222` and [sub](s-1234abcd:sub:sub-3333) or s-1234abcd:chat.",
    );
    expect(refs.map((r) => r.tabId)).toEqual([
      "s-1234abcd:browser:b-1111",
      "s-1234abcd:term:t-2222",
      "s-1234abcd:sub:sub-3333",
      "s-1234abcd:chat",
    ]);
    expect(refs.map((r) => r.kind)).toEqual(["browser", "term", "sub", "chat"]);
  });

  test("inlines tab and browser CLI help once when user links a browser tab, and emits user navigation notes", async () => {
    const root = await makeTempDir();
    const store = makeStore(root);
    const engine = new SessionEngine({ store });
    engines.push(engine);

    const session = await engine.createSession({ title: "Browser collab" });
    const tabId = `${session.id}:browser:b-abc123`;
    await engine.handleBrowserOpened(session.id, {
      id: "b-abc123",
      tabId,
      sessionId: session.id,
      title: "Local Dev",
      url: "http://localhost:3000",
      createdAt: new Date().toISOString(),
    });

    // Stub runAgentLoop so sendMessage doesn't call external providers
    (engine as unknown as { runAgentLoop: () => Promise<void> }).runAgentLoop = async () => {};

    await engine.sendMessage({
      sessionId: session.id,
      text: `Please inspect ${tabId} and check the login form.`,
    });

    const log1 = await store.readLog(session.id);
    const firstUser = log1.find((e) => e.type === "user");
    expect(firstUser && firstUser.type === "user" ? firstUser.agentText : "").toContain(TAB_HELP);
    expect(firstUser && firstUser.type === "user" ? firstUser.agentText : "").toContain(BROWSER_HELP);
    expect(firstUser && firstUser.type === "user" ? firstUser.agentText : "").toContain(
      `Linked browser tab ${tabId}: "Local Dev" (http://localhost:3000)`,
    );

    // Second message linking the same tab should NOT re-inline the full help
    await engine.sendMessage({
      sessionId: session.id,
      text: `Now check ${tabId} again.`,
    });
    const log2 = await store.readLog(session.id);
    const userEntries = log2.filter((e) => e.type === "user");
    expect(userEntries.length).toBe(2);
    const secondText = userEntries[1]!.type === "user" ? userEntries[1]!.agentText ?? "" : "";
    expect(secondText).not.toContain(BROWSER_HELP);
    expect(secondText).not.toContain(TAB_HELP);
    expect(secondText).toContain(`Linked browser tab ${tabId}`);

    // User navigation emits a <note>
    await engine.handleBrowserStateChanged({
      sessionId: session.id,
      browserId: "b-abc123",
      url: "http://localhost:3000/dashboard",
      title: "Dashboard",
      userNavigated: true,
    });
    const log3 = await store.readLog(session.id);
    const navNote = log3.find((e) => e.type === "note" && e.note.includes("/dashboard"));
    expect(navNote).toBeDefined();
  });
});

describe("Browser & Tab CLI <-> Daemon <-> UI RPC bridge", () => {
  test("the daemon waits past an exec's own deadline, so a slow script never reads as a dead desktop", async () => {
    const root = await makeTempDir();
    const engine = new SessionEngine({ store: makeStore(root) });
    engines.push(engine);
    const session = await engine.createSession({ title: "Exec wait" });
    const waits: number[] = [];
    (engine as unknown as { sendUiCommand: (e: unknown, ms: number) => Promise<unknown> }).sendUiCommand = async (_e, ms) => {
      waits.push(ms);
      return { ok: true, result: { output: "=> 1" } };
    };
    await engine.runBrowserCommand({ sessionId: session.id, action: "exec", params: { code: "1" } });
    await engine.runBrowserCommand({ sessionId: session.id, action: "exec", params: { code: "1", timeoutMs: 60_000 } });
    await engine.runBrowserCommand({ sessionId: session.id, action: "snapshot" });
    expect(waits).toEqual([30_000, 75_000, 30_000]);
  });

  test("tc browser new/page/exec/move/input/capture/resize/logs and tc tab list/focus/close round-trip cleanly", async () => {
    const root = await makeTempDir();
    const store = makeStore(root);
    const engine = new SessionEngine({ store });
    engines.push(engine);
    const server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0 });
    servers.push(server);
    const { port, url } = server.start();

    const session = await engine.createSession({ title: "Browser E2E" });
    const seenCommands: Array<{ type: string; action: string; params?: Record<string, unknown>; tabId?: string }> = [];

    // Mock GPUI UI client over WebSocket
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) => reject(e));
    });
    // The desktop declares it can run browser and tab commands.
    await new Promise<void>((resolve, reject) => {
      const onHello = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; error?: { message: string } };
        if (msg.id !== 1) return;
        ws.removeEventListener("message", onHello);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve();
      };
      ws.addEventListener("message", onHello);
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "auth.hello",
          params: {
            token: server.access.getOwnerToken(),
            client: { name: "Desktop", kind: "desktop", capabilities: ["browser", "tabs"] },
          },
        }),
      );
    });

    const browserId = "b-99990000";
    const browserTabId = `${session.id}:browser:${browserId}`;

    ws.addEventListener("message", async (ev) => {
      const msg = JSON.parse(String(ev.data)) as { method?: string; params?: Record<string, unknown> };
      if (msg.method !== "event" || !msg.params) return;
      const p = msg.params;
      if (p.type === "browser.command") {
        const action = String(p.action);
        const params = (p.params ?? {}) as Record<string, unknown>;
        seenCommands.push({ type: "browser.command", action, params, tabId: p.tabId as string | undefined });

        let result: Record<string, unknown> = { output: "ok" };
        if (action === "new") {
          result = {
            id: browserId,
            tabId: browserTabId,
            url: String(params.url ?? "about:blank"),
            title: String(params.title ?? "Browser"),
            output: `Opened browser tab ${browserTabId}`,
          };
        } else if (action === "page") {
          result = {
            id: browserId,
            tabId: browserTabId,
            url: String(params.url ?? "https://example.com"),
            title: "Example Domain",
            output: `200 | Example Domain | https://example.com | 1280x800`,
          };
        } else if (action === "exec") {
          result = {
            output: `[console.log] hello from page\n=> 42`,
          };
        } else if (action === "capture") {
          const outPath = String(params.outPath);
          // Write a tiny valid PNG header
          await mkdir(dirname(outPath), { recursive: true });
          await writeFile(outPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
          result = {
            path: outPath,
            mediaKind: params.video ? "video" : "image",
            mimeType: params.video ? "video/mp4" : "image/png",
            output: `Captured ${outPath}`,
          };
        } else if (action === "resize") {
          result = {
            id: browserId,
            width: params.reset ? null : params.width,
            height: params.reset ? null : params.height,
            output: params.reset ? "Viewport reset to fit window" : `Resized to ${params.width}x${params.height}`,
          };
        } else {
          result = { output: `Executed ${action}` };
        }

        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: Math.floor(Math.random() * 100000),
            method: "browser.commandResult",
            params: { requestId: p.requestId, ok: true, result },
          }),
        );
      } else if (p.type === "tab.command") {
        const action = String(p.action);
        seenCommands.push({ type: "tab.command", action, tabId: p.tabId as string | undefined });
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: Math.floor(Math.random() * 100000),
            method: "tab.commandResult",
            params: {
              requestId: p.requestId,
              ok: true,
              result: { output: `tab ${action} ok` },
            },
          }),
        );
      }
    });

    const runCli = async (args: string[], stdin?: string, cwd?: string) => {
      const cliPath = join(import.meta.dir, "..", "tools", "teacode-cli.ts");
      const proc = Bun.spawn(["bun", cliPath, ...args], {
        cwd,
        env: {
          ...process.env,
          TEACODE_DAEMON_HTTP: `http://127.0.0.1:${port}`,
          TEACODE_DAEMON_TOKEN: server.agentToken,
          TEACODE_SESSION_ID: session.id,
          TEACODE_PARENT_TOOL_ID: "bash-tool-1",
        },
        stdin: stdin !== undefined ? new Response(stdin) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout: stdout.trim(), stderr: stderr.trim(), code };
    };

    const rNew = await runCli(["browser", "new", "https://example.com"]);
    expect(rNew.code).toBe(0);
    expect(rNew.stdout).toContain(browserTabId);

    const rPage = await runCli(["browser", "page", "https://example.com"]);
    expect(rPage.code).toBe(0);
    expect(rPage.stdout).toContain("Example Domain");

    const rExec = await runCli(["browser", "exec", "console.log('hello'); 42"]);
    expect(rExec.code).toBe(0);
    expect(rExec.stdout).toContain("hello from page");
    expect(rExec.stdout).toContain("=> 42");

    const rMove = await runCli(["browser", "move", "120", "240"]);
    expect(rMove.code).toBe(0);

    const rInput = await runCli(
      ["browser", "input", "--down", "100,200", "--wait", "50", "--up", "100,200", "--hold", "80"],
    );
    expect(rInput.code).toBe(0);

    const rInputScript = await runCli(
      ["browser", "input"],
      "move 50 60\nclick 50 60 left 120\ntype hello world\nkey Enter\n",
    );
    expect(rInputScript.code).toBe(0);

    // snapshot, and snapshot refs (`e12`) wherever input/move take a point.
    const rSnap = await runCli(["browser", "snapshot", "--selector", "form"]);
    expect(rSnap.code).toBe(0);
    expect(seenCommands.at(-1)).toMatchObject({ action: "snapshot", params: { selector: "form" } });
    expect((await runCli(["browser", "snapshot", "--depth", "2"])).stderr).toContain("Unknown option --depth");
    await runCli(["browser", "input", "--click", "e12", "--type", "hi", "--click", "--ref", "e3", "--down", "e4", "--up"]);
    expect(seenCommands.at(-1)?.params?.actions).toEqual([
      { kind: "click", ref: "e12", button: "left" },
      { kind: "type", text: "hi" },
      { kind: "click", ref: "e3", button: "left" },
      { kind: "down", ref: "e4", button: "left" },
      { kind: "up", button: "left" },
    ]);
    await runCli(["browser", "input"], "click e7\nclick 5 6\n");
    expect(seenCommands.at(-1)?.params?.actions).toEqual([{ kind: "click", ref: "e7" }, { kind: "click", x: 5, y: 6 }]);
    for (const args of [["move", "--ref", "e5"], ["move", "e5"], ["move", "--selector", "e5"], ["move", "@e5"]]) {
      expect((await runCli(["browser", ...args])).code).toBe(0);
      expect(seenCommands.at(-1)).toMatchObject({ action: "move", params: { ref: "e5" } });
      expect(seenCommands.at(-1)?.params?.selector).toBeUndefined();
    }
    const sentBeforeBadRefs = seenCommands.length;
    const rBadRef = await runCli(["browser", "move", "--ref", "button"]);
    expect(rBadRef.stderr).toContain("is not a ref");
    const rLoneRef = await runCli(["browser", "input", "--key", "a", "--ref", "e2"]);
    expect(rLoneRef.stderr).toContain("Put --ref after --click");
    expect(seenCommands.length).toBe(sentBeforeBadRefs);

    // exec: --timeout in seconds, --stop on its own.
    await runCli(["browser", "exec", "--timeout", "20", "await go()"]);
    expect(seenCommands.at(-1)).toMatchObject({ action: "exec", params: { code: "await go()", timeoutMs: 20000 } });
    await runCli(["browser", "exec", "--timeout=1.5", "x"]);
    expect(seenCommands.at(-1)?.params?.timeoutMs).toBe(1500);
    await runCli(["browser", "exec", "--stop"]);
    expect(seenCommands.at(-1)).toMatchObject({ action: "exec", params: { stop: true } });
    expect(seenCommands.at(-1)?.params?.code).toBeUndefined();
    const sentBeforeBadExec = seenCommands.length;
    expect((await runCli(["browser", "exec", "--timeout", "600", "x"])).stderr).toContain("at most 60");
    expect((await runCli(["browser", "exec", "--stop", "x"])).stderr).toContain("takes no code");
    expect(seenCommands.length).toBe(sentBeforeBadExec);

    const rResize = await runCli(["browser", "resize", "390", "844"]);
    expect(rResize.code).toBe(0);
    expect(rResize.stdout).toContain("390x844");

    const rCapture = await runCli(["browser", "capture"]);
    expect(rCapture.code).toBe(0);
    expect(rCapture.stdout).toContain("attached directly to your context");

    // Paths resolve against the agent's shell, not the daemon's or desktop's folder.
    const shellDir = join(root, "agent-shell");
    await mkdir(shellDir, { recursive: true });
    const rOut = await runCli(["browser", "capture", "--out", "./2048_game.png"], undefined, shellDir);
    expect(rOut.code).toBe(0);
    expect(seenCommands.at(-1)?.params?.outPath).toBe(join(shellDir, "2048_game.png"));
    expect((await stat(join(shellDir, "2048_game.png"))).isFile()).toBe(true);
    const rOutEq = await runCli(["browser", "capture", "--out=shots/a.png"], undefined, shellDir);
    expect(rOutEq.code).toBe(0);
    expect(seenCommands.at(-1)?.params?.outPath).toBe(join(shellDir, "shots", "a.png"));

    // `open` is what models guess for `new`; a local file opens as a file:// URL.
    await writeFile(join(shellDir, "index.html"), "<h1>hi</h1>");
    const rOpen = await runCli(["browser", "open", "index.html"], undefined, shellDir);
    expect(rOpen.code).toBe(0);
    expect(seenCommands.at(-1)?.action).toBe("new");
    expect(seenCommands.at(-1)?.params?.url).toBe(pathToFileURL(join(shellDir, "index.html")).href);
    const rGoto = await runCli(["browser", "goto", "./missing.html"], undefined, shellDir);
    expect(rGoto.code).toBe(0);
    expect(seenCommands.at(-1)?.action).toBe("page");
    expect(seenCommands.at(-1)?.params?.url).toBe(pathToFileURL(join(shellDir, "missing.html")).href);
    const rWeb = await runCli(["browser", "page", "example.com"], undefined, shellDir);
    expect(rWeb.code).toBe(0);
    expect(seenCommands.at(-1)?.params?.url).toBe("example.com");

    // `--url` is a flag, not the target; a flag nobody knows is an error, not a web search.
    for (const [args, action, url] of [
      [["browser", "open", "--url", "https://x.test/a"], "new", "https://x.test/a"],
      [["browser", "new", "--url=https://x.test/b"], "new", "https://x.test/b"],
      [["browser", "goto", "--url", "https://x.test/c"], "page", "https://x.test/c"],
      [["browser", "navigate", "--url=https://x.test/d"], "page", "https://x.test/d"],
      [["browser", "page", "--url", "https://x.test/e", "--reload"], "page", "https://x.test/e"],
      [["browser", "new", "--title", "T", "--url", "https://x.test/f"], "new", "https://x.test/f"],
    ] as const) {
      const r = await runCli([...args]);
      expect(r.code).toBe(0);
      expect(seenCommands.at(-1)?.action).toBe(action);
      expect(seenCommands.at(-1)?.params?.url).toBe(url);
    }
    const beforeFlags = seenCommands.length;
    for (const args of [
      ["browser", "open", "--bogus"],
      ["browser", "new", "https://x.test", "--nope=1"],
      ["browser", "goto", "-z"],
      ["browser", "page", "--ur", "https://x.test"],
      ["browser", "open", "--url"],
      ["browser", "page", "--url="],
    ]) {
      const r = await runCli(args);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/Unknown option|Missing value for --url/);
    }
    expect(seenCommands.length).toBe(beforeFlags);

    // Tab listing is `tc tab list`, which models also try as `tc browser list|tabs`.
    const tabListDirect = await runCli(["tab", "list"]);
    for (const alias of ["list", "tabs"]) {
      const r = await runCli(["browser", alias]);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(tabListDirect.stdout);
      expect(seenCommands.at(-1)).toMatchObject({ type: "tab.command", action: "list" });
    }
    const rUnknown = await runCli(["browser", "frobnicate"]);
    expect(rUnknown.code).not.toBe(0);
    expect(rUnknown.stderr).toContain("Unknown browser subcommand: frobnicate");
    expect(rUnknown.stderr).toContain("tc tab list");

    // The daemon refuses a relative path from any other caller rather than resolve it against its own folder.
    const sent = seenCommands.length;
    const relCapture = await engine.runBrowserCommand({ sessionId: session.id, action: "capture", params: { outPath: "./x.png" } });
    expect(relCapture.isError).toBe(true);
    expect(relCapture.output).toContain("must be absolute");
    const relTab = await engine.runTabCommand({ sessionId: session.id, action: "open", path: "notes.md" });
    expect(relTab.isError).toBe(true);
    expect(seenCommands.length).toBe(sent);

    const rTabList = await runCli(["tab", "list"]);
    expect(rTabList.code).toBe(0);
    const rTabFocus = await runCli(["tab", "focus", browserTabId]);
    expect(rTabFocus.code).toBe(0);
    const rTabClose = await runCli(["tab", "close", browserTabId]);
    expect(rTabClose.code).toBe(0);

    // Browser should be removed from persisted session detail after close
    const detail = await engine.getSession(session.id);
    expect(detail?.browsers.length).toBe(0);

    ws.close();
  });
});
