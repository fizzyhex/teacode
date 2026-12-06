import type { Server, ServerWebSocket } from "bun";
import {
  RpcMethods,
  RpcRequestSchema,
  type DaemonEvent,
  type RpcMethodName,
  type RpcResponse,
} from "@teacode/protocol";
import type { SessionEngine } from "../engine/session-engine.ts";
import {
  gitCreateBranch,
  gitCreateWorktree,
  gitRemoveWorktree,
  gitStatus,
  gitSwitch,
} from "../git/git.ts";
import { resolveCwd } from "../storage/paths.ts";

interface ClientState {
  subscribedSessions: Set<string>;
}

export interface RpcServerOptions {
  port?: number;
  hostname?: string;
}

export class DaemonRpcServer {
  private server: Server<ClientState> | null = null;
  private readonly clients = new Set<ServerWebSocket<ClientState>>();
  private unsubscribeEngine: (() => void) | null = null;

  constructor(
    private readonly engine: SessionEngine,
    private readonly opts: RpcServerOptions = {},
  ) {}

  start(): { port: number; url: string } {
    const port = this.opts.port ?? Number(process.env.TEACODE_PORT ?? 4789);
    const hostname = this.opts.hostname ?? process.env.TEACODE_HOST ?? "127.0.0.1";

    this.unsubscribeEngine = this.engine.onEvent((event) => {
      this.broadcastEvent(event);
    });

    const engine = this.engine;
    this.server = Bun.serve<ClientState>({
      port,
      hostname,
      async fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === "/health") {
          return Response.json({ ok: true, service: "teacode-daemon" });
        }
        if (req.method === "POST" && url.pathname.startsWith("/api/")) {
          try {
            const body = (await req.json()) as Record<string, unknown>;
            if (url.pathname === "/api/tool-event") {
              const result = await engine.reportCliToolEvent({
                sessionId: String(body.sessionId ?? ""),
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
                tool: String(body.tool ?? "tool"),
                title: String(body.title ?? ""),
                status: (body.status === "failed" || body.status === "running" ? body.status : "completed"),
                path: typeof body.path === "string" ? body.path : undefined,
                absolutePath: typeof body.absolutePath === "string" ? body.absolutePath : undefined,
                existed: typeof body.existed === "boolean" ? body.existed : undefined,
                diff: typeof body.diff === "string" ? body.diff : undefined,
                addedLines: typeof body.addedLines === "number" ? body.addedLines : undefined,
                removedLines: typeof body.removedLines === "number" ? body.removedLines : undefined,
                lineRange: typeof body.lineRange === "string" ? body.lineRange : undefined,
                detail: typeof body.detail === "string" ? body.detail : undefined,
                imagePath: typeof body.imagePath === "string" ? body.imagePath : undefined,
                mediaPath: typeof body.mediaPath === "string" ? body.mediaPath : undefined,
                mediaKind:
                  body.mediaKind === "image" || body.mediaKind === "video" || body.mediaKind === "audio"
                    ? body.mediaKind
                    : undefined,
                mimeType: typeof body.mimeType === "string" ? body.mimeType : undefined,
                sizeBytes: typeof body.sizeBytes === "number" ? body.sizeBytes : undefined,
                output: typeof body.output === "string" ? body.output : undefined,
              });
              return Response.json({
                ok: true,
                id: result.info.id,
                mediaSupported: result.mediaSupported,
                mediaHint: result.mediaHint,
                note: result.note,
              });
            }
            if (url.pathname === "/api/notify") {
              await engine.notifyAgent({
                sessionId: String(body.sessionId ?? ""),
                message: String(body.message ?? ""),
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
              });
              return Response.json({ ok: true });
            }
            if (url.pathname === "/api/user-send") {
              const result = await engine.sendUserMessage({
                sessionId: String(body.sessionId ?? ""),
                content: String(body.content ?? ""),
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
              });
              return Response.json({ ok: true, ...result });
            }
            if (url.pathname === "/api/bash") {
              const result = await engine.runBashFromMcp({
                sessionId: String(body.sessionId ?? ""),
                command: String(body.command ?? ""),
                yieldSeconds: Number(body.yield ?? 10),
                title: String(body.title ?? "Run bash command"),
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                agentRole: body.agentRole === "researcher" ? "researcher" : undefined,
              });
              return Response.json(result);
            }
            if (url.pathname === "/api/delegate") {
              const result = await engine.delegateSubagent({
                sessionId: String(body.sessionId ?? ""),
                prompt: String(body.prompt ?? ""),
                type: typeof body.type === "string" ? body.type : undefined,
                model: typeof body.model === "string" ? body.model : undefined,
                effort: typeof body.effort === "string" ? body.effort : undefined,
                title: typeof body.title === "string" ? body.title : undefined,
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
              });
              return Response.json(result);
            }
            if (url.pathname === "/api/web-search") {
              const result = await engine.runWebSearch({
                sessionId: String(body.sessionId ?? ""),
                query: String(body.query ?? ""),
                limit: typeof body.limit === "number" ? body.limit : undefined,
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
              });
              return Response.json(result, { status: result.statusCode ?? 200 });
            }
            if (url.pathname === "/api/web-fetch") {
              const result = await engine.runWebFetch({
                sessionId: String(body.sessionId ?? ""),
                url: String(body.url ?? ""),
                focus: typeof body.focus === "string" ? body.focus : undefined,
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
              });
              return Response.json(result, { status: result.statusCode ?? 200 });
            }
            if (url.pathname === "/api/browser") {
              const action = String(body.action ?? "") as
                | "new"
                | "page"
                | "exec"
                | "move"
                | "input"
                | "capture"
                | "resize"
                | "logs";
              const result = await engine.runBrowserCommand({
                sessionId: String(body.sessionId ?? ""),
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
                action,
                tabId: typeof body.tabId === "string" ? body.tabId : undefined,
                params:
                  body.params && typeof body.params === "object"
                    ? (body.params as Record<string, unknown>)
                    : {},
              });
              return Response.json(result);
            }
            if (url.pathname === "/api/tab") {
              const action = String(body.action ?? "") as "list" | "focus" | "close" | "open";
              const result = await engine.runTabCommand({
                sessionId: String(body.sessionId ?? ""),
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
                action,
                tabId: typeof body.tabId === "string" ? body.tabId : undefined,
                path: typeof body.path === "string" ? body.path : undefined,
              });
              return Response.json(result);
            }
            if (url.pathname === "/api/skill") {
              const action = body.action === "list" ? "list" : "read";
              const result = await engine.runSkillCommand({
                sessionId: String(body.sessionId ?? ""),
                subagentId: typeof body.subagentId === "string" ? body.subagentId : undefined,
                parentToolId: typeof body.parentToolId === "string" ? body.parentToolId : undefined,
                action,
                name: typeof body.name === "string" ? body.name : undefined,
              });
              return Response.json(result);
            }
            return Response.json({ error: `Unknown API route: ${url.pathname}` }, { status: 404 });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 500 },
            );
          }
        }
        if (server.upgrade(req, { data: { subscribedSessions: new Set<string>() } })) {
          return undefined;
        }
        return new Response("teacode daemon — connect via WebSocket", { status: 200 });
      },
      websocket: {
        open: (ws) => {
          this.clients.add(ws);
        },
        close: (ws) => {
          this.clients.delete(ws);
        },
        message: async (ws, message) => {
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          await this.handleMessage(ws, text);
        },
      },
    });

    const boundPort = this.server.port ?? port;
    this.engine.setDaemonHttpUrl(`http://${hostname}:${boundPort}`);
    return { port: boundPort, url: `ws://${hostname}:${boundPort}` };
  }

  private broadcastEvent(event: DaemonEvent): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: event,
    });

    // Provider and model-catalog events have no session; every client gets them.
    const eventSessionId =
      "sessionId" in event ? event.sessionId : "session" in event ? event.session.id : null;

    for (const ws of this.clients) {
      // Broadcast session.updated globally (for sidebar); scope other events to subscribers
      if (
        eventSessionId === null ||
        event.type === "session.updated" ||
        ws.data.subscribedSessions.size === 0 ||
        ws.data.subscribedSessions.has(eventSessionId)
      ) {
        ws.send(payload);
      }
    }
  }

  private async handleMessage(ws: ServerWebSocket<ClientState>, raw: string): Promise<void> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          error: { code: -32700, message: "Parse error" },
        } satisfies RpcResponse),
      );
      return;
    }

    const reqParsed = RpcRequestSchema.safeParse(parsedJson);
    if (!reqParsed.success) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          error: { code: -32600, message: "Invalid JSON-RPC request" },
        } satisfies RpcResponse),
      );
      return;
    }

    const req = reqParsed.data;
    const method = req.method as RpcMethodName;
    const schema = RpcMethods[method];

    if (!schema) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        } satisfies RpcResponse),
      );
      return;
    }

    const paramsParsed = schema.safeParse(req.params ?? {});
    if (!paramsParsed.success) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32602,
            message: "Invalid params",
            data: paramsParsed.error.flatten(),
          },
        } satisfies RpcResponse),
      );
      return;
    }

    try {
      const result = await this.dispatch(ws, method, paramsParsed.data);
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result,
        } satisfies RpcResponse),
      );
    } catch (err: unknown) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        } satisfies RpcResponse),
      );
    }
  }

  private async dispatch(
    ws: ServerWebSocket<ClientState>,
    method: RpcMethodName,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "session.create":
        return this.engine.createSession(params as { cwd?: string; title?: string });
      case "session.list":
        return this.engine.listSessions(params.query as string | undefined);
      case "session.get":
        return this.engine.getSession(params.id as string);
      case "session.delete":
        await this.engine.deleteSession(params.id as string);
        return { ok: true };
      case "session.resume":
        return this.engine.resumeSession(params.id as string);
      case "session.subscribe":
        ws.data.subscribedSessions.add(params.id as string);
        return { ok: true };
      case "session.unsubscribe":
        ws.data.subscribedSessions.delete(params.id as string);
        return { ok: true };
      case "session.setCwd":
        return this.engine.setSessionCwd(
          params.sessionId as string,
          (params.cwd as string | null) ?? null,
        );
      case "chat.send": {
        // Fire-and-forget turn execution so RPC returns immediately while events stream
        void this.engine.sendMessage(
          params as {
            sessionId: string;
            text: string;
            mentions?: [];
            attachments?: [];
            files?: { label: string; path: string }[];
            editedFiles?: string[];
            cwd?: string | null;
            subagentId?: string;
          },
        ).catch(() => {});
        return { accepted: true };
      }
      case "chat.stop":
        return {
          stopped: this.engine.stopSession(
            params.sessionId as string,
            params.subagentId as string | undefined,
          ),
        };
      case "subagent.close":
        return this.engine.closeSubagent(
          params.sessionId as string,
          params.subagentId as string,
        );
      case "section.pin":
        await this.engine.pinSection(params.sessionId as string, params.sectionPath as string);
        return { ok: true };
      case "section.unpin":
        await this.engine.unpinSection(params.sessionId as string, params.sectionPath as string);
        return { ok: true };
      case "section.toggleCheckbox":
        return {
          ok: await this.engine.toggleCheckbox(
            params.sessionId as string,
            params.sectionPath as string,
            params.line as number,
            params.checked as boolean,
          ),
        };
      case "action.runScript":
        return await this.engine.runScriptAction(
          params.sessionId as string,
          params.scriptPath as string,
          {
            args: Array.isArray(params.args) ? (params.args as string[]) : undefined,
            inline: params.inline as boolean | undefined,
            recordNote: params.recordNote as boolean | undefined,
          },
        );
      case "action.recordScriptNote":
        await this.engine.recordScriptNoteAction(
          params.sessionId as string,
          params.scriptPath as string,
          Array.isArray(params.args) ? (params.args as string[]) : [],
          typeof params.exitCode === "number" ? params.exitCode : null,
          params.stderr as string | undefined,
        );
        return { ok: true };
      case "terminal.open": {
        const sessionId = params.sessionId as string;
        const meta = await this.engine.store.loadMeta(sessionId);
        const cwd = (params.cwd as string | undefined) || meta?.cwd;
        const opened = await this.engine.shells.openTerminal({
          sessionId,
          shellId: params.shellId as string | undefined,
          cwd,
          onData: (data) => {
            this.broadcastEvent({
              type: "terminal.data",
              sessionId,
              terminalId: opened.terminalId,
              data,
            });
          },
          onExit: (exitCode) => {
            this.broadcastEvent({
              type: "terminal.exit",
              sessionId,
              terminalId: opened.terminalId,
              exitCode,
            });
          },
        });
        return opened;
      }
      case "terminal.input":
        return {
          ok: this.engine.shells.writeTerminalInput(
            params.terminalId as string,
            params.data as string,
          ),
        };
      case "terminal.resize":
        return { ok: true };
      case "terminal.close":
        return { ok: this.engine.shells.killProcess(params.terminalId as string) };
      case "terminal.run": {
        const sessionId = params.sessionId as string;
        const meta = await this.engine.store.loadMeta(sessionId);
        const cwd = (params.cwd as string | undefined) || meta?.cwd;
        return this.engine.shells.runCodeBlockInTerminal({
          sessionId,
          code: params.code as string,
          shell: (params.shell as "bash" | "powershell" | undefined) ?? "bash",
          terminalId: params.terminalId as string | undefined,
          cwd,
          title: params.title as string | undefined,
          onData: (terminalId, data) => {
            this.broadcastEvent({
              type: "terminal.data",
              sessionId,
              terminalId,
              data,
            });
          },
          onExit: (terminalId, exitCode, runId) => {
            this.broadcastEvent({
              type: "terminal.exit",
              sessionId,
              terminalId,
              exitCode,
              runId,
            });
          },
        });
      }
      case "terminal.stop":
        return { ok: this.engine.shells.killProcess(params.terminalId as string) };
      case "models.list":
        return this.engine.registry.detect(Boolean(params.refresh));
      case "providers.list": {
        const providers = this.engine.registry.providers;
        if (!providers) return [];
        if (params.refresh) await providers.detectAll();
        return providers.list();
      }
      case "providers.refresh": {
        const providers = this.requireProviders();
        await providers.detect(params.providerId as string);
        return providers.get(params.providerId as string);
      }
      case "providers.install":
        return this.requireProviders().install(params.providerId as string);
      case "providers.cancelInstall":
        return { ok: this.requireProviders().cancelInstall(params.providerId as string) };
      case "providers.authenticate":
        return this.requireProviders().authenticate(params.providerId as string, params.methodId as string);
      case "permission.respond":
        return {
          ok: this.engine.registry.permissions.respond(
            params.requestId as string,
            (params.optionId as string | null) ?? null,
          ),
        };
      case "macros.list":
        return this.engine.listMacros({
          sessionId: params.sessionId as string | undefined,
          cwd: params.cwd as string | undefined,
        });
      case "skills.setEnabled":
        return this.engine.setSkillEnabled({
          skillId: params.skillId as string,
          enabled: Boolean(params.enabled),
          sessionId: params.sessionId as string | undefined,
          cwd: params.cwd as string | undefined,
        });
      case "git.status": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "git.switch": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        await gitSwitch(resolveCwd(cwd), params.branch as string);
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "git.createBranch": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        await gitCreateBranch(resolveCwd(cwd), params.branch as string, params.base as string | null);
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "git.createWorktree":
        return gitCreateWorktree({
          cwd: resolveCwd(params.cwd as string | null | undefined),
          branch: params.branch as string,
          base: params.base as string | null | undefined,
          path: params.path as string | null | undefined,
        });
      case "git.removeWorktree": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        await gitRemoveWorktree(resolveCwd(cwd), params.path as string, Boolean(params.force));
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "compaction.run":
        return this.engine.compactSession(
          params.sessionId as string,
          params.instructions as string | undefined,
        );
      case "browser.opened":
        await this.engine.handleBrowserOpened(
          params.sessionId as string,
          params.browser as Parameters<SessionEngine["handleBrowserOpened"]>[1],
        );
        return { ok: true };
      case "browser.stateChanged":
        await this.engine.handleBrowserStateChanged(
          params as Parameters<SessionEngine["handleBrowserStateChanged"]>[0],
        );
        return { ok: true };
      case "browser.closed":
        await this.engine.handleBrowserClosed(
          params.sessionId as string,
          params.browserId as string,
        );
        return { ok: true };
      case "browser.commandResult":
      case "tab.commandResult":
        return {
          ok: this.engine.resolveUiCommand(params.requestId as string, {
            ok: Boolean(params.ok),
            result: params.result,
            error: typeof params.error === "string" ? params.error : undefined,
          }),
        };
    }
  }

  private requireProviders() {
    const providers = this.engine.registry.providers;
    if (!providers) throw new Error("Native agent providers are disabled in this daemon");
    return providers;
  }

  async stop(): Promise<void> {
    this.unsubscribeEngine?.();
    this.unsubscribeEngine = null;
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    this.clients.clear();
  }
}
