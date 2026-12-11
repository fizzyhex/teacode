/**
 * A local fake Discord for tests: REST (`/api/v10/...`) and the gateway
 * (plain JSON over ws, no compression) on one Bun.serve port.
 *
 *   const fake = startFakeDiscord();
 *   const rest = new REST({ api: fake.api, authPrefix: "Bot" }).setToken("t");
 *   // WebSocketManager: pass `fetchGatewayInformation: () => fake.gatewayInfo()`
 *   // or let it call rest (GET /gateway/bot answers with ws://127.0.0.1:<port>).
 *   fake.route("POST", "/channels/:id/messages", (c) => ({ id: "1", channel_id: c.params.id }));
 *   await fake.waitForIdentify();
 *   fake.dispatch("MESSAGE_CREATE", { ... });
 *   fake.calls  // every REST call: { method, path, query, body, headers }
 *   fake.stop();
 *
 * Paths are matched without the `/api/v10` prefix. Unhandled routes answer 404
 * (and are still recorded). A handler may return a Response, or any JSON value
 * (status 200), or `undefined` (204).
 */

export interface RestCall {
  method: string;
  /** Path without the `/api/vN` prefix, e.g. `/channels/1/messages`. */
  path: string;
  query: URLSearchParams;
  /** Parsed JSON, a FormData for multipart uploads, or undefined. */
  body: unknown;
  headers: Headers;
}

export interface RouteContext extends RestCall {
  params: Record<string, string>;
}

export type RouteHandler = (ctx: RouteContext) => Response | unknown | Promise<Response | unknown>;

export interface GatewayPayload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

export interface FakeDiscordOptions {
  /** Heartbeat interval sent in HELLO (ms). Default 5000. */
  heartbeatInterval?: number;
  /** Port; default 0 (any free). */
  port?: number;
  /** Send READY automatically after IDENTIFY. Default true. */
  autoReady?: boolean;
  /** Overrides for the READY `d`. */
  ready?: Record<string, unknown>;
}

interface Route {
  method: string;
  regex: RegExp;
  keys: string[];
  handler: RouteHandler;
}

function compile(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const src = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/:(\w+)/g, (_m, k: string) => {
    keys.push(k);
    return "([^/]+)";
  });
  return { regex: new RegExp(`^${src}$`), keys };
}

export interface FakeDiscord {
  readonly port: number;
  /** `http://127.0.0.1:<port>/api` — REST's `api` option (it appends `/v10`). */
  readonly api: string;
  /** `ws://127.0.0.1:<port>/gateway` */
  readonly gatewayUrl: string;
  /** Shape of `GET /gateway/bot`; also usable as `fetchGatewayInformation`. */
  gatewayInfo(): { url: string; shards: number; session_start_limit: Record<string, number> };
  /** Every REST call seen, in order. */
  readonly calls: RestCall[];
  /** Every payload received from gateway clients (identify, heartbeat, resume...). */
  readonly received: GatewayPayload[];
  /** Gateway sockets open right now. */
  readonly openSockets: number;
  /** Register (or replace) a handler. `:name` segments become `params`. */
  route(method: string, pattern: string, handler: RouteHandler): void;
  /** Send a dispatch (op 0) to all connected gateway clients. Sequence numbers are tracked. */
  dispatch(t: string, d: unknown): void;
  /** Send an arbitrary gateway payload (e.g. op 7 reconnect, op 9 invalid session). */
  sendRaw(payload: GatewayPayload): void;
  /** Close all gateway sockets (to test reconnect/resume). */
  closeGateway(code?: number, reason?: string): void;
  /** Resolves once a client has sent IDENTIFY (op 2); resolves again for later identifies. */
  waitForIdentify(timeoutMs?: number): Promise<GatewayPayload>;
  /** Calls matching a method and path pattern. */
  callsTo(method: string, pattern: string): RestCall[];
  clearCalls(): void;
  stop(): void;
}

export function startFakeDiscord(opts: FakeDiscordOptions = {}): FakeDiscord {
  const heartbeatInterval = opts.heartbeatInterval ?? 5000;
  const autoReady = opts.autoReady ?? true;
  const calls: RestCall[] = [];
  const received: GatewayPayload[] = [];
  const routes: Route[] = [];
  const sockets = new Set<{ send(data: string): unknown; close(code?: number, reason?: string): void }>();
  const identifyWaiters: Array<(p: GatewayPayload) => void> = [];
  let seq = 0;
  let self!: FakeDiscord;

  const send = (ws: { send(data: string): unknown }, p: GatewayPayload) => ws.send(JSON.stringify(p));

  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/gateway") {
        return srv.upgrade(req) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      const path = url.pathname.replace(/^\/api(\/v\d+)?/, "") || "/";
      let body: unknown;
      const ct = req.headers.get("content-type") ?? "";
      if (ct.includes("json")) body = await req.json().catch(() => undefined);
      else if (ct.includes("multipart")) body = await req.formData().catch(() => undefined);
      const call: RestCall = { method: req.method, path, query: url.searchParams, body, headers: req.headers };
      calls.push(call);
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.regex.exec(path);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
        const out = await r.handler({ ...call, params });
        if (out instanceof Response) return out;
        return out === undefined ? new Response(null, { status: 204 }) : Response.json(out);
      }
      return Response.json({ message: "Unknown Route", code: 0 }, { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        send(ws, { op: 10, d: { heartbeat_interval: heartbeatInterval } });
      },
      close(ws) {
        sockets.delete(ws);
      },
      message(ws, raw) {
        const p = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString()) as GatewayPayload;
        received.push(p);
        if (p.op === 1) send(ws, { op: 11 });
        else if (p.op === 2) {
          if (autoReady) {
            send(ws, {
              op: 0,
              s: ++seq,
              t: "READY",
              d: {
                v: 10,
                user: { id: "100", username: "fakebot", discriminator: "0", avatar: null, bot: true },
                guilds: [],
                session_id: "fake-session",
                resume_gateway_url: self.gatewayUrl,
                application: { id: "100", flags: 0 },
                shard: [0, 1],
                ...opts.ready,
              },
            });
          }
          for (const w of identifyWaiters.splice(0)) w(p);
        }
      },
    },
  });

  const port = server.port as number;
  self = {
    port,
    api: `http://127.0.0.1:${port}/api`,
    gatewayUrl: `ws://127.0.0.1:${port}/gateway`,
    gatewayInfo: () => ({
      url: `ws://127.0.0.1:${port}/gateway`,
      shards: 1,
      session_start_limit: { total: 1000, remaining: 1000, reset_after: 86_400_000, max_concurrency: 1 },
    }),
    calls,
    received,
    get openSockets() {
      return sockets.size;
    },
    route(method, pattern, handler) {
      const { regex, keys } = compile(pattern);
      const i = routes.findIndex((r) => r.method === method && r.regex.source === regex.source);
      const route = { method, regex, keys, handler };
      if (i >= 0) routes[i] = route;
      else routes.push(route);
    },
    dispatch(t, d) {
      const p: GatewayPayload = { op: 0, s: ++seq, t, d };
      for (const ws of sockets) send(ws, p);
    },
    sendRaw(payload) {
      for (const ws of sockets) send(ws, payload);
    },
    closeGateway(code = 1000, reason = "") {
      for (const ws of sockets) ws.close(code, reason);
    },
    waitForIdentify(timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("fake-discord: no IDENTIFY within timeout")), timeoutMs);
        identifyWaiters.push((p) => {
          clearTimeout(t);
          resolve(p);
        });
      });
    },
    callsTo(method, pattern) {
      const { regex } = compile(pattern);
      return calls.filter((c) => c.method === method && regex.test(c.path));
    },
    clearCalls() {
      calls.length = 0;
    },
    stop() {
      for (const ws of sockets) ws.close();
      server.stop(true);
    },
  };
  // /gateway/bot is what @discordjs/ws asks REST for.
  self.route("GET", "/gateway/bot", () => self.gatewayInfo());
  return self;
}
