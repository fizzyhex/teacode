import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseBrowserBackend } from "../browser/backend.ts";
import { agentBrowserMissingText, findAgentBrowser } from "../browser/agent-browser.ts";
import {
  dialogReply,
  digest,
  execOutput,
  inputSummary,
  keysBeforeClick,
  normalizeUrl,
  parseChord,
  planInput,
  RefTable,
  renderSnapshot,
  splitAtRefs,
  DEFAULT_POINTER,
  type Probe,
} from "../browser/agent-text.ts";
import { AgentBrowserMissing, HeadlessBrowsers, isHeadlessTabId, type HeadlessChange } from "../browser/headless.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";
import { FakeChrome, formTree } from "./support/fake-chrome.ts";
import { TestClient } from "./support/rpc-client.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => {});
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "teacode-headless-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function hub(chrome = new FakeChrome(), idleMs?: number) {
  const browsers = new HeadlessBrowsers({ launcher: chrome.launcher(), idleMs });
  cleanup.push(() => browsers.closeAll());
  const changes: HeadlessChange[] = [];
  browsers.onChange((c) => changes.push(c));
  return { chrome, browsers, changes };
}

const probe = (over: Partial<Probe> = {}): Probe => ({ doc: "d1", n: 1, url: "https://x.test/", focus: "body", hasFocus: true, canvas: false, ...over });

describe("backend selection", () => {
  const base = { action: "page", desktopAvailable: true, headlessOpen: false, desktopTabs: 1 };
  test("Discord sessions always get the headless browser", () => {
    expect(chooseBrowserBackend({ ...base, surface: "discord" })).toBe("headless");
    expect(chooseBrowserBackend({ ...base, surface: "discord", action: "new" })).toBe("headless");
  });
  test("no desktop client that can run browser commands: headless", () => {
    expect(chooseBrowserBackend({ ...base, desktopAvailable: false })).toBe("headless");
  });
  test("a desktop is there: the desktop's tabs, as before", () => {
    expect(chooseBrowserBackend(base)).toBe("desktop");
    expect(chooseBrowserBackend({ ...base, action: "new", headlessOpen: true })).toBe("desktop");
    expect(chooseBrowserBackend({ ...base, tabId: "s:browser:b-0001" })).toBe("desktop");
  });
  test("a headless tab named, or the only open tab being headless, stays headless", () => {
    expect(chooseBrowserBackend({ ...base, tabId: "s:browser:h-2" })).toBe("headless");
    expect(chooseBrowserBackend({ ...base, headlessOpen: true, desktopTabs: 0 })).toBe("headless");
    expect(chooseBrowserBackend({ ...base, headlessOpen: true, desktopTabs: 1 })).toBe("desktop");
    expect(isHeadlessTabId("abc:browser:h-12")).toBe(true);
    expect(isHeadlessTabId("abc:browser:b-0001")).toBe(false);
  });
});

describe("the wording, ported from the desktop's browser_agent.rs", () => {
  test("the digest names focus, change and a new URL", () => {
    const before = probe();
    expect(digest(before, probe({ n: 3, focus: "input#email", field: 'value "a"', url: "https://x.test/next" }), false, [])).toBe(
      'focus: input#email value "a" | page changed | url: https://x.test/next',
    );
    expect(digest(before, probe({ doc: "d2" }), false, [])).toBe("focus: body | new page loaded");
    expect(digest(before, probe({ n: 2 }), true, [])).toBe("focus: body | page changed (still changing)");
    expect(digest(before, probe({ canvas: true }), false, [])).toBe("focus: body | no DOM change (canvas not checked)");
    expect(digest(before, probe({ hasFocus: false, frame: "https://ads.test/", focus: "iframe (other site: ads.test)" }), false, ["n1"])).toBe(
      "focus: iframe (other site: ads.test), keys go into that frame (page not focused) | no DOM change | n1",
    );
    expect(digest(before, null, false, [])).toBe("page is loading; check it again in a moment");
    expect(digest(probe({ field: 'value ""' }), probe({ field: 'value "x"' }), false, [])).toBe('focus: body value "x" | field changed');
  });

  test("a snapshot is a compact outline with refs that stay stable within a document", () => {
    const refs = new RefTable();
    refs.useDoc("d1");
    const out = renderSnapshot(formTree(), null, refs);
    expect(out).toBe('[e1] heading "Welcome" level=1\n[e2] textbox "Email" value="a@b.c"\n[e3] button "Go"');
    expect(renderSnapshot(formTree(), null, refs)).toBe(out);
    expect(refs.nodeFor("e3", "d1")).toBe(5);
    expect(() => refs.nodeFor("e3", "d2")).toThrow("Ref e3 is from before the page changed");
    expect(() => refs.nodeFor("x1", "d1")).toThrow('"x1" is not a ref');
    expect(() => new RefTable().nodeFor("e1", "d1")).toThrow("No snapshot refs yet");
  });

  test("input plans real mouse and key events, and reads back like the desktop's", () => {
    const { steps, end, count } = planInput([{ kind: "click", x: 120, y: 45, button: "left" }], DEFAULT_POINTER);
    expect(count).toBe(1);
    expect(steps.filter((s) => "cdp" in s).map((s) => ("cdp" in s ? s.params.type : ""))).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(inputSummary(count, end)).toBe("Executed 1 input action at (120, 45)");
    const two = planInput([{ kind: "click", x: 10, y: 10 }, { kind: "click" }], DEFAULT_POINTER).steps;
    expect(two.flatMap((s) => ("cdp" in s && s.params.type === "mousePressed" ? [s.params.clickCount] : []))).toEqual([1, 2]);
    expect(parseChord("Ctrl+Shift+A")).toEqual({ modifiers: 10, key: { key: "A", code: "KeyA", vk: 65, text: "A" } });
    expect(keysBeforeClick([{ kind: "key", key: "a" }, { kind: "click" }])).toBe(true);
    expect(splitAtRefs([{ kind: "type" }, { kind: "click", ref: "e1" }, { kind: "key" }]).map((p) => p.length)).toEqual([1, 2]);
  });

  test("exec, dialogs and the address bar read as on the desktop", () => {
    expect(execOutput({ ok: true, value: "42", console: ["[console.log] hi"], pending: 1 })).toBe(
      "[console.log] hi\n=> 42\nNote: the script left 1 timer running in the page, so it keeps acting after this call. Stop it with `tc browser exec --stop` (or reload the page).",
    );
    expect(() => execOutput({ ok: false, error: "boom", console: [] })).toThrow("boom");
    expect(dialogReply({ type: "confirm", message: "Start over?" }).note).toBe('[dialog] confirm "Start over?": teacode answered OK');
    expect(dialogReply({ type: "prompt", message: "Name", defaultPrompt: "Ann" })).toEqual({
      reply: { accept: true, promptText: "Ann" },
      note: '[dialog] prompt "Name": teacode answered "Ann"',
    });
    expect(normalizeUrl("example.com")).toBe("https://example.com");
    expect(normalizeUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeUrl("cute cats")).toBe("https://duckduckgo.com/?q=cute+cats");
  });
});

describe("the headless browser", () => {
  test("new, snapshot, input, exec, page, capture, resize and logs, worded as the desktop's", async () => {
    const { chrome, browsers, changes } = hub();
    const dir = await tempDir();
    const opened = await browsers.run("s1", "new", undefined, { url: "https://example.com/" });
    expect(opened.ok).toBe(true);
    expect(opened.result).toMatchObject({ id: "h-1", tabId: "s1:browser:h-1", url: "https://example.com/", title: "Example Domain" });
    expect(opened.result!.output).toBe("Opened browser tab s1:browser:h-1 (https://example.com/)");
    expect(changes.map((c) => c.kind)).toEqual(["opened", "action"]);
    expect(browsers.hasOpenTab("s1")).toBe(true);
    // The guards went in before the page ran: no print, the pointer-lock shim, WebRTC, autoconsent.
    const scripts = chrome.calls("Page.addScriptToEvaluateOnNewDocument").map((c) => String(c.params.source));
    expect(scripts.some((s) => s.includes("__tcNoPrint"))).toBe(true);
    expect(scripts.some((s) => s.includes("RTCPeerConnection"))).toBe(true);
    expect(scripts.some((s) => s.includes("requestPointerLock"))).toBe(true);
    expect(scripts.some((s) => s.includes("autoconsent"))).toBe(true);
    expect(chrome.calls("Emulation.setFocusEmulationEnabled")).toHaveLength(1);

    const snap = await browsers.run("s1", "snapshot", undefined, {});
    expect(snap.result!.output).toBe('"Sign in" https://example.com/\n[e1] heading "Welcome" level=1\n[e2] textbox "Email" value="a@b.c"\n[e3] button "Go"');

    chrome.dialogOnClick = { type: "alert", message: "Saved" };
    const input = await browsers.run("s1", "input", undefined, { actions: [{ kind: "click", ref: "e3", button: "left" }] });
    expect(input.result!.output).toBe('Executed 1 input action at (120, 45)\nfocus: button "Go" | page changed | [dialog] alert "Saved": teacode closed it');
    expect(chrome.calls("Page.handleJavaScriptDialog")[0]!.params).toEqual({ accept: true });
    const pressed = chrome.calls("Input.dispatchMouseEvent").find((c) => c.params.type === "mousePressed")!;
    expect(pressed.params).toMatchObject({ x: 120, y: 45, button: "left", clickCount: 1 });

    const typed = await browsers.run("s1", "input", undefined, { actions: [{ kind: "type", text: "hi" }] });
    expect(typed.result!.output).toBe('Executed 1 input action at (120, 45)\nfocus: input#email value "hi" | page changed');

    const moved = await browsers.run("s1", "move", undefined, { selector: "#go" });
    expect(String(moved.result!.output).split("\n")[0]).toBe("Moved agent cursor to (300, 200)");

    const exec = await browsers.run("s1", "exec", undefined, { code: "1 + 1" });
    // The page logged a 404 on load: exec mentions it, as the desktop's does.
    expect(exec.result!.output).toBe("=> 2\n[1 console/network error(s)]");
    expect(chrome.calls("Runtime.evaluate").some((c) => c.params.replMode === true)).toBe(true);
    const stopped = await browsers.run("s1", "exec", undefined, { stop: true });
    expect(stopped.result!.output).toBe("Stopped 3 timers left by earlier exec calls.");

    const page = await browsers.run("s1", "page", undefined, { url: "example.com/two" });
    expect(page.result!.output).toBe("Loaded | Example Domain | https://example.com/two | 1280x800 | 2 error(s)");
    const bad = await browsers.run("s1", "page", undefined, { url: "https://no-such-host.test/" });
    expect(bad).toEqual({ ok: false, error: "Could not load https://no-such-host.test/: ERR_NAME_NOT_RESOLVED" });

    const out = join(dir, "shot.png");
    const shot = await browsers.run("s1", "capture", undefined, { outPath: out, grid: true });
    expect(shot.result).toMatchObject({ path: out, mediaKind: "image", mimeType: "image/png", tabId: "s1:browser:h-1" });
    expect(shot.result!.output).toBe(`Captured screenshot of s1:browser:h-1 -> ${out}`);
    expect(String(await readFile(out))).toMatch(/^png-frame-/);

    const resized = await browsers.run("s1", "resize", undefined, { width: 390, height: 844 });
    expect(resized.result!.output).toBe("Browser viewport resized to 390x844");
    expect(chrome.calls("Emulation.setDeviceMetricsOverride").at(-1)!.params).toMatchObject({ width: 390, height: 844 });

    const logs = await browsers.run("s1", "logs", undefined, { errorsOnly: true });
    expect(String(logs.result!.output)).toMatch(/^\[\d\d:\d\d:\d\d\.\d{3} network\] GET https:\/\/example\.com\/missing\.js -> 404$/m);
    expect(String(logs.result!.output)).not.toContain("hello from the page");
    await browsers.run("s1", "logs", undefined, { clear: true });
    expect((await browsers.run("s1", "logs", undefined, {})).result!.output).toBe("(no browser logs)");
  });

  test("a second tab, and -t picks a tab by its Tab ID", async () => {
    const { browsers } = hub();
    await browsers.run("s1", "new", undefined, { url: "https://example.com/" });
    const second = await browsers.run("s1", "new", undefined, { url: "https://other.test/" });
    expect(second.result!.tabId).toBe("s1:browser:h-2");
    const first = await browsers.run("s1", "page", "s1:browser:h-1", { history: "reload" });
    expect(String(first.result!.output)).toContain("https://example.com/");
    expect(await browsers.run("s1", "logs", "s1:browser:h-9", {})).toEqual({ ok: false, error: "No open browser tab s1:browser:h-9. Run `tc browser new` first." });
  });

  test("before any `new` there's no tab, and nothing is launched", async () => {
    const { chrome, browsers } = hub();
    expect(await browsers.run("s1", "snapshot", undefined, {})).toEqual({ ok: false, error: "No open browser tab found. Run `tc browser new` first." });
    expect(chrome.launches).toBe(0);
  });

  test("closing: on request, after the idle time, and when the browser dies", async () => {
    const { chrome, browsers, changes } = hub(new FakeChrome(), 150);
    await browsers.run("s1", "new", undefined, {});
    await browsers.close("s1");
    expect(chrome.closes).toBe(1);
    expect(browsers.hasOpenTab("s1")).toBe(false);
    expect(changes.at(-1)).toEqual({ sessionId: "s1", kind: "closed" });

    await browsers.run("s2", "new", undefined, {});
    await Bun.sleep(400);
    expect(chrome.closes).toBe(2);
    expect(browsers.hasOpenTab("s2")).toBe(false);

    await browsers.run("s3", "new", undefined, {});
    chrome.crash();
    expect(browsers.hasOpenTab("s3")).toBe(false);
    expect(changes.at(-1)).toEqual({ sessionId: "s3", kind: "closed" });
    const after = await browsers.run("s3", "snapshot", undefined, {});
    expect(after.ok).toBe(false);
    // `new` starts it again.
    expect((await browsers.run("s3", "new", undefined, {})).ok).toBe(true);
  });

  test("without agent-browser, the command says plainly how to get it", async () => {
    const browsers = new HeadlessBrowsers({
      launcher: async () => {
        throw new AgentBrowserMissing("agent-browser is not installed");
      },
    });
    const res = await browsers.run("s1", "new", undefined, { url: "https://example.com/" });
    expect(res).toEqual({ ok: false, error: agentBrowserMissingText(false) });
    expect(res.error).toContain("npm install -g agent-browser");
    expect(agentBrowserMissingText(true)).toContain("teacode desktop app");
    // Not found where it isn't (an empty PATH and home).
    expect(await findAgentBrowser(await tempDir(), undefined, "")).toBeUndefined();
  });
});

describe("tc browser through the engine", () => {
  async function engineWith(chrome: FakeChrome) {
    const root = await tempDir();
    const browsers = new HeadlessBrowsers({ launcher: chrome.launcher() });
    const engine = new SessionEngine({
      store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
      registry: new ModelRegistry({ enableAgyProbe: false }),
      headless: browsers,
    });
    cleanup.push(() => engine.shutdown());
    return { root, engine, browsers };
  }

  test("a Discord session's commands go to the headless browser, and deleting the session closes it", async () => {
    const chrome = new FakeChrome();
    const { engine, browsers } = await engineWith(chrome);
    const session = await engine.createSession({ title: "Discord" });
    await engine.store.saveMeta({ ...(await engine.store.loadMeta(session.id))!, surface: "discord" });
    const res = await engine.runBrowserCommand({ sessionId: session.id, action: "new", params: { url: "https://example.com/" } });
    expect(res).toMatchObject({ ok: true, output: `Opened browser tab ${session.id}:browser:h-1 (https://example.com/)` });
    // Headless tabs aren't the desktop's: nothing is persisted for it to show.
    expect((await engine.store.loadMeta(session.id))?.browsers ?? []).toHaveLength(0);
    const snap = await engine.runBrowserCommand({ sessionId: session.id, action: "snapshot" });
    expect(snap.output).toContain('[e3] button "Go"');
    // A capture lands in the session's tmp folder and is attached like the desktop's.
    const cap = await engine.runBrowserCommand({ sessionId: session.id, action: "capture" });
    expect(cap.ok).toBe(true);
    expect(cap.output).toMatch(/^Captured screenshot of .*:browser:h-1 -> .*browser-[0-9a-f]{8}\.png/);
    await engine.deleteSession(session.id);
    expect(chrome.closes).toBe(1);
    expect(browsers.hasOpenTab(session.id)).toBe(false);
  });

  test("sandboxed sessions are still refused", async () => {
    const { engine } = await engineWith(new FakeChrome());
    const session = await engine.createSession({ title: "Sandboxed" });
    await engine.store.saveMeta({ ...(await engine.store.loadMeta(session.id))!, surface: "discord" });
    const res = await engine.runBrowserCommand({ sessionId: session.id, action: "new", sandboxed: true });
    expect(res.output).toBe("The browser isn't available in a sandboxed session; use web fetch instead.");
  });

  test("with a daemon but no desktop connected, an ordinary session gets the headless browser; with one, the desktop", async () => {
    const chrome = new FakeChrome();
    const { root, engine } = await engineWith(chrome);
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
    const url = server.start().url;
    cleanup.push(() => server.stop());
    const session = await engine.createSession({ title: "Plain" });
    const headless = await engine.runBrowserCommand({ sessionId: session.id, action: "new", params: { url: "https://example.com/" } });
    expect(headless.output).toBe(`Opened browser tab ${session.id}:browser:h-1 (https://example.com/)`);

    const desk = await TestClient.connect(url, server.access.getOwnerToken(), { capabilities: ["browser"] });
    cleanup.push(async () => desk.close());
    desk.onEvent = (e) => {
      if (e.type === "browser.command") void desk.call("browser.commandResult", { requestId: e.requestId, ok: true, result: { output: `desktop ${e.action}` } });
    };
    // The open headless tab keeps the session's commands while it has no desktop tab…
    expect((await engine.runBrowserCommand({ sessionId: session.id, action: "logs" })).output).toContain("hello from the page");
    // …and a new tab is the desktop's.
    expect((await engine.runBrowserCommand({ sessionId: session.id, action: "new" })).output).toBe("desktop new");
  });
});
