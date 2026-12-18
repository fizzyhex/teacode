// `tc browser` in a headless Chrome the daemon runs itself, for sessions the
// desktop app can't serve: a Discord session (`meta.surface === "discord"`),
// or any unsandboxed session while no desktop client is connected. One browser
// per session (agent-browser launches it; teacode drives it over the DevTools
// protocol), closed when the session is deleted, after IDLE_MS without a
// command, and when the daemon stops.
//
// The verbs, their results and the digest after `input`/`move` are the desktop
// path's (agent-text.ts ports its wording), so a model's instructions hold for
// either. Ported from teapilot's web/page/browser.ts and session.ts: tabs share
// one browser context; new tabs and site popups are paused until the guards are
// in (page-guards.ts, no print, dialogs answered, autoconsent), and so are
// their out-of-process frames. teapilot's PageHost proxy is left out: it
// enforced an address policy for sandboxed pages, and these sessions aren't
// sandboxed (sandboxed ones have no browser at all).

import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
// The autoconsent bundle the desktop's tabs load (assets/autoconsent): embedded, so the compiled daemon has it too.
// @ts-ignore -- a bundled .js asset, imported for its path.
import autoconsentPath from "../../../../crates/teacode-ui/assets/autoconsent/autoconsent.js" with { type: "file" };
import {
  agentBrowserConfig,
  agentBrowserEnvironment,
  agentBrowserJson,
  agentBrowserMissingText,
  browserLaunchArgs,
  locateAgentBrowser,
  managedDirectory,
  type Runner,
} from "./agent-browser.ts";
import {
  capturedText,
  capturedVideoText,
  coveredNote,
  DEFAULT_POINTER,
  dialogReply,
  digest,
  EXEC_DEFAULT_MS,
  EXEC_FINISH_FN,
  EXEC_MAX_MS,
  EXEC_STOP_ALL_JS,
  execBegunExpression,
  execCancelExpression,
  exceptionText,
  execExpression,
  execFinishExpression,
  execInstallExpression,
  execOutput,
  execReplScript,
  execStopMessage,
  execTimeoutMessage,
  FOCUS_PAGE_JS,
  formatLogLines,
  GRID_OFF_JS,
  GRID_ON_JS,
  hasClick,
  inputSummary,
  keysBeforeClick,
  loadedText,
  LOCATE_REF_FN,
  locateSelectorExpression,
  looksLikeObject,
  moveSummary,
  mouseMoved,
  networkLogText,
  NO_PRINT_JS,
  normalizeUrl,
  openedText,
  planInput,
  PROBE_JS,
  RefTable,
  refPoint,
  remoteLiteral,
  renderSnapshot,
  resizedText,
  snapshotHead,
  snapshotTitle,
  splitAtRefs,
  withDialogNotes,
  withErrorCount,
  type AgentPointer,
  type AxNode,
  type ExecValue,
  type InputAction,
  type LogEntry,
  type Probe,
  type RefTarget,
  type Step,
} from "./agent-text.ts";
import { Cdp, CdpTimeout } from "./cdp.ts";
import { noticeText, POINTER_LOCK_SHIM_JS, WEBRTC_GUARD_JS } from "./page-guards.ts";

/** A browser closes after this long without a command. */
export const IDLE_MS = 15 * 60_000;
const LOAD_TIMEOUT_MS = 15_000;
const MAX_LOG_ENTRIES = 200;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

export type BrowserAction = "new" | "page" | "exec" | "move" | "input" | "capture" | "resize" | "logs" | "snapshot";

/** A verb's answer, shaped as the desktop's `browser.commandResult`. */
export interface BrowserOutcome {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

/** A running browser: its DevTools connection and the tab it opened with. */
export interface HeadlessLaunch {
  cdp: Cdp;
  targetId: string;
  /** Renews the launcher's own lease on the browser (agent-browser's idle timer). */
  heartbeat?(): Promise<unknown>;
  close(): Promise<void>;
}
export type HeadlessLauncher = (sessionId: string) => Promise<HeadlessLaunch>;

/** agent-browser isn't installed: the command says how to get it. */
export class AgentBrowserMissing extends Error {}

/** A headless tab's Tab ID: `<session>:browser:h-<n>` (desktop tabs are `…:browser:b-<n>`). */
export const isHeadlessTabId = (tabId: string | undefined): boolean => Boolean(tabId && /(^|:browser:)h-\d+$/.test(tabId.trim()));

let autoconsent: Promise<string> | undefined;
/** The autoconsent bundle's source (read once; empty if it can't be). */
function autoconsentSource(): Promise<string> {
  autoconsent ??= Bun.file(autoconsentPath as string)
    .text()
    .catch(() => "");
  return autoconsent;
}

/** Launches through agent-browser: its session per teacode session, in teacode's own namespace. */
export function agentBrowserLauncher(opts: { home: string; idleMs?: number; run?: Runner; locate?: () => Promise<string | undefined> }): HeadlessLauncher {
  return async (sessionId) => {
    const bin = await (opts.locate ?? (() => locateAgentBrowser(opts.home)))();
    if (!bin) throw new AgentBrowserMissing("agent-browser is not installed");
    const config = await agentBrowserConfig(opts.home);
    const name = `tc-${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 60);
    const env: NodeJS.ProcessEnv = {
      ...agentBrowserEnvironment(),
      AGENT_BROWSER_ARGS: browserLaunchArgs.join(","),
      // teacode closes it first (IDLE_MS); this is the backstop should the daemon die.
      AGENT_BROWSER_IDLE_TIMEOUT_MS: String((opts.idleMs ?? IDLE_MS) + 10 * 60_000),
      // teacode answers dialogs itself, with a note for the agent (dialogReply).
      AGENT_BROWSER_NO_AUTO_DIALOG: "1",
      AGENT_BROWSER_NO_WEBMCP: "1",
    };
    const agent = <T = Record<string, unknown>>(args: string[], timeoutMs: number) =>
      agentBrowserJson<T>(bin, [...args, "--session", name, "--namespace", "teacode", "--config", config], {
        cwd: managedDirectory(opts.home),
        env,
        timeoutMs,
        run: opts.run,
      });
    const opened = await agent<{ targetId?: string }>(["open", "about:blank"], 60_000);
    try {
      const { cdpUrl } = await agent<{ cdpUrl?: string }>(["get", "cdp-url"], 15_000);
      if (!opened.targetId || !cdpUrl) throw new Error("agent-browser did not report its tab");
      const cdp = await Cdp.connect(cdpUrl);
      return {
        cdp,
        targetId: opened.targetId,
        heartbeat: () => agent(["get", "cdp-url"], 5_000),
        close: async () => {
          cdp.close();
          await agent(["close"], 15_000).catch(() => undefined);
        },
      };
    } catch (error) {
      await agent(["close"], 15_000).catch(() => undefined);
      throw error;
    }
  };
}

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  browserContextId?: string;
  openerId?: string;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One tab: its sessions (the page's and its frames'), what it logged, and the agent's input state. */
class Tab {
  readonly sessions = new Set<string>();
  url = "about:blank";
  viewport = { ...DEFAULT_VIEWPORT };
  pointer: AgentPointer = { ...DEFAULT_POINTER };
  readonly refs = new RefTable();
  logs: LogEntry[] = [];
  errors = 0;
  dialogNotes: string[] = [];
  /** The cross-origin iframe (its `src`) that the agent's own click put focus in. */
  frameFocusByAgent: string | null = null;
  readonly requests = new Map<string, { url: string; method: string }>();
  readonly loading = new Set<string>();
  readonly loaded = new Set<() => void>();
  mainFrame?: string;
  /** Nothing was ever loaded in it (the browser's first tab, until `new` takes it). */
  fresh = true;
  closed = false;

  constructor(
    readonly id: string,
    readonly tabId: string,
    readonly targetId: string,
    readonly page: string,
  ) {
    this.sessions.add(page);
  }

  log(kind: LogEntry["kind"], text: string): void {
    if (kind === "error" || kind === "network") this.errors++;
    if (this.logs.length >= MAX_LOG_ENTRIES) this.logs.shift();
    this.logs.push({ kind, text, atMs: Date.now() });
  }

  takeDialogNotes(): string[] {
    return this.dialogNotes.splice(0);
  }
}

type Ran = { kind: "done"; out: string } | { kind: "failed"; error: string } | { kind: "notCompiled"; error: string } | { kind: "outOfTime" };

let runSeq = 1;

/** One session's browser, its tabs and its command queue. */
class SessionBrowser {
  private launched?: HeadlessLaunch;
  private context?: string;
  private readonly tabs = new Map<string, { tab: Tab; ready: Promise<void> }>();
  private bySession = new Map<string, Tab>();
  private current?: Tab;
  private next = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private heartbeat?: ReturnType<typeof setInterval>;
  private offs: (() => void)[] = [];
  private starting?: Promise<void>;
  stopped = false;

  constructor(
    private readonly sessionId: string,
    private readonly launcher: HeadlessLauncher,
    private readonly changed: () => void,
  ) {}

  get hasOpenTab(): boolean {
    return [...this.tabs.values()].some(({ tab }) => !tab.closed);
  }

  /** The tab commands without `-t` go to. */
  get currentTab(): Tab | undefined {
    if (this.current && !this.current.closed) return this.current;
    return [...this.tabs.values()].map(({ tab }) => tab).findLast((t) => !t.closed);
  }

  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private get cdp(): Cdp {
    const cdp = this.launched?.cdp;
    if (!cdp?.open) throw new Error("The browser closed");
    return cdp;
  }

  /** Starts the browser, or reuses the running one. */
  async ensure(): Promise<void> {
    if (this.launched?.cdp.open) return;
    this.starting ??= this.start().finally(() => (this.starting = undefined));
    await this.starting;
  }

  private async start(): Promise<void> {
    await this.shutdown();
    this.stopped = false;
    const launched = await this.launcher(this.sessionId);
    this.launched = launched;
    try {
      const cdp = launched.cdp;
      const { targetInfo } = await cdp.send<{ targetInfo: TargetInfo }>("Target.getTargetInfo", { targetId: launched.targetId });
      this.context = targetInfo.browserContextId;
      this.listen(cdp, launched.targetId);
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      // New tabs, site popups included, wait until the guards the first tab gets are in.
      await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }, { exclude: true }] });
      const first = await this.attached(launched.targetId);
      this.current = first;
      if (launched.heartbeat) {
        this.heartbeat = setInterval(() => {
          if (cdp.open) void launched.heartbeat!().catch(() => undefined);
        }, 5 * 60_000);
        (this.heartbeat as { unref?: () => void }).unref?.();
      }
    } catch (error) {
      await this.shutdown();
      throw error;
    }
  }

  private listen(cdp: Cdp, firstTarget: string): void {
    const on = (method: string, fn: (params: Record<string, unknown>, sessionId?: string) => void) => this.offs.push(cdp.on(method, fn));
    const tabOf = (sessionId?: string) => (sessionId ? this.bySession.get(sessionId) : undefined);
    on("Target.attachedToTarget", (params, parent) => {
      const { targetInfo: info, sessionId, waitingForDebugger } = params as unknown as { targetInfo: TargetInfo; sessionId: string; waitingForDebugger: boolean };
      if (parent) {
        // A frame or worker of one of our tabs: the same guards, then it runs.
        const tab = tabOf(parent);
        if (tab) void this.prepare(tab, sessionId, false, waitingForDebugger);
        else if (waitingForDebugger) void cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => undefined);
        return;
      }
      if (info.browserContextId !== this.context || (!waitingForDebugger && info.targetId !== firstTarget)) {
        if (waitingForDebugger) void cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => undefined);
        void cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
        return;
      }
      const id = `h-${++this.next}`;
      const tab = new Tab(id, `${this.sessionId}:browser:${id}`, info.targetId, sessionId);
      tab.url = info.url || "about:blank";
      this.bySession.set(sessionId, tab);
      const opener = info.openerId ? this.tabs.get(info.openerId)?.tab : undefined;
      if (opener) {
        tab.viewport = { ...opener.viewport };
        tab.fresh = false;
        // A site's popup becomes the tab commands go to; the opener's next result says so.
        opener.dialogNotes.push(`the page opened a new tab ${tab.tabId}; commands without -t now go to it`);
        this.current = tab;
      }
      const ready = this.prepare(tab, sessionId, true, waitingForDebugger);
      this.tabs.set(info.targetId, { tab, ready });
      void ready.catch(() => cdp.send("Target.closeTarget", { targetId: info.targetId }).catch(() => undefined));
      void ready.then(() => this.changed(), () => undefined);
    });
    on("Target.detachedFromTarget", (params) => {
      const sessionId = String(params.sessionId);
      const tab = this.bySession.get(sessionId);
      this.bySession.delete(sessionId);
      if (!tab) return;
      tab.sessions.delete(sessionId);
      if (sessionId === tab.page) this.forget(tab);
    });
    on("Target.targetDestroyed", (params) => {
      const entry = this.tabs.get(String(params.targetId));
      if (entry) this.forget(entry.tab);
    });
    on("Runtime.consoleAPICalled", (params, sessionId) => {
      const tab = tabOf(sessionId);
      if (!tab) return;
      const { type, args } = params as { type: string; args: { value?: unknown; description?: string; unserializableValue?: string; type: string }[] };
      const text = (args ?? [])
        .map((a) => (a.type === "string" ? String(a.value) : a.value !== undefined ? JSON.stringify(a.value) : (a.unserializableValue ?? a.description ?? a.type)))
        .join(" ");
      const clipped = text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
      tab.log(type === "error" || type === "assert" ? "error" : type === "warning" ? "warn" : "log", clipped);
    });
    on("Runtime.exceptionThrown", (params, sessionId) => {
      const tab = tabOf(sessionId);
      if (!tab) return;
      const details = (params as { exceptionDetails: { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } } }).exceptionDetails;
      const message = (details.exception?.description ?? details.text ?? "error").split("\n").slice(0, 3).join("\n");
      tab.log("error", details.url && !message.includes(details.url) ? `${message} (${details.url}:${(details.lineNumber ?? 0) + 1})` : message);
    });
    on("Network.requestWillBeSent", (params, sessionId) => {
      const tab = tabOf(sessionId);
      if (!tab) return;
      const { requestId, request } = params as { requestId: string; request: { url: string; method: string } };
      tab.requests.set(requestId, request);
      if (!request.url.startsWith("data:")) tab.loading.add(requestId);
      if (tab.requests.size > 2000) tab.requests.delete(tab.requests.keys().next().value!);
    });
    on("Network.responseReceived", (params, sessionId) => {
      const tab = tabOf(sessionId);
      if (!tab) return;
      const { requestId, response } = params as { requestId: string; response: { status: number; url: string } };
      const method = tab.requests.get(requestId)?.method ?? "GET";
      if (response.status >= 400 && !/\/favicon\.ico$/.test(response.url)) tab.log("network", networkLogText(method, response.url, response.status));
    });
    on("Network.loadingFinished", (params, sessionId) => tabOf(sessionId)?.loading.delete(String(params.requestId)));
    on("Network.loadingFailed", (params, sessionId) => {
      const tab = tabOf(sessionId);
      if (!tab) return;
      const { requestId, canceled } = params as { requestId: string; canceled?: boolean };
      tab.loading.delete(requestId);
      const request = tab.requests.get(requestId);
      if (!canceled && request) tab.log("network", networkLogText(request.method, request.url, 0));
    });
    on("Page.loadEventFired", (_params, sessionId) => {
      const tab = tabOf(sessionId);
      if (tab && sessionId === tab.page) for (const done of [...tab.loaded]) done();
    });
    on("Page.frameNavigated", (params, sessionId) => {
      const tab = tabOf(sessionId);
      const frame = (params as { frame: { id: string; parentId?: string; url: string } }).frame;
      if (tab && sessionId === tab.page && !frame.parentId) {
        tab.mainFrame = frame.id;
        tab.url = frame.url;
      }
    });
    on("Page.javascriptDialogOpening", (params, sessionId) => {
      const tab = tabOf(sessionId);
      if (!tab || !sessionId) return;
      // Nobody sits at a headless tab: every dialog is answered, and the agent told.
      const { reply, note } = dialogReply(params as { type?: string; message?: string; defaultPrompt?: string });
      tab.dialogNotes.push(note);
      void cdp.send("Page.handleJavaScriptDialog", reply, sessionId).catch(() => undefined);
    });
    on("Runtime.bindingCalled", (params, sessionId) => {
      const tab = tabOf(sessionId);
      const { name, payload } = params as { name: string; payload: string };
      if (!tab || name !== "__tcNotice") return;
      const text = noticeText(payload);
      if (text) tab.log("warn", text);
    });
    // The browser crashed or was closed from outside: its tabs are gone.
    this.offs.push(
      cdp.onClose(() => {
        if (this.stopped) return;
        for (const { tab } of this.tabs.values()) tab.closed = true;
        this.changed();
      }),
    );
  }

  private forget(tab: Tab): void {
    if (tab.closed && !this.tabs.has(tab.targetId)) return;
    tab.closed = true;
    for (const done of [...tab.loaded]) done();
    this.tabs.delete(tab.targetId);
    for (const s of tab.sessions) this.bySession.delete(s);
    if (this.current === tab) this.current = undefined;
    this.changed();
  }

  /** What every session of a tab (its frames' included) gets before the page's own scripts run. */
  private async prepare(tab: Tab, sessionId: string, main: boolean, waiting: boolean): Promise<void> {
    const cdp = this.cdp;
    tab.sessions.add(sessionId);
    this.bySession.set(sessionId, tab);
    const scripts = [NO_PRINT_JS, POINTER_LOCK_SHIM_JS];
    const consent = await autoconsentSource();
    if (consent) scripts.push(consent);
    const steps: Promise<unknown>[] = [
      cdp.send("Runtime.enable", {}, sessionId),
      cdp.send("Network.enable", {}, sessionId),
      cdp.send("Page.enable", {}, sessionId),
      cdp.send("Runtime.addBinding", { name: "__tcNotice" }, sessionId),
      ...scripts.map((source) => cdp.send("Page.addScriptToEvaluateOnNewDocument", { source, runImmediately: true }, sessionId)),
      cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page", exclude: true }, {}] }, sessionId),
    ];
    if (main) {
      // The page behaves as focused, as a shown tab would (Playwright does the same).
      steps.push(cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId), this.applyViewport(tab));
    }
    const guard = cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: WEBRTC_GUARD_JS, runImmediately: true }, sessionId);
    // Some popups have no renderer yet: their setup is queued before they resume.
    if (waiting) steps.push(cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId));
    await Promise.all([...steps.map((s) => s.catch(() => undefined)), main ? guard : guard.catch(() => undefined)]);
  }

  private applyViewport(tab: Tab): Promise<unknown> {
    const { width, height } = tab.viewport;
    return this.cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, tab.page);
  }

  private async attached(targetId: string): Promise<Tab> {
    const cdp = this.cdp;
    if (!this.tabs.has(targetId)) {
      // Target creation and auto-attach are separate messages.
      await new Promise<void>((resolve, reject) => {
        const off = cdp.on("Target.attachedToTarget", () => {
          if (!this.tabs.has(targetId)) return;
          clearTimeout(timer);
          off();
          resolve();
        });
        const timer = setTimeout(() => {
          off();
          reject(new Error("Chrome did not attach to the new tab"));
        }, 5000);
      });
    }
    const entry = this.tabs.get(targetId);
    if (!entry) throw new Error("the tab closed");
    await entry.ready;
    if (entry.tab.closed) throw new Error("the tab closed");
    return entry.tab;
  }

  private async newTab(): Promise<Tab> {
    const { targetId } = await this.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId: this.context });
    try {
      return await this.attached(targetId);
    } catch (error) {
      await this.cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
      throw error;
    }
  }

  /** The tab a command names (`-t`), else the current one. */
  private tabFor(tabId: string | undefined): Tab {
    const want = tabId?.trim();
    if (want) {
      const short = want.includes(":browser:") ? want.slice(want.lastIndexOf(":browser:") + ":browser:".length) : want;
      const found = [...this.tabs.values()].map(({ tab }) => tab).find((t) => !t.closed && (t.tabId === want || t.id === short));
      if (found) return found;
      throw new Error(`No open browser tab ${want}. Run \`tc browser new\` first.`);
    }
    const tab = this.currentTab;
    if (!tab) throw new Error("No open browser tab found. Run `tc browser new` first.");
    return tab;
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const off of this.offs.splice(0)) off();
    for (const { tab } of this.tabs.values()) tab.closed = true;
    this.tabs.clear();
    this.bySession.clear();
    this.current = undefined;
    const launched = this.launched;
    this.launched = undefined;
    if (launched) await launched.close().catch(() => undefined);
  }

  // --- page helpers ------------------------------------------------------------------

  private async evalValue(tab: Tab, expression: string, timeoutMs = 10_000): Promise<unknown> {
    const res = await this.cdp.send<{ result?: { value?: unknown }; exceptionDetails?: Parameters<typeof exceptionText>[0] }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      tab.page,
      timeoutMs,
    );
    if (res.exceptionDetails) throw new Error(exceptionText(res.exceptionDetails));
    return res.result?.value ?? null;
  }

  private async probe(tab: Tab): Promise<Probe | null> {
    try {
      const v = (await this.evalValue(tab, PROBE_JS, 3_000)) as Probe | null;
      return v && typeof v.doc === "string" ? v : null;
    } catch {
      return null;
    }
  }

  /** Waits for the page to settle: until the DOM count holds still, at most about half a second. */
  private async settle(tab: Tab): Promise<{ probe: Probe | null; changing: boolean }> {
    await delay(100);
    const start = Date.now();
    let last = await this.probe(tab);
    for (;;) {
      await delay(100);
      const now = await this.probe(tab);
      const quiet = Boolean(last && now && last.doc === now.doc && last.n === now.n);
      const changing = Boolean(last && now && last.doc === now.doc && last.n !== now.n);
      if (now) last = now;
      if (quiet) return { probe: last, changing: false };
      if (Date.now() - start >= 500) return { probe: last, changing };
    }
  }

  /** Before keys: focus a cross-origin iframe took without the agent's click goes back to the page. */
  private async guardKeyFocus(tab: Tab, before: Probe | null): Promise<{ probe: Probe | null; note: string | null }> {
    if (!before?.frame) return { probe: before, note: null };
    if (tab.frameFocusByAgent === before.frame) return { probe: before, note: null };
    try {
      await this.evalValue(tab, FOCUS_PAGE_JS);
    } catch {
      return { probe: before, note: null };
    }
    return { probe: (await this.probe(tab)) ?? before, note: `moved focus out of ${before.focus} to the page before the keys` };
  }

  private noteFrameFocus(tab: Tab, clicked: boolean, after: Probe | null): void {
    const frame = after?.frame ?? null;
    if (clicked || frame === null) tab.frameFocusByAgent = frame;
  }

  private async locateRef(tab: Tab, name: string, doc: string | undefined): Promise<RefTarget> {
    if (!doc) throw new Error("The page is still loading. Try again in a moment.");
    const node = tab.refs.nodeFor(name, doc);
    const gone = () => new Error(`${name} is no longer on the page (it was removed or redrawn). Run \`tc browser snapshot\` again.`);
    const resolved = await this.cdp.send<{ object?: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: node }, tab.page).catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (!objectId) throw gone();
    const res = await this.cdp
      .send<{ result?: { value?: RefTarget }; exceptionDetails?: Parameters<typeof exceptionText>[0] }>(
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration: LOCATE_REF_FN, returnByValue: true },
        tab.page,
      )
      .finally(() => this.cdp.send("Runtime.releaseObject", { objectId }, tab.page).catch(() => undefined));
    if (res.exceptionDetails) throw new Error(exceptionText(res.exceptionDetails));
    if (!res.result?.value) throw gone();
    return res.result.value;
  }

  private async runSteps(tab: Tab, steps: readonly Step[]): Promise<void> {
    for (const step of steps) {
      if ("sleep" in step) await delay(step.sleep);
      else await this.cdp.send(step.cdp, step.params, tab.page);
    }
  }

  /** Waits for a navigation's load event (at most LOAD_TIMEOUT_MS), then for requests to quiet down. */
  private async load(tab: Tab, start: () => Promise<string | undefined>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done!: () => void;
    const loaded = new Promise<void>((resolve) => {
      done = resolve;
      timer = setTimeout(resolve, LOAD_TIMEOUT_MS);
    });
    tab.loaded.add(done);
    tab.loading.clear();
    try {
      const error = await start();
      if (error) throw new Error(error);
      await loaded;
    } finally {
      clearTimeout(timer);
      tab.loaded.delete(done);
    }
    tab.fresh = false;
    // Requests quiet for 300 ms (at most 3 s), then two frames painted.
    const until = Date.now() + 3_000;
    let quiet = 0;
    while (Date.now() < until && quiet < 300) {
      await delay(50);
      quiet = tab.loading.size ? 0 : quiet + 50;
    }
    await this.cdp
      .send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", awaitPromise: true }, tab.page, 2_000)
      .catch(() => undefined);
  }

  private async navigate(tab: Tab, raw: string): Promise<void> {
    const url = normalizeUrl(raw);
    await this.load(tab, async () => {
      const res = await this.cdp.send<{ errorText?: string }>("Page.navigate", { url }, tab.page);
      return res.errorText ? `Could not load ${url}: ${res.errorText.replace(/^net::/, "")}` : undefined;
    });
  }

  private async history(tab: Tab, which: string): Promise<void> {
    await this.load(tab, async () => {
      if (which === "reload") {
        await this.cdp.send("Page.reload", {}, tab.page);
        return undefined;
      }
      const { currentIndex, entries } = await this.cdp.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory", {}, tab.page);
      const entry = entries[currentIndex + (which === "back" ? -1 : 1)];
      if (!entry) return `There is no page to go ${which} to.`;
      await this.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab.page);
      return undefined;
    });
  }

  async title(tab: Tab): Promise<string> {
    const t = await this.evalValue(tab, "document.title", 2_000).catch(() => "");
    return typeof t === "string" ? t.trim() : "";
  }

  private async tabFields(tab: Tab): Promise<Record<string, unknown>> {
    return { id: tab.id, tabId: tab.tabId, url: tab.url, title: (await this.title(tab)) || "Browser", width: tab.viewport.width, height: tab.viewport.height };
  }

  // --- exec ------------------------------------------------------------------------

  private async finishRun(tab: Tab, runId: string, ok: boolean, remote: { objectId?: string; type?: string; value?: unknown; unserializableValue?: string }): Promise<ExecValue | null> {
    const res = remote.objectId
      ? await this.cdp.send<{ result?: { value?: unknown }; exceptionDetails?: Parameters<typeof exceptionText>[0] }>(
          "Runtime.callFunctionOn",
          { objectId: remote.objectId, functionDeclaration: EXEC_FINISH_FN, arguments: [{ value: runId }, { value: ok }], returnByValue: true },
          tab.page,
        )
      : await this.cdp.send<{ result?: { value?: unknown }; exceptionDetails?: Parameters<typeof exceptionText>[0] }>(
          "Runtime.evaluate",
          { expression: execFinishExpression(runId, ok, remoteLiteral(remote)), returnByValue: true },
          tab.page,
        );
    if (res.exceptionDetails) throw new Error(exceptionText(res.exceptionDetails));
    const v = res.result?.value;
    return v && typeof v === "object" ? (v as ExecValue) : null;
  }

  private async runRepl(tab: Tab, code: string, runId: string, asObject: boolean, timeoutMs: number, started: number): Promise<Ran> {
    await this.evalValue(tab, execInstallExpression()).catch(() => undefined);
    let res: { result?: Record<string, unknown>; exceptionDetails?: { text?: string; exception?: Record<string, unknown> } } | undefined;
    try {
      res = await this.cdp.within(
        "Runtime.evaluate",
        {
          expression: execReplScript(code, runId, asObject),
          replMode: true,
          awaitPromise: true,
          returnByValue: false,
          objectGroup: "tc-exec",
          userGesture: true,
          timeout: timeoutMs,
        },
        tab.page,
        timeoutMs + 300,
      );
    } catch (error) {
      // V8 ending a synchronous script at `timeout` comes back as a bare failure.
      if (Date.now() - started >= (timeoutMs * 9) / 10) return { kind: "outOfTime" };
      return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
    }
    if (!res) return { kind: "outOfTime" };
    let ok = true;
    let remote = (res.result ?? {}) as { objectId?: string; type?: string; value?: unknown };
    if (res.exceptionDetails) {
      const text = exceptionText(res.exceptionDetails as Parameters<typeof exceptionText>[0]);
      const begun = await this.evalValue(tab, execBegunExpression(runId)).catch(() => false);
      if (begun !== true) return { kind: "notCompiled", error: text };
      if (text.includes("terminated")) return { kind: "outOfTime" };
      ok = false;
      remote = (res.exceptionDetails.exception as typeof remote | undefined) ?? { type: "string", value: text };
    }
    try {
      const v = await this.finishRun(tab, runId, ok, remote);
      if (!v) return { kind: "outOfTime" };
      try {
        return { kind: "done", out: execOutput(v) };
      } catch (error) {
        return { kind: "failed", error: (error as Error).message };
      }
    } catch (error) {
      return { kind: "failed", error: (error as Error).message };
    } finally {
      await this.cdp.send("Runtime.releaseObjectGroup", { objectGroup: "tc-exec" }, tab.page).catch(() => undefined);
    }
  }

  private async runBody(tab: Tab, code: string, runId: string, timeoutMs: number, started: number): Promise<Ran> {
    let res: { result?: { value?: unknown }; exceptionDetails?: Parameters<typeof exceptionText>[0] } | undefined;
    try {
      res = await this.cdp.within(
        "Runtime.evaluate",
        { expression: execExpression(code, runId), awaitPromise: true, returnByValue: true, userGesture: true, timeout: timeoutMs },
        tab.page,
        timeoutMs + 300,
      );
    } catch (error) {
      if (Date.now() - started >= (timeoutMs * 9) / 10) return { kind: "outOfTime" };
      return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
    }
    if (!res) return { kind: "outOfTime" };
    if (res.exceptionDetails) {
      const text = exceptionText(res.exceptionDetails);
      return text.includes("terminated") ? { kind: "outOfTime" } : { kind: "notCompiled", error: text };
    }
    const v = res.result?.value;
    if (!v || typeof v !== "object") return { kind: "failed", error: "The script's result could not be read." };
    try {
      return { kind: "done", out: execOutput(v as ExecValue) };
    } catch (error) {
      return { kind: "failed", error: (error as Error).message };
    }
  }

  private async exec(tab: Tab, code: string, timeoutMs: number): Promise<string> {
    const runId = `r${runSeq++}`;
    const started = Date.now();
    let firstError: string | null = null;
    let outOfTime = false;
    // As the console does: `{a: 1}` first as an object, then the code as it is; a function body (`return x`) last.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt === 0 && !looksLikeObject(code)) continue;
      const ran =
        attempt === 0
          ? await this.runRepl(tab, code, runId, true, timeoutMs, started)
          : attempt === 1
            ? await this.runRepl(tab, code, runId, false, timeoutMs, started)
            : await this.runBody(tab, code, runId, timeoutMs, started);
      if (ran.kind === "done") return ran.out;
      if (ran.kind === "failed") throw new Error(ran.error);
      if (ran.kind === "notCompiled") {
        if (attempt >= 1 && firstError === null) firstError = ran.error;
        continue;
      }
      outOfTime = true;
      break;
    }
    if (!outOfTime) throw new Error(firstError ?? "The script could not be run.");
    // A page still busy with the script (a loop with no await) is interrupted; then its timers go.
    const answered = await this.cdp.within("Runtime.evaluate", { expression: "1" }, tab.page, 400).catch(() => undefined);
    if (!answered) await this.cdp.send("Runtime.terminateExecution", {}, tab.page).catch(() => undefined);
    const cancelled = (await this.evalValue(tab, execCancelExpression(runId)).catch(() => null)) as { console?: string[] } | null;
    throw new Error(execTimeoutMessage(timeoutMs, cancelled?.console ?? []));
  }

  // --- the verbs -----------------------------------------------------------------------

  async run(action: BrowserAction, tabId: string | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (action === "new") return this.doNew(params);
    if (!this.launched?.cdp.open) throw new Error("No open browser tab found. Run `tc browser new` first.");
    const tab = this.tabFor(tabId);
    switch (action) {
      case "page":
        return this.doPage(tab, params);
      case "exec":
        return this.doExec(tab, params);
      case "move":
        return this.doMove(tab, params);
      case "input":
        return this.doInput(tab, params);
      case "snapshot":
        return this.doSnapshot(tab, params);
      case "capture":
        return this.doCapture(tab, params);
      case "resize":
        return this.doResize(tab, params);
      case "logs":
        return this.doLogs(tab, params);
      default:
        throw new Error(`Unknown browser action: ${String(action)}`);
    }
  }

  private async doNew(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensure();
    // The browser's own first tab serves the first `new`.
    const spare = [...this.tabs.values()].map(({ tab }) => tab).find((t) => t.fresh && !t.closed);
    const tab = spare ?? (await this.newTab());
    tab.fresh = false;
    this.current = tab;
    const w = Number(params.width);
    const h = Number(params.height);
    if (w > 0 && h > 0) {
      tab.viewport = { width: Math.round(w), height: Math.round(h) };
      await this.applyViewport(tab);
    }
    const raw = typeof params.url === "string" ? params.url : "";
    if (raw.trim() && normalizeUrl(raw) !== "about:blank") await this.navigate(tab, raw);
    this.changed();
    const fields = await this.tabFields(tab);
    if (typeof params.title === "string" && params.title.trim()) fields.title = params.title.trim();
    return { ...fields, ephemeral: false, output: openedText(tab.tabId, tab.url) };
  }

  private async doPage(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof params.history === "string") await this.history(tab, params.history);
    else if (typeof params.url === "string") await this.navigate(tab, params.url);
    const title = await this.title(tab);
    return { ...(await this.tabFields(tab)), output: loadedText(title, tab.url, tab.viewport.width, tab.viewport.height, tab.errors) };
  }

  private async doExec(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (params.stop === true) {
      const n = Number(await this.evalValue(tab, EXEC_STOP_ALL_JS)) || 0;
      return { output: execStopMessage(n) };
    }
    const code = typeof params.code === "string" ? params.code : "";
    const asked = typeof params.timeoutMs === "number" ? params.timeoutMs : EXEC_DEFAULT_MS;
    const timeoutMs = Math.min(EXEC_MAX_MS, Math.max(100, asked));
    tab.takeDialogNotes();
    try {
      const out = await this.exec(tab, code, timeoutMs);
      return { output: withErrorCount(withDialogNotes(out, tab.takeDialogNotes()), tab.errors) };
    } catch (error) {
      throw new Error(withDialogNotes((error as Error).message, tab.takeDialogNotes()));
    }
  }

  private async doMove(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    tab.takeDialogNotes();
    const before = await this.probe(tab);
    const notes: string[] = [];
    const p = { ...tab.pointer };
    if (typeof params.ref === "string") {
      const target = await this.locateRef(tab, params.ref, before?.doc);
      Object.assign(p, refPoint(params.ref, target));
      const covered = coveredNote(params.ref, target);
      if (covered) notes.push(covered);
    } else if (typeof params.selector === "string") {
      const v = (await this.evalValue(tab, locateSelectorExpression(params.selector))) as { x?: number; y?: number; error?: string } | null;
      if (v?.error) throw new Error(v.error);
      if (typeof v?.x !== "number" || typeof v?.y !== "number") throw new Error(`Could not locate ${params.selector}`);
      p.x = v.x;
      p.y = v.y;
    } else {
      if (typeof params.x === "number") p.x = params.x;
      if (typeof params.y === "number") p.y = params.y;
    }
    await this.runSteps(tab, [mouseMoved(p)]);
    tab.pointer = p;
    const { probe: after, changing } = await this.settle(tab);
    notes.push(...tab.takeDialogNotes());
    return { x: p.x, y: p.y, output: `${moveSummary(p)}\n${digest(before, after, changing, notes)}` };
  }

  private async doInput(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const actions = (Array.isArray(params.actions) ? params.actions : []) as InputAction[];
    tab.takeDialogNotes();
    let before = await this.probe(tab);
    const notes: string[] = [];
    if (keysBeforeClick(actions)) {
      const guarded = await this.guardKeyFocus(tab, before);
      before = guarded.probe;
      if (guarded.note) notes.push(guarded.note);
    }
    let p = { ...tab.pointer };
    let count = 0;
    for (const part of splitAtRefs(actions)) {
      const first = part[0]!;
      if (typeof first.ref === "string") {
        const target = await this.locateRef(tab, first.ref, before?.doc);
        const point = refPoint(first.ref, target);
        first.x = point.x;
        first.y = point.y;
        const covered = coveredNote(first.ref, target);
        if (covered) notes.push(covered);
      }
      const planned = planInput(part, p);
      try {
        await this.runSteps(tab, planned.steps);
      } catch (error) {
        tab.pointer = { ...planned.end, buttons: 0 };
        throw error;
      }
      p = planned.end;
      count += planned.count;
    }
    tab.pointer = p;
    const { probe: after, changing } = await this.settle(tab);
    notes.push(...tab.takeDialogNotes());
    this.noteFrameFocus(tab, hasClick(actions), after);
    return { output: `${inputSummary(count, p)}\n${digest(before, after, changing, notes)}` };
  }

  private async doSnapshot(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const page = await this.probe(tab);
    if (!page) throw new Error("The page is still loading. Try again in a moment.");
    const selector = typeof params.selector === "string" && params.selector.trim() ? params.selector : null;
    let scope: number | null = null;
    if (selector) {
      const res = await this.cdp.send<{ result?: { objectId?: string }; exceptionDetails?: Parameters<typeof exceptionText>[0] }>(
        "Runtime.evaluate",
        { expression: `document.querySelector(${JSON.stringify(selector)})` },
        tab.page,
      );
      if (res.exceptionDetails) throw new Error(`Bad selector ${selector}: ${exceptionText(res.exceptionDetails)}`);
      const objectId = res.result?.objectId;
      if (!objectId) throw new Error(`Nothing on the page matches ${selector}. Run \`tc browser snapshot\` without --selector to see the whole page.`);
      const desc = await this.cdp
        .send<{ node?: { backendNodeId?: number } }>("DOM.describeNode", { objectId }, tab.page)
        .finally(() => this.cdp.send("Runtime.releaseObject", { objectId }, tab.page).catch(() => undefined));
      if (typeof desc.node?.backendNodeId !== "number") throw new Error(`Could not find ${selector} on the page.`);
      scope = desc.node.backendNodeId;
    }
    const tree = await this.cdp.within<{ nodes?: AxNode[] }>("Accessibility.getFullAXTree", {}, tab.page, 20_000);
    if (!tree) throw new Error("The page took too long to describe itself. Try --selector to outline one part.");
    const nodes = tree.nodes ?? [];
    tab.refs.useDoc(page.doc);
    const body = renderSnapshot(nodes, scope, tab.refs);
    return { output: `${snapshotHead(selector, snapshotTitle(nodes), page.url)}\n${body}` };
  }

  /** The viewport as an image (Chrome encodes it). */
  async screenshot(tab: Tab, format: "png" | "webp", quality?: number): Promise<Uint8Array> {
    const { data } = await this.cdp.send<{ data: string }>("Page.captureScreenshot", { format, ...(quality ? { quality } : {}) }, tab.page, 20_000);
    return new Uint8Array(Buffer.from(data, "base64"));
  }

  private async doCapture(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out = typeof params.outPath === "string" ? params.outPath : "";
    if (!out) throw new Error("Capture needs an output path.");
    const grid = params.grid === true;
    if (grid) await this.evalValue(tab, GRID_ON_JS).catch(() => undefined);
    try {
      await mkdir(dirname(out), { recursive: true });
      if (params.video !== true) {
        const png = await this.screenshot(tab, "png");
        await writeFile(out, png);
        return { path: out, mediaKind: "image", mimeType: "image/png", sizeBytes: png.length, tabId: tab.tabId, output: capturedText(tab.tabId, out) };
      }
      const seconds = Math.min(30, Math.max(0.5, Number(params.duration) || 3));
      const fps = Math.min(15, Math.max(1, Math.round(Number(params.fps) || 6)));
      const total = Math.max(2, Math.ceil(seconds * fps));
      const frames = join(dirname(out), `frames-${Date.now().toString(36)}`);
      await mkdir(frames, { recursive: true });
      try {
        let n = 0;
        const started = Date.now();
        for (let i = 0; i < total; i++) {
          const wait = started + (i * 1000) / fps - Date.now();
          if (wait > 0) await delay(wait);
          await writeFile(join(frames, `frame-${String(i).padStart(4, "0")}.png`), await this.screenshot(tab, "png"));
          n++;
        }
        const mp4 = out.replace(/\.[^./\\]+$/, "") + ".mp4";
        await ffmpeg(["-y", "-framerate", String(fps), "-i", join(frames, "frame-%04d.png"), "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4]);
        const size = (await Bun.file(mp4).stat()).size;
        return { path: mp4, mediaKind: "video", mimeType: "video/mp4", sizeBytes: size, tabId: tab.tabId, output: capturedVideoText(seconds, n, tab.tabId, mp4) };
      } finally {
        await rm(frames, { recursive: true, force: true }).catch(() => undefined);
      }
    } finally {
      if (grid) await this.evalValue(tab, GRID_OFF_JS).catch(() => undefined);
    }
  }

  private async doResize(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (params.reset === true) {
      tab.viewport = { ...DEFAULT_VIEWPORT };
      await this.applyViewport(tab);
      return { id: tab.id, width: null, height: null, output: `Browser viewport reset to ${DEFAULT_VIEWPORT.width}x${DEFAULT_VIEWPORT.height}` };
    }
    const width = Math.round(Number(params.width) || DEFAULT_VIEWPORT.width);
    const height = Math.round(Number(params.height) || DEFAULT_VIEWPORT.height);
    tab.viewport = { width, height };
    await this.applyViewport(tab);
    return { id: tab.id, width, height, output: resizedText(width, height) };
  }

  private async doLogs(tab: Tab, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const lines = formatLogLines(tab.logs, params.errorsOnly === true);
    if (params.clear === true) {
      tab.logs = [];
      tab.errors = 0;
    }
    return { output: lines.length ? lines.join("\n") : "(no browser logs)", count: lines.length };
  }
}

/** Runs ffmpeg to the end; fails with a plain message when it isn't installed or fails. */
function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], { windowsHide: true, stdio: "ignore" });
    child.on("error", () => reject(new Error("Video capture in the headless browser needs ffmpeg on PATH; take screenshots instead.")));
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg could not make the video (exit ${code}).`))));
  });
}

/** What changed for a session's headless browser: a tab opened (none was), every tab closed, or a command finished. */
export interface HeadlessChange {
  sessionId: string;
  kind: "opened" | "closed" | "action";
}

/** Every session's headless browser. */
export class HeadlessBrowsers {
  private readonly browsers = new Map<string, SessionBrowser>();
  private readonly idle = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly open = new Set<string>();
  private readonly listeners = new Set<(change: HeadlessChange) => void>();
  private closing = false;

  constructor(
    private readonly opts: {
      launcher: HeadlessLauncher;
      idleMs?: number;
      log?: (msg: string) => void;
    },
  ) {}

  /** Hear tabs opening and closing, and commands finishing. Returns the unsubscribe. */
  onChange(listener: (change: HeadlessChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: HeadlessChange): void {
    for (const l of this.listeners) {
      try {
        l(change);
      } catch {}
    }
  }

  /** Whether the session has a headless tab open now. */
  hasOpenTab(sessionId: string): boolean {
    return this.browsers.get(sessionId)?.hasOpenTab ?? false;
  }

  /** The tab state changed: "opened"/"closed" when that flips. */
  private changed(sessionId: string): void {
    const now = this.hasOpenTab(sessionId);
    if (now === this.open.has(sessionId)) return;
    if (now) this.open.add(sessionId);
    else this.open.delete(sessionId);
    this.emit({ sessionId, kind: now ? "opened" : "closed" });
  }

  private touch(sessionId: string): void {
    clearTimeout(this.idle.get(sessionId));
    const timer = setTimeout(() => void this.close(sessionId), this.opts.idleMs ?? IDLE_MS);
    (timer as { unref?: () => void }).unref?.();
    this.idle.set(sessionId, timer);
  }

  /** One `tc browser` verb in the session's headless browser (started on first use). */
  async run(sessionId: string, action: BrowserAction, tabId: string | undefined, params: Record<string, unknown>, desktopHint = false): Promise<BrowserOutcome> {
    if (this.closing) return { ok: false, error: "Daemon shutting down" };
    let browser = this.browsers.get(sessionId);
    if (!browser || browser.stopped) {
      if (action !== "new" && !browser) return { ok: false, error: "No open browser tab found. Run `tc browser new` first." };
      browser = new SessionBrowser(sessionId, this.opts.launcher, () => this.changed(sessionId));
      this.browsers.set(sessionId, browser);
    }
    const b = browser;
    this.touch(sessionId);
    try {
      const result = await b.exclusive(() => b.run(action, tabId, params));
      return { ok: true, result };
    } catch (error) {
      if (error instanceof AgentBrowserMissing) {
        this.browsers.delete(sessionId);
        clearTimeout(this.idle.get(sessionId));
        return { ok: false, error: agentBrowserMissingText(desktopHint) };
      }
      const message = error instanceof CdpTimeout ? `${error.message}. The page may be busy; try again, or reload it.` : (error as Error).message;
      // A browser that died (crashed, closed from outside) starts over on the next `new`.
      if (/The browser closed|connection was closed/.test(message)) {
        await b.shutdown();
        this.changed(sessionId);
        return { ok: false, error: "The headless browser closed. Run `tc browser new` to start it again." };
      }
      return { ok: false, error: message || `Browser ${action} failed` };
    } finally {
      this.changed(sessionId);
      if (b.hasOpenTab) this.emit({ sessionId, kind: "action" });
    }
  }

  /** The session's current tab as an image (the Discord Page Preview), with where it is; null without one. */
  async capture(sessionId: string, format: "png" | "webp" = "webp"): Promise<{ data: Uint8Array; url: string; title: string } | null> {
    const b = this.browsers.get(sessionId);
    if (!b?.hasOpenTab) return null;
    return b.exclusive(async () => {
      const tab = b.currentTab;
      if (!tab) return null;
      const data = await b.screenshot(tab, format, format === "webp" ? 80 : undefined);
      return { data, url: tab.url, title: await b.title(tab) };
    });
  }

  /** Close the session's browser (the session is gone, or it sat idle). */
  async close(sessionId: string): Promise<void> {
    clearTimeout(this.idle.get(sessionId));
    this.idle.delete(sessionId);
    const b = this.browsers.get(sessionId);
    if (!b) return;
    this.browsers.delete(sessionId);
    await b.shutdown().catch((err: unknown) => this.opts.log?.(`browser: closing ${sessionId}'s headless browser failed: ${(err as Error).message}`));
    if (this.open.delete(sessionId)) this.emit({ sessionId, kind: "closed" });
  }

  /** The daemon stops: every browser closes. */
  async closeAll(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.browsers.keys()].map((id) => this.close(id)));
  }
}

/** The default hub: agent-browser under `<home>/tools/agent-browser`. */
export function defaultHeadlessBrowsers(home: string, log?: (msg: string) => void): HeadlessBrowsers {
  return new HeadlessBrowsers({ launcher: agentBrowserLauncher({ home }), log });
}
