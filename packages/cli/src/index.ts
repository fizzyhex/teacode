import * as readline from "node:readline";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DaemonEvent, ModelInfo, RpcResponse, SessionSummary } from "@teacode/protocol";

const DAEMON_URL = process.env.TEACODE_URL ?? "ws://127.0.0.1:4789";

function teacodeHome(): string {
  const home = process.env.USERPROFILE || process.env.HOME || ".";
  return process.env.TEACODE_HOME ? resolve(process.env.TEACODE_HOME) : join(home, ".teacode");
}

type Remotes = Record<string, { token: string; deviceId: string }>;

function remotesPath(): string {
  return join(teacodeHome(), "remotes.json");
}

function readRemotes(): Remotes {
  try {
    return JSON.parse(readFileSync(remotesPath(), "utf8")) as Remotes;
  } catch {
    return {};
  }
}

/** Atomic write (tmp + rename), readable only by this user where the OS supports it. */
function writePrivateFile(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows has no POSIX modes.
  }
  renameSync(tmp, path);
}

function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

/** TEACODE_TOKEN, then a paired token for this URL, then the local owner token. */
function resolveToken(url: string): string | null {
  if (process.env.TEACODE_TOKEN) return process.env.TEACODE_TOKEN.trim();
  const paired = readRemotes()[url];
  if (paired?.token) return paired.token;
  if (isLoopbackUrl(url)) {
    const tokenPath = join(teacodeHome(), "daemon-token");
    if (existsSync(tokenPath)) return readFileSync(tokenPath, "utf8").trim();
  }
  return null;
}

class TeaCodeCliClient {
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  async connect(url: string, onEvent: (ev: DaemonEvent) => void): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`Could not connect to ${url}. Check that the daemon is running.`)), {
        once: true,
      });
      ws.addEventListener("close", () => {
        for (const waiter of this.pending.values()) waiter.reject(new Error("The daemon closed the connection."));
        this.pending.clear();
      });
      ws.addEventListener("message", (msg) => {
        const parsed = JSON.parse(String(msg.data)) as RpcResponse & {
          method?: string;
          params?: DaemonEvent;
        };
        if (parsed.method === "event" && parsed.params) {
          onEvent(parsed.params);
          return;
        }
        if (parsed.id !== undefined) {
          const waiter = this.pending.get(Number(parsed.id));
          if (!waiter) return;
          this.pending.delete(Number(parsed.id));
          if (parsed.error) waiter.reject(new Error(parsed.error.message));
          else waiter.resolve(parsed.result);
        }
      });
    });
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

/** `teacode pair <ws-url> <code> [--name <device name>]` */
async function pair(args: string[]): Promise<void> {
  const nameIdx = args.indexOf("--name");
  const name = nameIdx >= 0 ? args[nameIdx + 1] : undefined;
  const positional = nameIdx >= 0 ? args.filter((_, i) => i !== nameIdx && i !== nameIdx + 1) : args;
  const [url, code] = positional;
  if (!url || !code || (nameIdx >= 0 && !name)) {
    console.error("Usage: teacode pair <ws-url> <code> [--name <device name>]");
    process.exit(2);
  }
  const deviceName = (name ?? hostname()).slice(0, 64) || "teacode CLI";
  const client = new TeaCodeCliClient();
  await client.connect(url, () => {});
  try {
    const res = await client.call<{ token: string; deviceId: string }>("auth.pair", {
      code,
      device: { name: deviceName, kind: "cli" },
    });
    const remotes = readRemotes();
    remotes[url] = { token: res.token, deviceId: res.deviceId };
    writePrivateFile(remotesPath(), `${JSON.stringify(remotes, null, 2)}\n`);
    console.log(`Paired with ${url} as "${deviceName}".`);
  } finally {
    client.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "pair") {
    await pair(args.slice(1));
    process.exit(0);
  }

  const token = resolveToken(DAEMON_URL);
  if (!token) {
    console.error(
      `No token for ${DAEMON_URL}. Run "teacode pair ${DAEMON_URL} <code>" with a code from teacode on your desktop, or set TEACODE_TOKEN.`,
    );
    process.exit(1);
  }

  const client = new TeaCodeCliClient();
  let currentSection = "";

  await client.connect(DAEMON_URL, (ev) => {
    switch (ev.type) {
      case "turn.started":
        currentSection = "";
        console.log(`\n● ${ev.agent} (${ev.model})${ev.subagentId ? ` [sub:${ev.subagentId}]` : ""}`);
        break;
      case "section.delta":
        if (currentSection !== ev.displayPath) {
          currentSection = ev.displayPath;
          console.log(`\n── ${ev.displayPath} ──`);
        }
        process.stdout.write(ev.delta);
        break;
      case "tool.started":
        console.log(`\n⚙ [${ev.tool.tool}] ${ev.tool.title}`);
        break;
      case "tool.backgrounded":
        console.log(`\n⏳ backgrounded (${ev.toolId}) → ${ev.logPath}`);
        break;
      case "tool.finished":
        console.log(`\n✓ [${ev.tool.tool}] ${ev.tool.title} (${ev.tool.status})`);
        break;
      case "subagent.spawned":
        console.log(`\n↳ delegated to ${ev.model} [sub:${ev.subagentId}]`);
        break;
      case "subagent.finished":
        console.log(`\n↲ subagent [sub:${ev.subagentId}] finished`);
        break;
      case "note.injected":
        console.log(`\n[note] ${ev.note.replace(/\n/g, " ")}`);
        break;
      case "compaction.finished":
        console.log(`\n[compacted ${ev.compactedEntries} entries]`);
        break;
      case "turn.finished": {
        const cache = ev.cacheStats
          ? ` | cache hit: ${Math.round(ev.cacheStats.cacheHitRate * 100)}% (read ${ev.cacheStats.cacheReadTokens})`
          : "";
        const err = ev.error ? ` | ERROR: ${ev.error}` : "";
        console.log(`\n■ done${cache}${err}\n`);
        break;
      }
    }
  });

  await client.call("auth.hello", {
    token,
    client: { name: hostname().slice(0, 64) || "teacode CLI", kind: "cli", capabilities: [] },
  });

  const models = await client.call<ModelInfo[]>("models.list");
  console.log(`Connected to ${DAEMON_URL}`);
  console.log(
    `Detected models (${models.length}): ${models.slice(0, 6).map((m) => `@${m.agentAlias}(${m.id})`).join(", ") || "none"}`,
  );

  const session = await client.call<SessionSummary>("session.create", { cwd: process.cwd() });
  await client.call("session.subscribe", { id: session.id });
  console.log(`Session ${session.id} ready. Type a message, or /models /pin <path> /unpin <path> /compact /stop /quit\n`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  rl.prompt();

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      rl.prompt();
      return;
    }

    try {
      if (trimmed === "/quit" || trimmed === "/exit") {
        client.close();
        rl.close();
        process.exit(0);
      } else if (trimmed === "/models") {
        const list = await client.call<ModelInfo[]>("models.list", { refresh: true });
        for (const m of list) {
          const limits = m.usageLimits?.map((u) => `${u.label}:${u.remainingPercent ?? "?"}%`).join(", ");
          console.log(`  @${m.agentAlias}  ${m.provider}/${m.id}  [${m.transport}]${limits ? ` (${limits})` : ""}`);
        }
      } else if (trimmed === "/stop") {
        await client.call("chat.stop", { sessionId: session.id });
      } else if (trimmed === "/compact") {
        await client.call("compaction.run", { sessionId: session.id });
      } else if (trimmed.startsWith("/pin ")) {
        await client.call("section.pin", {
          sessionId: session.id,
          sectionPath: trimmed.slice(5).trim(),
        });
      } else if (trimmed.startsWith("/unpin ")) {
        await client.call("section.unpin", {
          sessionId: session.id,
          sectionPath: trimmed.slice(7).trim(),
        });
      } else {
        await client.call("chat.send", { sessionId: session.id, text: trimmed });
      }
    } catch (err: unknown) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }

    rl.prompt();
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
