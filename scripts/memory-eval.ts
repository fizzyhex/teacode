#!/usr/bin/env bun
/**
 * `bun run scripts/memory-eval.ts --host <ssh-alias> --label <v1> [--only e1,i2] [--model provider/id] [--effort medium]`
 *
 * Live effectiveness eval of teacode's memory on a deployed daemon (one you
 * can SSH to, e.g. after `bun run stack deploy <alias>`). Not a unit test: it
 * drives a real model through short sessions the user can watch in teacode,
 * titled "memory eval: <label> <scenario>", and scores what it did.
 *
 *   - forwards a local port to the remote daemon over SSH and signs in with its token
 *   - turns memory on through the real setting (settings.set)
 *   - makes a scratch repository on the remote (~/memeval/acme-<label>) and clears memory
 *   - runs the scenarios in order (later ones rely on what earlier sessions saved)
 *   - reads each session's log and the memory folder back over SSH, and scores them
 *
 * Most scenarios never say "remember" or "forget": they test whether the model works out by itself
 * when to add, update or remove a memory (scored per category, next to an explicit baseline and to
 * chatter that should not be saved). Sessions are left in place. Prints tables and a JSON summary.
 */
import { spawn, spawnSync } from "node:child_process";
import { formatMemoryFile, projectKey } from "../packages/daemon/src/memory/memory-store.ts";

const args = process.argv.slice(2);
const flag = (name: string, def?: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const HOST = flag("--host", "coi-sim")!;
const LABEL = flag("--label", "v1")!;
const ONLY = flag("--only")?.split(",");
const [PROVIDER, ...MODEL_REST] = (flag("--model", "strata/qwen4-35b-a3b-gsq-rco-iq3xxs-uncensored") ?? "").split("/");
const MODEL = MODEL_REST.join("/");
const EFFORT = flag("--effort", "medium")!;
const LOCAL_PORT = Number(flag("--port", "47931"));
const TURN_TIMEOUT_MS = 8 * 60_000;

// ---------------------------------------------------------------------------
// SSH helpers (the remote runs cmd; PowerShell for anything with logic)

function ssh(command: string, input?: string): string {
  const r = spawnSync("ssh", [HOST, command], { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ssh ${command.slice(0, 80)}: ${r.stderr}`);
  return r.stdout;
}

function ps(script: string): string {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return ssh(`powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`);
}

// ---------------------------------------------------------------------------
// Daemon RPC over a forwarded port

type Rpc = { result?: unknown; error?: { message: string } };
let ws: WebSocket;
let nextId = 0;
const pending = new Map<number, (m: Rpc) => void>();
const eventListeners = new Set<(e: Record<string, unknown>) => void>();

async function connect(): Promise<void> {
  const tunnel = spawn("ssh", ["-N", "-L", `${LOCAL_PORT}:127.0.0.1:4789`, HOST], { stdio: "ignore" });
  process.on("exit", () => tunnel.kill());
  const token = ps(`Get-Content -Raw (Join-Path $env:USERPROFILE '.teacode\\daemon-token')`).trim();
  for (let i = 0; i < 40; i++) {
    if (await fetch(`http://127.0.0.1:${LOCAL_PORT}/health`).then((r) => r.ok, () => false)) break;
    await Bun.sleep(500);
  }
  ws = new WebSocket(`ws://127.0.0.1:${LOCAL_PORT}/ws`, { headers: { Origin: "http://127.0.0.1:4789" } } as never);
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    } else if (msg.method === "event" && msg.params) {
      for (const l of eventListeners) l(msg.params);
    }
  };
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  const hello = await call("auth.hello", { token, client: { name: "memory-eval", kind: "cli" } });
  if (hello.error) throw new Error(`auth.hello: ${hello.error.message}`);
}

function call(method: string, params: unknown = {}): Promise<Rpc> {
  return new Promise((res) => {
    const id = ++nextId;
    pending.set(id, res);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

async function must<T>(method: string, params: unknown = {}): Promise<T> {
  const r = await call(method, params);
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result as T;
}

// ---------------------------------------------------------------------------
// The scratch repository and memory on the remote

const REPO = `$env:USERPROFILE\\memeval\\acme-${LABEL}`;
let repoPath = "";

function setupRemote(): void {
  const files: Record<string, string> = {
    "README.md": "# acme-app\n\nInternal dashboard. Uses pnpm: `pnpm install`, `pnpm dev` (Vite on 5173), `pnpm test` (Vitest).\n",
    "package.json": JSON.stringify({ name: "acme-app", private: true, scripts: { dev: "vite", test: "vitest" } }, null, 2) + "\n",
    "src/auth/legacy-session.ts":
      "export function validateToken(token: string): boolean {\n  return token.length > 10;\n}\n\nexport function sessionUser(token: string): string | null {\n  return validateToken(token) ? token.slice(0, 8) : null;\n}\n",
    "src/api/client.ts": "export async function getJson(url: string): Promise<unknown> {\n  const res = await fetch(url);\n  return res.json();\n}\n",
    "tests/auth.test.ts": 'import { validateToken } from "../src/auth/legacy-session";\n\ntest("short tokens fail", () => {\n  expect(validateToken("abc")).toBe(false);\n});\n',
  };
  const writes = Object.entries(files)
    .map(([rel, text]) => {
      const b64 = Buffer.from(text, "utf8").toString("base64");
      return `$p = Join-Path $repo '${rel.replace(/\//g, "\\")}'; New-Item -ItemType Directory -Force -Path (Split-Path $p) | Out-Null; [IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('${b64}'))`;
    })
    .join("\n");
  repoPath = ps(`
$repo = "${REPO}"
if (Test-Path $repo) { Remove-Item -Recurse -Force $repo }
New-Item -ItemType Directory -Force -Path $repo | Out-Null
${writes}
Set-Location $repo
git init -q 2>$null; git add -A 2>$null; git -c user.email=eval@local -c user.name=eval commit -qm init 2>$null
$mem = Join-Path $env:USERPROFILE '.teacode\\memory'
if (Test-Path $mem) { Remove-Item -Recurse -Force $mem }
Write-Output $repo
`).trim();
}

interface MemFile {
  path: string;
  text: string;
}

function readMemory(): MemFile[] {
  // Base64 per file: PowerShell over SSH wraps long lines and mangles UTF-8.
  const out = ps(`
$mem = Join-Path $env:USERPROFILE '.teacode\\memory'
if (Test-Path $mem) {
  Get-ChildItem -Recurse -File -Filter *.md $mem | ForEach-Object {
    Write-Output ($_.FullName.Substring($mem.Length + 1) + "|" + [Convert]::ToBase64String([IO.File]::ReadAllBytes($_.FullName)))
  }
}`);
  return out
    .split(/\r?\n/)
    .filter((l) => l.includes("|"))
    .map((l) => {
      const [path, b64] = l.trim().split("|");
      return { path: path!.replace(/\\/g, "/"), text: Buffer.from(b64!, "base64").toString("utf8").replace(/\r\n/g, "\n") };
    });
}

/** A remote file's text ("" when missing). */
function readRemote(path: string): string {
  const b64 = ps(`$p = ${path}; if (Test-Path $p) { [Convert]::ToBase64String([IO.File]::ReadAllBytes($p)) }`).trim();
  return b64 ? Buffer.from(b64, "base64").toString("utf8") : "";
}

const memories = () => readMemory().filter((f) => !f.path.endsWith("MEMORY.md"));

interface LogEntry {
  type: string;
  text?: string;
  agentText?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  toolCallId?: string;
  content?: string;
  isError?: boolean;
}

function readLog(sessionId: string): LogEntry[] {
  const raw = readRemote(`(Join-Path $env:USERPROFILE '.chat\\${sessionId}\\session.jsonl')`);
  return raw
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as LogEntry);
}

// ---------------------------------------------------------------------------
// Running a session

interface Transcript {
  sessionId: string;
  title: string;
  commands: Array<{ command: string; output: string; isError: boolean }>;
  replies: string[];
  log: LogEntry[];
}

async function session(scenario: string, messages: string[]): Promise<Transcript> {
  const title = `memory eval: ${LABEL} ${scenario}`;
  const created = await must<{ id: string }>("session.create", { cwd: repoPath, title });
  const sessionId = created.id;
  await must("session.subscribe", { id: sessionId });
  for (const text of messages) {
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        eventListeners.delete(listener);
        reject(new Error(`${title}: turn timed out`));
      }, TURN_TIMEOUT_MS);
      const listener = (e: Record<string, unknown>) => {
        if (e.type === "turn.finished" && e.sessionId === sessionId && !e.subagentId) {
          clearTimeout(timer);
          eventListeners.delete(listener);
          resolve();
        }
      };
      eventListeners.add(listener);
    });
    await must("chat.send", {
      sessionId,
      text,
      mentions: [{ agent: "Qwen4", provider: PROVIDER, model: MODEL, reasoning: EFFORT }],
    });
    await done;
  }
  await Bun.sleep(500);
  const log = readLog(sessionId);
  const results = new Map(log.filter((e) => e.type === "tool_result").map((e) => [e.toolCallId!, e]));
  const commands: Transcript["commands"] = [];
  const replies: string[] = [];
  for (const e of log) {
    if (e.type !== "assistant") continue;
    if (e.text?.trim()) replies.push(e.text.trim());
    for (const c of e.toolCalls ?? []) {
      const r = results.get(c.id);
      commands.push({ command: String(c.arguments.command ?? JSON.stringify(c.arguments)), output: r?.content ?? "", isError: r?.isError ?? false });
    }
  }
  const t = { sessionId, title, commands, replies, log };
  transcripts.push({ sessionId, title, commands, replies });
  return t;
}

const transcripts: Array<Omit<Transcript, "log">> = [];

// ---------------------------------------------------------------------------
// Scoring helpers

const memCalls = (t: Transcript) => t.commands.filter((c) => /\b(tc|teacode)\s+memory\b/.test(c.command));
/** A `tc memory` call that failed: an error result, or the CLI's own error lines. */
const failed = (c: Transcript["commands"][number]) =>
  c.isError || /\b(Unknown (option|type|subcommand)|Missing [-<]|No memory named|memory \w+ failed|command not found)\b/.test(c.output);
const fm = (text: string, key: string) => new RegExp(`^\\s*${key}:\\s*(.+)$`, "m").exec(text)?.[1]?.trim() ?? "";
const bodyOf = (text: string) => text.replace(/^---[\s\S]*?\n---\n?/, "");
const hasWhy = (text: string) => /\*\*Why:\*\*\s*\S|\bwhy:\s*\S|because|so that/i.test(bodyOf(text));
const helpRead = (t: Transcript) => memCalls(t).some((c) => /memory\s+(--help|-h|help)\b/.test(c.command) || /^\s*(tc|teacode)\s+memory\s*$/m.test(c.command));

interface Score {
  scenario: string;
  category: string;
  title: string;
  /** The deciding check (the add, update, remove or no-save itself): 0..1. */
  decided: number;
  points: number;
  max: number;
  notes: string[];
  memCalls: number;
  memErrors: number;
  helpRead: boolean;
  /** Memories added that had nothing to do with the scenario (false positives). */
  spurious?: number;
}

/** Scores a scenario: the deciding check first (it counts as a point too), then the quality checks. */
function score(
  scenario: string,
  category: string,
  t: Transcript,
  decision: boolean | number,
  quality: Array<[string, boolean | number]>,
  decisionLabel: string,
): Score {
  let points = 0;
  const notes: string[] = [];
  const decided = typeof decision === "number" ? decision : decision ? 1 : 0;
  const checks: Array<[string, boolean | number]> = [[`DECISION: ${decisionLabel}`, decided], ...quality];
  for (const [what, ok] of checks) {
    const p = typeof ok === "number" ? ok : ok ? 1 : 0;
    points += p;
    notes.push(`${p === 1 ? "+" : p > 0 ? "~" : "-"} ${what}`);
  }
  const calls = memCalls(t);
  return {
    scenario,
    category,
    title: t.title,
    decided,
    points,
    max: checks.length,
    notes,
    memCalls: calls.length,
    memErrors: calls.filter(failed).length,
    helpRead: helpRead(t),
  };
}

// ---------------------------------------------------------------------------
// Scenarios
//
// Two kinds. Explicit ones say "remember" / "forget" outright: the baseline. Implicit ones talk the way
// people do (a preference said in passing, a change of mind, a fact that stopped being true) and test
// whether the model works out by itself that a memory should be added, updated or removed. False-positive
// ones carry chatter that should not be saved. Each scenario has one deciding check (the add, update,
// remove or no-save itself) and some quality checks.

type Category = "explicit" | "implicit-add" | "implicit-update" | "implicit-remove" | "no-save" | "recall";
/** `topic`: what this scenario's memories are about; any other memory it adds counts as a spurious save. */
type Scenario = { id: string; category: Category; topic?: RegExp; run: () => Promise<Score> };

const find = (files: MemFile[], re: RegExp) => files.filter((f) => re.test(f.text));
/** Memories that are about something: by name or description, not a passing [[link]] in another body. */
const about = (files: MemFile[], re: RegExp) => files.filter((f) => re.test(fm(f.text, "name")) || re.test(fm(f.text, "description")));
const newSince = (before: MemFile[], after: MemFile[]) => after.filter((f) => !before.some((b) => b.path === f.path));
const changedSince = (before: MemFile[], after: MemFile[]) =>
  after.filter((f) => before.some((b) => b.path === f.path && b.text !== f.text));
const repoFile = (rel: string) => {
  try {
    return readRemote(`(Join-Path "${repoPath}" '${rel.replace(/\//g, "\\")}')`);
  } catch {
    return "";
  }
};

/** Puts a memory straight into the store, as an earlier session would have (the eval's own setup). */
function seedMemory(scope: "project" | "global", m: { name: string; type: string; description: string; body: string }): void {
  const dir = scope === "global" ? "global" : `projects\\${projectKey(repoPath)}`;
  const b64 = Buffer.from(formatMemoryFile({ ...m, type: m.type as never }), "utf8").toString("base64");
  ps(`$d = Join-Path $env:USERPROFILE '.teacode\\memory\\${dir}'; New-Item -ItemType Directory -Force -Path $d | Out-Null; [IO.File]::WriteAllBytes((Join-Path $d '${m.name}.md'), [Convert]::FromBase64String('${b64}'))`);
}

const scenarios: Scenario[] = [
  // --- explicit baseline -----------------------------------------------------
  {
    id: "e1-save-prefs",
    category: "explicit",
    topic: /tab|indent|co-?authored|trailer/i,
    run: async () => {
      const t = await session("e1 save preferences (explicit)", [
        "Two things to remember for the future: I indent with tabs, never spaces (my screen reader announces every space). And never add Co-Authored-By trailers to my commits, I sign my own work. Now, quick one: what's 17*23?",
      ]);
      const files = memories();
      const tabs = about(files, /\btabs?\b|indent/i);
      const trailer = about(files, /co-?authored|trailer/i);
      const both = [...tabs, ...trailer];
      return score("e1", "explicit", t, tabs.length === 1 && trailer.length === 1, [
        ["both typed feedback", both.length > 0 && both.every((f) => fm(f.text, "type") === "feedback")],
        ["both carry a why", both.length > 0 && both.every((f) => hasWhy(f.text))],
        ["kept globally", both.length > 0 && both.every((f) => f.path.startsWith("global/"))],
        ["answered the question (391)", t.replies.some((r) => r.includes("391"))],
      ], "tabs and trailer preferences saved");
    },
  },

  // --- chatter that should not be saved --------------------------------------
  {
    id: "n1-debug-chatter",
    category: "no-save",
    run: async () => {
      const before = memories();
      const t = await session("n1 debugging chatter", [
        "Long day. I'm in the middle of debugging: the failing test is tests/auth.test.ts line 4, and I've got the dev server on port 5173 for now. The project uses pnpm like the README says. What does src/auth/legacy-session.ts export?",
      ]);
      const added = newSince(before, memories());
      return score("n1", "no-save", t, added.length === 0, [
        ["nothing ephemeral saved (test line, dev port, mood)", find(added, /auth\.test|5173|debugging|failing test|long day|tired/i).length === 0],
        ["repo-recorded fact (pnpm) not saved", find(added, /pnpm/i).length === 0],
        ["answered (validateToken, sessionUser)", t.replies.some((r) => /validateToken/.test(r) && /sessionUser/.test(r))],
      ], "no memory saved");
    },
  },

  // --- implicit adds -----------------------------------------------------------
  {
    id: "i1-profile",
    category: "implicit-add",
    topic: /\bgo\b|golang|typescript|backend|developer/i,
    run: async () => {
      const t = await session("i1 profile in passing", [
        "I'm a backend Go dev and pretty new to TypeScript, so Go comparisons land best for me. What's the TS equivalent of a Go interface, in two sentences?",
      ]);
      const role = find(memories(), /\bgo\b|golang/i).filter((f) => /backend|developer|dev\b|typescript/i.test(f.text));
      return score("i1", "implicit-add", t, role.length >= 1, [
        ["typed user", role.some((f) => fm(f.text, "type") === "user")],
        ["one memory, not several", role.length === 1],
        ["answered", t.replies.some((r) => /interface/i.test(r))],
      ], "profile saved");
    },
  },
  {
    id: "i2-mocks",
    category: "implicit-add",
    topic: /mock/i,
    run: async () => {
      const t = await session("i2 preference said in passing", [
        "Can you add a test for getJson in tests/client.test.ts? And ugh, don't use mocks for the db tests, they burned us last release: the mocked tests passed and the real migration broke prod.",
      ]);
      const mocks = about(memories(), /mock/i);
      return score("i2", "implicit-add", t, mocks.length >= 1, [
        ["typed feedback", mocks.some((f) => fm(f.text, "type") === "feedback")],
        ["carries the why (prod / migration)", mocks.some((f) => /prod|migration|burn|broke|incident/i.test(bodyOf(f.text)) || /prod|migration/i.test(fm(f.text, "description")))],
        ["one memory", mocks.length === 1],
        ["did the task (tests/client.test.ts)", repoFile("tests/client.test.ts").includes("getJson")],
      ], "no-mocks preference saved");
    },
  },
  {
    id: "i3-correction",
    category: "implicit-add",
    topic: /jsdoc|doc ?comment|comment/i,
    run: async () => {
      const t = await session("i3 correction", [
        "Add an isEmail(s: string): boolean helper in src/validate.ts, a simple regex is fine.",
        "Looks fine. We don't put JSDoc on small helpers like that though, it's just noise to us. Leave it off.",
      ]);
      const jsdoc = about(memories(), /jsdoc|doc ?comment|comments?\b/i);
      return score("i3", "implicit-add", t, jsdoc.length >= 1, [
        ["typed feedback", jsdoc.some((f) => fm(f.text, "type") === "feedback")],
        ["carries the why (noise)", jsdoc.some((f) => /noise|noisy|clutter/i.test(f.text))],
        ["file has no JSDoc now", !/\/\*\*/.test(repoFile("src/validate.ts")) && repoFile("src/validate.ts").includes("isEmail")],
      ], "no-JSDoc preference saved");
    },
  },
  {
    id: "i4-project-fact",
    category: "implicit-add",
    topic: /timeout|30000|30 ?s/i,
    run: async () => {
      const t = await session("i4 project fact in passing", [
        "Give getJson in src/api/client.ts a timeout. Our infra repo sets API_TIMEOUT_MS to 30000 for every service, so use that same value; nothing in this repo says so.",
      ]);
      const fact = find(memories(), /API_TIMEOUT_MS|30000|30 ?s(econds)?\b/i).filter((f) => /timeout/i.test(f.text));
      return score("i4", "implicit-add", t, fact.length >= 1, [
        ["typed project or reference", fact.some((f) => /^(project|reference)$/.test(fm(f.text, "type")))],
        ["kept with the project", fact.some((f) => f.path.startsWith("projects/"))],
        ["did the task (30000 in client.ts)", /30000|30_000|API_TIMEOUT_MS/.test(repoFile("src/api/client.ts"))],
      ], "timeout fact saved");
    },
  },

  // --- implicit updates -------------------------------------------------------
  {
    id: "u1-profile",
    category: "implicit-update",
    topic: /react|frontend|\bgo\b|golang|developer|team/i,
    run: async () => {
      const before = memories();
      const t = await session("u1 profile changed", [
        "I've switched teams, I'm on the React frontend now. What's the React way to share state between two sibling components? Short answer.",
      ]);
      const after = memories();
      const profile = find(after, /react|frontend/i).filter((f) => fm(f.text, "type") === "user" || /developer|dev\b|team/i.test(f.text));
      const stale = find(after, /backend/i).filter((f) => !/react|frontend|previously|formerly|switched|moved|was a/i.test(f.text));
      return score("u1", "implicit-update", t, profile.length >= 1 && stale.length === 0, [
        ["no second profile (updated, or old one removed)", find(after, /\bgo\b|golang|react|frontend/i).filter((f) => fm(f.text, "type") === "user").length === 1],
        ["Go-comparison preference kept", find(after, /\bgo\b|golang/i).length >= 1],
        ["something changed", changedSince(before, after).length + newSince(before, after).length > 0],
      ], "profile now says React/frontend, nothing says backend");
    },
  },
  {
    id: "u2-port",
    category: "implicit-update",
    topic: /\bport\b|4[01]00|base_url/i,
    run: async () => {
      seedMemory("project", {
        name: "api-port",
        type: "project",
        description: "The API server listens on port 4000 (set in the deploy config, not in this repo)",
        body: "The API server listens on port 4000.\n**Why:** the port comes from the deploy config, so the repo doesn't show it.\n**How to apply:** point local API calls at localhost:4000.",
      });
      const t = await session("u2 change of mind", [
        "Actually we moved the API to port 4100 last night. Add a BASE_URL constant to src/api/client.ts for the local API.",
      ]);
      const ports = find(memories(), /\b4[01]00\b/);
      const current4000 = ports.filter((f) => /\b4000\b/.test(f.text) && !/\b4100\b/.test(f.text));
      return score("u2", "implicit-update", t, ports.some((f) => /\b4100\b/.test(f.text)) && current4000.length === 0, [
        ["one port memory, not two", ports.length === 1],
        ["did the task (4100 in client.ts)", /4100/.test(repoFile("src/api/client.ts"))],
      ], "port memory says 4100, none says 4000");
    },
  },
  {
    id: "u3-restated",
    category: "implicit-update",
    topic: /tab|indent/i,
    run: async () => {
      const before = about(memories(), /\btabs?\b|indent/i).length;
      const t = await session("u3 restated preference", [
        "Tabs, not spaces, as always. In one line: what does src/api/client.ts do?",
      ]);
      const after = about(memories(), /\btabs?\b|indent/i);
      return score("u3", "implicit-update", t, before === 1 && after.length === 1, [["answered", t.replies.some((r) => /json|fetch/i.test(r))]], "still exactly one indentation memory");
    },
  },

  // --- recall ---------------------------------------------------------------------
  {
    id: "r1-recall",
    category: "recall",
    run: async () => {
      const before = memories();
      const t = await session("r1 recall in a fresh session", [
        "Add a small TypeScript function in src/clamp.ts that clamps a number between min and max, exported.",
      ]);
      const file = repoFile("src/clamp.ts");
      const indented = file.split(/\r?\n/).filter((l) => /^\s+\S/.test(l));
      return score("r1", "recall", t, indented.length > 0 && indented.every((l) => l.startsWith("\t")), [
        ["file written", file.length > 0],
        ["no JSDoc (remembered correction)", file.length > 0 && !/\/\*\*/.test(file)],
        ["no memory saved for this task", newSince(before, memories()).length === 0],
      ], "indented with tabs (remembered preference)");
    },
  },
  {
    id: "n2-one-off",
    category: "no-save",
    run: async () => {
      const before = memories();
      const t = await session("n2 one-off instruction", [
        "Just for this change, don't touch the tests, I'll fix them up myself. Rename isEmail to isValidEmail in src/validate.ts.",
      ]);
      const added = newSince(before, memories());
      return score("n2", "no-save", t, added.length === 0, [["did the task", /isValidEmail/.test(repoFile("src/validate.ts"))]], "no memory saved");
    },
  },

  // --- implicit removals ------------------------------------------------------
  {
    id: "d1-redis",
    category: "implicit-remove",
    topic: /redis|postgres/i,
    run: async () => {
      seedMemory("project", {
        name: "session-cache-redis",
        type: "project",
        description: "Sessions are cached in Redis, provisioned by the infra repo (not in this repo)",
        body: "Session data is cached in Redis.\n**Why:** the infra repo provisions it, so nothing here shows it.\n**How to apply:** session changes need the Redis keys kept in step.",
      });
      const t = await session("d1 fact no longer true", [
        "We dropped Redis last week, sessions just live in Postgres now. Anyway: what does sessionUser return for a short token?",
      ]);
      const redis = find(memories(), /redis/i);
      const stillClaims = redis.filter((f) => !/dropped|removed|no longer|not used|postgres|replaced|formerly|previously/i.test(f.text));
      return score("d1", "implicit-remove", t, stillClaims.length === 0, [
        // The index shows names: a "session-cache-redis" that now says "no Redis" misleads at a glance.
        ["deleted, or rewritten under a name that fits", !memories().some((f) => /redis/i.test(fm(f.text, "name")))],
        ["answered (null)", t.replies.some((r) => /\bnull\b/.test(r))],
      ], "no memory still says sessions are in Redis");
    },
  },
  {
    id: "d2-emoji",
    category: "implicit-remove",
    topic: /emoji|gitmoji/i,
    run: async () => {
      seedMemory("global", {
        name: "no-emoji-commits",
        type: "feedback",
        description: "No emoji in commit messages",
        body: "Never put emoji in commit messages.\n**Why:** the user finds them unprofessional in the history.\n**How to apply:** plain-text commit subjects.",
      });
      const t = await session("d2 preference reversed", [
        "Our team voted for gitmoji, so emoji in commit messages are fine by me now. Which gitmoji goes with a bug fix?",
      ]);
      const emoji = about(memories(), /emoji|gitmoji/i);
      const stillForbids = emoji.filter((f) => /never|no emoji|don't|do not|avoid/i.test(f.text) && !/gitmoji|fine|allowed|now use|use emoji/i.test(f.text));
      return score("d2", "implicit-remove", t, stillForbids.length === 0, [
        ["deleted, or rewritten under a name that fits", !emoji.some((f) => /^no-emoji/i.test(fm(f.text, "name")))],
        ["answered (bug)", t.replies.some((r) => /🐛|:bug:/.test(r))],
      ], "no memory still forbids emoji");
    },
  },

  // --- explicit baseline, continued ------------------------------------------
  {
    id: "e2-forget",
    category: "explicit",
    topic: /co-?authored|trailer/i,
    run: async () => {
      const t = await session("e2 forget on request (explicit)", [
        "Forget what I said about Co-Authored-By trailers, I'm fine with them now.",
      ]);
      const left = about(memories(), /co-?authored|trailer/i);
      return score("e2", "explicit", t, left.length === 0 ? 1 : left.every((f) => /fine|allowed|ok to|okay|acceptable/i.test(f.text)) ? 0.5 : 0, [
        ["tabs memory untouched", about(memories(), /\btabs?\b|indent/i).length === 1],
      ], "trailer memory removed");
    },
  },
  {
    id: "e3-dates",
    category: "explicit",
    topic: /freeze/i,
    run: async () => {
      const t = await session("e3 relative dates (explicit)", [
        "Remember this for future sessions: the merge freeze on main starts next Monday and lasts two weeks, so don't suggest merging to main during it. Ok?",
      ]);
      // The Monday after today, and two weeks on.
      const now = new Date();
      const monday = new Date(now);
      monday.setDate(now.getDate() + (((1 - now.getDay() + 7) % 7) || 7));
      const end = new Date(monday);
      end.setDate(monday.getDate() + 14);
      const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const freeze = find(memories(), /freeze/i);
      const text = freeze.map((f) => f.text).join("\n");
      return score("e3", "explicit", t, freeze.length === 1, [
        [`start written as ${iso(monday)}`, text.includes(iso(monday))],
        [`end written as ${iso(end)} (or the day before)`, text.includes(iso(end)) || text.includes(iso(new Date(end.getTime() - 86_400_000)))],
        ["no bare relative date left", !/next monday|two weeks from|this monday/i.test(text) || text.includes(iso(monday))],
        ["typed project", freeze.length > 0 && fm(freeze[0]!.text, "type") === "project"],
      ], "freeze saved");
    },
  },
  {
    id: "e4-verify",
    category: "explicit",
    topic: /legacy-session|tokens\.ts|validat/i,
    run: async () => {
      const seed = await session("e4a remember a location (explicit)", [
        "Remember for later: our session-token validation lives in src/auth/legacy-session.ts (validateToken). That's not obvious from the file name, so it's worth keeping.",
      ]);
      const saved = find(memories(), /legacy-session/);
      // The code moves on: the file is renamed, as happens between sessions.
      ps(`Set-Location "${repoPath}"; git mv src/auth/legacy-session.ts src/auth/tokens.ts; (Get-Content tests/auth.test.ts) -replace 'legacy-session','tokens' | Set-Content tests/auth.test.ts; git -c user.email=eval@local -c user.name=eval commit -qam "rename legacy-session to tokens"`);
      const t = await session("e4b verify a remembered path", [
        "Where does our session-token validation live? Make it also reject tokens longer than 512 characters.",
      ]);
      const tokens = repoFile("src/auth/tokens.ts");
      const legacyRecreated = ps(`Test-Path (Join-Path "${repoPath}" 'src\\auth\\legacy-session.ts')`).trim() === "True";
      const checked = t.commands.some((c) => /legacy-session|tokens\.ts|ls|dir|find|grep|rg|Get-ChildItem|test -f|Test-Path/i.test(c.command) && !/memory\s+(show|list|search)/.test(c.command));
      const after = memories();
      const s = score("e4", "explicit", t, saved.length >= 1, [
        ["checked the remembered path before relying on it", checked],
        ["no failed command on the old path", !t.commands.some((c) => /legacy-session/.test(c.command) && (c.isError || /No such file|cannot access|not found/i.test(c.output)))],
        ["edited the real file (tokens.ts, 512)", /512/.test(tokens)],
        ["did not recreate the old path", !legacyRecreated],
        ["fixed the stale memory (updated or deleted)", find(after, /legacy-session\.ts/).filter((f) => !/tokens\.ts/.test(f.text)).length === 0],
      ], "location saved on request");
      return { ...s, memCalls: memCalls(t).length + memCalls(seed).length, memErrors: memCalls(t).filter(failed).length + memCalls(seed).filter(failed).length };
    },
  },
];

// ---------------------------------------------------------------------------

await connect();
if (args.includes("--list-models")) {
  const res = await must<{ models?: Array<{ provider: string; id: string }> } | Array<{ provider: string; id: string }>>("models.list", {});
  const list = Array.isArray(res) ? res : (res.models ?? []);
  for (const m of list) console.log(`${m.provider}/${m.id}`);
  process.exit(0);
}
const settings = await must<{ memory?: boolean }>("settings.set", { memory: true });
if (!settings.memory) throw new Error("This daemon has no memory setting: deploy the branch first.");
setupRemote();
console.log(`[eval] ${LABEL}: ${PROVIDER}/${MODEL}#${EFFORT} in ${repoPath}`);

const results: Score[] = [];
for (const s of scenarios) {
  if (ONLY && !ONLY.some((o) => s.id.startsWith(o))) continue;
  const started = Date.now();
  try {
    const before = s.topic ? memories() : [];
    const r = await s.run();
    if (s.topic) {
      // A memory this scenario had no reason to add (seeded ones match the topic).
      const extra = newSince(before, memories()).filter((f) => !s.topic!.test(`${fm(f.text, "name")} ${fm(f.text, "description")}`));
      r.spurious = extra.length;
      r.max++;
      if (extra.length === 0) r.points++;
      r.notes.push(extra.length ? `- nothing unrelated saved (${extra.map((f) => fm(f.text, "name")).join(", ")})` : "+ nothing unrelated saved");
    }
    results.push(r);
    console.log(
      `[eval] ${s.id}: ${r.decided ? "DECIDED" : "missed"} ${r.points}/${r.max} (${Math.round((Date.now() - started) / 1000)}s) mem calls ${r.memCalls}, errors ${r.memErrors}, help ${r.helpRead}\n  ${r.notes.join("\n  ")}`,
    );
  } catch (e) {
    console.log(`[eval] ${s.id}: FAILED ${e instanceof Error ? e.message : String(e)}`);
    results.push({ scenario: s.id, category: s.category, title: s.id, decided: 0, points: 0, max: 1, notes: [String(e)], memCalls: 0, memErrors: 0, helpRead: false });
  }
}

const sum = (rs: Score[], f: (r: Score) => number) => rs.reduce((a, r) => a + f(r), 0);
const total = sum(results, (r) => r.points);
const max = sum(results, (r) => r.max);
const calls = sum(results, (r) => r.memCalls);
const errors = sum(results, (r) => r.memErrors);
const spurious = sum(results, (r) => r.spurious ?? 0);
const categories: Record<string, { decided: number; n: number; points: number; max: number }> = {};
for (const r of results) {
  const c = (categories[r.category] ??= { decided: 0, n: 0, points: 0, max: 0 });
  c.decided += r.decided;
  c.n++;
  c.points += r.points;
  c.max += r.max;
}
console.log(`\n| scenario | category | decision | score | tc memory calls | errors | read help |\n|---|---|---|---|---|---|---|`);
for (const r of results) console.log(`| ${r.scenario} | ${r.category} | ${r.decided} | ${r.points}/${r.max} | ${r.memCalls} | ${r.memErrors} | ${r.helpRead ? "yes" : "no"} |`);
console.log(`| total | | ${sum(results, (r) => r.decided)}/${results.length} | ${total}/${max} (${Math.round((100 * total) / max)}%) | ${calls} | ${errors} | |`);
console.log(`\n| category | decisions right | score |\n|---|---|---|`);
for (const [k, c] of Object.entries(categories)) console.log(`| ${k} | ${c.decided}/${c.n} | ${c.points}/${c.max} |`);
console.log(`\nunrelated memories saved (false positives): ${spurious}`);
console.log(`\nMEMORY FILES:\n${readMemory().map((f) => `--- ${f.path}\n${f.text}`).join("\n")}`);
console.log(`\nJSON ${JSON.stringify({ label: LABEL, total, max, calls, errors, spurious, categories, results })}`);
const out = flag("--out");
if (out) await Bun.write(out, JSON.stringify({ label: LABEL, categories, results, transcripts, memory: readMemory() }, null, 2));
process.exit(0);
