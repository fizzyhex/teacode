/**
 * A fake Chrome behind the DevTools protocol, for the headless browser's tests
 * (browser/headless.ts): targets that attach (flattened sessions), navigation
 * with its load events, the page probe, input that changes the page, the
 * accessibility tree, screenshots and dialogs. Not a browser: each method
 * answers what the code under test needs from it.
 *
 *   const chrome = new FakeChrome();
 *   const hub = new HeadlessBrowsers({ launcher: chrome.launcher() });
 */

import { Cdp, type CdpSocket } from "../../browser/cdp.ts";
import type { HeadlessLauncher } from "../../browser/headless.ts";
import { LOCATE_REF_FN, PROBE_JS, type AxNode } from "../../browser/agent-text.ts";

interface Target {
  id: string;
  session: string;
  url: string;
  title: string;
  doc: string;
  n: number;
  focus: string;
  field: string | null;
}

export interface Sent {
  method: string;
  params: Record<string, any>;
  sessionId?: string;
}

/** A small form page as `Accessibility.getFullAXTree` gives it. */
export function formTree(): AxNode[] {
  const ax = (id: string, role: string, name: string, backend: number, children: string[], extra: Partial<AxNode> = {}): AxNode => ({
    nodeId: id,
    role: { value: role },
    name: { value: name },
    backendDOMNodeId: backend,
    childIds: children,
    ...extra,
  });
  return [
    ax("1", "RootWebArea", "Sign in", 1, ["2"]),
    { ...ax("2", "generic", "", 2, ["3", "4", "5"]), parentId: "1" },
    { ...ax("3", "heading", "Welcome", 3, [], { properties: [{ name: "level", value: { value: 1 } }] }), parentId: "2" },
    { ...ax("4", "textbox", "Email", 4, [], { value: { value: "a@b.c" } }), parentId: "2" },
    { ...ax("5", "button", "Go", 5, []), parentId: "2" },
  ];
}

export class FakeChrome {
  readonly sent: Sent[] = [];
  readonly targets = new Map<string, Target>();
  readonly firstTarget: string;
  axNodes: AxNode[] = formTree();
  /** A click opens this dialog (then it's answered with Page.handleJavaScriptDialog). */
  dialogOnClick: { type: string; message: string } | null = null;
  /** Answers an exec script evaluated in REPL mode: the RemoteObject it gave. */
  execResult: Record<string, unknown> = { type: "number", value: 2, description: "2" };
  /** Console lines an exec run captured. */
  execConsole: string[] = [];
  launches = 0;
  closes = 0;
  closed = false;
  private next = 0;
  private shots = 0;
  private listeners: ((text: string) => void)[] = [];
  private closeListeners: (() => void)[] = [];

  constructor() {
    this.firstTarget = this.addTarget("about:blank").id;
  }

  private addTarget(url: string): Target {
    const id = `T${++this.next}`;
    const t: Target = { id, session: `S-${id}`, url, title: "", doc: `d${this.next}`, n: 0, focus: "body", field: null };
    this.targets.set(id, t);
    return t;
  }

  private bySession(sessionId?: string): Target | undefined {
    return [...this.targets.values()].find((t) => t.session === sessionId);
  }

  socket(): CdpSocket {
    return {
      send: (text) => {
        const msg = JSON.parse(text) as { id: number; method: string; params: Record<string, any>; sessionId?: string };
        this.sent.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId });
        const after: (() => void)[] = [];
        let result: unknown;
        try {
          result = this.answer(msg.method, msg.params, msg.sessionId, after);
        } catch (e) {
          setTimeout(() => this.emitRaw({ id: msg.id, error: { message: (e as Error).message } }), 0);
          return;
        }
        setTimeout(() => {
          this.emitRaw({ id: msg.id, result: result ?? {} });
          for (const fn of after) fn();
        }, 0);
      },
      close: () => this.crash(),
      onMessage: (l) => this.listeners.push(l),
      onClose: (l) => this.closeListeners.push(l),
    };
  }

  /** The browser goes away (as if it crashed). */
  crash(): void {
    if (this.closed) return;
    this.closed = true;
    for (const l of this.closeListeners) l();
  }

  launcher(): HeadlessLauncher {
    return async () => {
      this.launches++;
      this.closed = false;
      return {
        cdp: new Cdp(this.socket()),
        targetId: this.firstTarget,
        close: async () => {
          this.closes++;
          this.crash();
        },
      };
    };
  }

  private emitRaw(msg: unknown): void {
    if (this.closed) return;
    const text = JSON.stringify(msg);
    for (const l of this.listeners) l(text);
  }

  emit(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.emitRaw({ method, params, ...(sessionId ? { sessionId } : {}) });
  }

  private info(t: Target) {
    return { targetId: t.id, type: "page", title: t.title, url: t.url, browserContextId: "ctx" };
  }

  calls(method: string): Sent[] {
    return this.sent.filter((s) => s.method === method);
  }

  private answer(method: string, params: Record<string, any>, sessionId: string | undefined, after: (() => void)[]): unknown {
    const t = this.bySession(sessionId);
    switch (method) {
      case "Target.getTargetInfo":
        return { targetInfo: this.info(this.targets.get(params.targetId)!) };
      case "Target.setAutoAttach":
        if (!sessionId) {
          for (const target of this.targets.values()) {
            after.push(() => this.emit("Target.attachedToTarget", { sessionId: target.session, targetInfo: this.info(target), waitingForDebugger: false }));
          }
        }
        return {};
      case "Target.createTarget": {
        const target = this.addTarget(params.url ?? "about:blank");
        after.push(() => this.emit("Target.attachedToTarget", { sessionId: target.session, targetInfo: this.info(target), waitingForDebugger: true }));
        return { targetId: target.id };
      }
      case "Target.closeTarget": {
        const target = this.targets.get(params.targetId);
        if (target) {
          this.targets.delete(target.id);
          after.push(() => {
            this.emit("Target.detachedFromTarget", { sessionId: target.session, targetId: target.id });
            this.emit("Target.targetDestroyed", { targetId: target.id });
          });
        }
        return { success: true };
      }
      case "Page.reload":
        if (!t) throw new Error("no such session");
        return this.answer("Page.navigate", { url: t.url }, sessionId, after);
      case "Page.navigate": {
        if (!t) throw new Error("no such session");
        if (String(params.url).includes("no-such-host")) return { errorText: "net::ERR_NAME_NOT_RESOLVED" };
        t.url = params.url;
        t.title = /example\.com/.test(t.url) ? "Example Domain" : "Page";
        t.doc = `d${++this.next}`;
        t.n = 0;
        t.focus = "body";
        after.push(() => {
          this.emit("Page.frameNavigated", { frame: { id: `F-${t.id}`, url: t.url } }, t.session);
          this.emit("Network.requestWillBeSent", { requestId: "r1", request: { url: `${t.url}missing.js`, method: "GET" } }, t.session);
          this.emit("Network.responseReceived", { requestId: "r1", response: { status: 404, url: `${t.url}missing.js` } }, t.session);
          this.emit("Network.loadingFinished", { requestId: "r1" }, t.session);
          this.emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "hello from the page" }] }, t.session);
          this.emit("Page.loadEventFired", {}, t.session);
        });
        return { frameId: `F-${t.id}` };
      }
      case "Runtime.evaluate": {
        if (!t) throw new Error("no such session");
        const expr = String(params.expression);
        if (expr === PROBE_JS) return { result: { value: { doc: t.doc, n: t.n, url: t.url, focus: t.focus, field: t.field, frame: null, hasFocus: true, canvas: false } } };
        if (expr === "document.title") return { result: { value: t.title } };
        if (params.replMode) return { result: this.execResult };
        if (expr.startsWith("window.__tcExec ? window.__tcExec.finish(")) {
          const value = this.execResult.type === "undefined" ? "undefined" : String(this.execResult.value);
          return { result: { value: { ok: true, value, console: this.execConsole, pending: 0 } } };
        }
        if (expr.startsWith("window.__tcExec ? window.__tcExec.stopAll()")) return { result: { value: 3 } };
        if (expr.includes("__tc_grid")) return { result: { value: true } };
        if (expr.startsWith("((selector) =>")) return { result: { value: { x: 300, y: 200 } } };
        return { result: { type: "undefined" } };
      }
      case "Runtime.callFunctionOn":
        if (params.functionDeclaration === LOCATE_REF_FN) return { result: { value: { x: 120, y: 45, label: 'button "Go"', covered: null } } };
        return { result: { value: null } };
      case "DOM.resolveNode":
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      case "Accessibility.getFullAXTree":
        return { nodes: this.axNodes };
      case "Input.dispatchMouseEvent":
        if (t && params.type === "mousePressed") {
          t.n += 1;
          t.focus = 'button "Go"';
          if (this.dialogOnClick) {
            const d = this.dialogOnClick;
            after.push(() => this.emit("Page.javascriptDialogOpening", { type: d.type, message: d.message, url: t.url }, t.session));
          }
        }
        return {};
      case "Input.insertText":
        if (t) {
          t.n += 1;
          t.focus = "input#email";
          t.field = `value "${params.text}"`;
        }
        return {};
      case "Page.captureScreenshot":
        return { data: Buffer.from(`${params.format}-frame-${++this.shots}`).toString("base64") };
      default:
        return {};
    }
  }
}
