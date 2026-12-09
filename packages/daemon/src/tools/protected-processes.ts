import { imageBase, nameTargetMatches, scanKillCommand, type KillIntent } from "./kill-scan.ts";

/**
 * The processes teacode itself runs on, as context for whoever reviews an
 * agent's action (Auto review's reviewer, the user's card in Manual
 * approvals). Never a refusal of its own: Unrestricted gates nothing, and in
 * the other modes the reviewer or the user decides. The list:
 *
 * - the teacode daemon and the processes that started it (the tray, the
 *   desktop client, a stack launcher);
 * - the model servers behind configured endpoints (the owners of their local
 *   listening ports, what those started, and the launcher right above);
 * - Ollama and llama-server wherever they run;
 * - the owner's own list (settings `protectedProcesses`: PIDs or image names).
 *
 * Incident c17193b2: a Strata agent ran `taskkill //PID 9480 //F; taskkill
 * //PID 14016 //F` on the model server it was running on.
 */

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** Image name, e.g. `python.exe`. */
  name: string;
  commandLine: string;
}

export interface ProtectedEntry {
  pid: number;
  name: string;
  /** Why it is protected, for the agent and the UI: "teacode's daemon", "Strata's model server (port 18451)". */
  label: string;
  /** Set for a model server: the endpoint port it listens on (or its child/parent does). */
  port?: number;
}

/** A local model endpoint whose server is protected. */
export interface EndpointRef {
  label: string;
  baseUrl: string;
}

/** Image names always protected while running, with what they are. */
export const BUILTIN_PROTECTED_NAMES: ReadonlyArray<{ name: string; label: string }> = [
  { name: "ollama", label: "Ollama" },
  { name: "ollama app", label: "Ollama" },
  { name: "llama-server", label: "llama-server" },
];

/** Processes never treated as a launcher worth protecting: the OS's own roots. */
const SYSTEM_ROOTS = new Set([
  "system",
  "system idle process",
  "idle",
  "smss",
  "csrss",
  "wininit",
  "winlogon",
  "services",
  "svchost",
  "explorer",
  "sihost",
  "userinit",
  "lsass",
  "init",
  "systemd",
  "launchd",
  "kernel_task",
  "sshd",
  "login",
]);

/** The port of a loopback URL, or null for a remote one (its server isn't on this machine). */
export function localPort(baseUrl: string): number | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(host) && !host.startsWith("127.")) return null;
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/** A user list entry: a PID or an image name (wildcards allowed). */
export function parseUserEntry(raw: string): { pid: number } | { name: string } | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t) > 0 ? { pid: Number(t) } : null;
  return { name: t };
}

export interface ResolveInputs {
  /** The daemon's PID (process.pid). */
  selfPid: number;
  procs: ProcessRow[];
  /** Listening port -> owning PIDs. */
  portOwners: Map<number, number[]>;
  endpoints: EndpointRef[];
  /** settings `protectedProcesses`. */
  userEntries: string[];
  builtinNames?: ReadonlyArray<{ name: string; label: string }>;
}

/**
 * The protected processes, from a process table snapshot. Pure, so the rules
 * are tested without a real process table.
 */
export function resolveProtected(inputs: ResolveInputs): ProtectedEntry[] {
  const byPid = new Map(inputs.procs.map((p) => [p.pid, p]));
  const children = new Map<number, ProcessRow[]>();
  for (const p of inputs.procs) {
    if (p.ppid === p.pid) continue;
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const out = new Map<number, ProtectedEntry>();
  const add = (pid: number, label: string, port?: number) => {
    if (pid <= 0 || out.has(pid)) return;
    const row = byPid.get(pid);
    out.set(pid, { pid, name: row?.name ?? "", label, ...(port !== undefined ? { port } : {}) });
  };
  const isRoot = (row: ProcessRow | undefined) => !row || row.pid <= 4 || SYSTEM_ROOTS.has(imageBase(row.name));
  const descendants = (pid: number, label: string, port?: number, depth = 0) => {
    if (depth > 6) return;
    for (const c of children.get(pid) ?? []) {
      if (out.has(c.pid)) continue;
      add(c.pid, label, port);
      descendants(c.pid, label, port, depth + 1);
    }
  };

  // The daemon and every process above it, up to the OS's own.
  add(inputs.selfPid, "teacode's daemon");
  let cur = byPid.get(inputs.selfPid);
  for (let hops = 0; cur && hops < 12; hops++) {
    const parent = byPid.get(cur.ppid);
    if (!parent || parent.pid === cur.pid || isRoot(parent)) break;
    add(parent.pid, /teacode/i.test(parent.name) ? "teacode's desktop app" : "the launcher teacode's daemon runs under");
    cur = parent;
  }

  // Model servers: whoever listens on an endpoint's local port, what it started, and the launcher above it.
  for (const ep of inputs.endpoints) {
    const port = localPort(ep.baseUrl);
    if (port === null) continue;
    for (const owner of inputs.portOwners.get(port) ?? []) {
      if (owner === inputs.selfPid) continue;
      const label = `${ep.label}'s model server (port ${port})`;
      add(owner, label, port);
      descendants(owner, label, port);
      const parent = byPid.get(byPid.get(owner)?.ppid ?? -1);
      if (parent && !isRoot(parent) && parent.pid !== inputs.selfPid && !isShellOfDaemon(parent, inputs.selfPid, byPid)) {
        add(parent.pid, `the launcher of ${ep.label}'s model server (port ${port})`, port);
      }
    }
  }

  for (const { name, label } of inputs.builtinNames ?? BUILTIN_PROTECTED_NAMES) {
    // One an agent started in its own shell is its to stop (`tc stop`); only the user's own are protected.
    for (const p of inputs.procs) if (imageBase(p.name) === name && !isShellOfDaemon(p, inputs.selfPid, byPid)) add(p.pid, label);
  }

  for (const raw of inputs.userEntries) {
    const entry = parseUserEntry(raw);
    if (!entry) continue;
    if ("pid" in entry) add(entry.pid, "on your protected list");
    else {
      for (const p of inputs.procs) {
        if (nameTargetMatches({ pattern: entry.name, mode: /[*?]/.test(entry.name) ? "glob" : "exact", fullCommand: false }, p.name, p.commandLine)) {
          add(p.pid, "on your protected list");
        }
      }
    }
  }
  return [...out.values()];
}

/** A process under the daemon (an agent's own shell): never protected as a launcher. */
function isShellOfDaemon(row: ProcessRow, selfPid: number, byPid: Map<number, ProcessRow>): boolean {
  let cur: ProcessRow | undefined = row;
  for (let hops = 0; cur && hops < 20; hops++) {
    if (cur.ppid === selfPid) return true;
    if (cur.ppid === cur.pid) return false;
    cur = byPid.get(cur.ppid);
  }
  return false;
}

/** The protected entries a kill would reach. */
export function protectedHits(intents: KillIntent[], entries: ProtectedEntry[], procs: ProcessRow[]): ProtectedEntry[] {
  if (intents.length === 0 || entries.length === 0) return [];
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const hits = new Map<number, ProtectedEntry>();
  const ancestors = (pid: number): Set<number> => {
    const set = new Set<number>();
    let cur = byPid.get(pid);
    for (let hops = 0; cur && hops < 30 && !set.has(cur.ppid); hops++) {
      set.add(cur.ppid);
      cur = byPid.get(cur.ppid);
    }
    return set;
  };
  for (const intent of intents) {
    for (const e of entries) {
      if (hits.has(e.pid)) continue;
      const row = byPid.get(e.pid);
      const name = row?.name ?? e.name;
      const cmd = row?.commandLine ?? "";
      let hit = intent.all || intent.pids.includes(e.pid);
      if (!hit && intent.tree && intent.pids.length > 0) {
        const up = ancestors(e.pid);
        hit = intent.pids.some((p) => up.has(p));
      }
      if (!hit && intent.parentPids.length > 0) hit = intent.parentPids.includes(row?.ppid ?? -1);
      if (!hit && name) hit = intent.names.some((t) => nameTargetMatches(t, name, cmd));
      if (hit) hits.set(e.pid, e);
    }
  }
  return [...hits.values()];
}

function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * One line for the reviewer (and the user's card) on what the command would
 * stop: "9480 is Strata's model server (port 18451), this session's backend".
 */
export function protectedNote(
  hits: ProtectedEntry[],
  ownShells: Array<{ id: string; title?: string }>,
  opts: { all?: boolean; backendPort?: number } = {},
): string {
  const groups = new Map<string, number[]>();
  for (const h of hits) {
    const label = h.port !== undefined && h.port === opts.backendPort ? `${h.label}, this session's backend` : h.label;
    const list = groups.get(label) ?? [];
    list.push(h.pid);
    groups.set(label, list);
  }
  const parts = [...groups].map(([label, pids]) => `${joinAnd(pids.map(String))} ${pids.length === 1 ? "is" : "are"} ${label}`);
  const what = opts.all ? `That would stop every process, and ${joinAnd(parts)}` : joinAnd(parts);
  const shells = ownShells.length ? ` The agent's own shells: ${ownShells.map((s) => s.id).join(", ")} (\`tc stop\`).` : "";
  return `Stops a process teacode depends on: ${what}.${shells}`;
}

export interface ProcessSnapshot {
  procs: ProcessRow[];
  portOwners: Map<number, number[]>;
  at: number;
}

/** Reads the process table and listening ports (one PowerShell call on Windows; ps + lsof elsewhere). */
export async function readProcessSnapshot(ports: number[]): Promise<ProcessSnapshot> {
  if (process.platform === "win32") return readWindowsSnapshot(ports);
  return readPosixSnapshot(ports);
}

async function run(argv: string[], timeoutMs = 8_000): Promise<string> {
  try {
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const text = await new Response(proc.stdout).text();
    clearTimeout(timer);
    await proc.exited;
    return text;
  } catch {
    return "";
  }
}

async function readWindowsSnapshot(ports: number[]): Promise<ProcessSnapshot> {
  const portList = ports.length ? ports.join(",") : "0";
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$p = Get-CimInstance Win32_Process | ForEach-Object { @{ i = [int]$_.ProcessId; p = [int]$_.ParentProcessId; n = [string]$_.Name; c = [string]$_.CommandLine } }",
    `$l = Get-NetTCPConnection -State Listen -LocalPort ${portList} | ForEach-Object { @{ port = [int]$_.LocalPort; pid = [int]$_.OwningProcess } }`,
    "@{ procs = @($p); ports = @($l) } | ConvertTo-Json -Depth 4 -Compress",
  ].join("; ");
  const text = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], 15_000);
  const procs: ProcessRow[] = [];
  const portOwners = new Map<number, number[]>();
  try {
    const parsed = JSON.parse(text) as { procs?: Array<{ i: number; p: number; n: string; c: string }>; ports?: Array<{ port: number; pid: number }> };
    for (const r of parsed.procs ?? []) procs.push({ pid: r.i, ppid: r.p, name: r.n ?? "", commandLine: r.c ?? "" });
    for (const r of parsed.ports ?? []) {
      const list = portOwners.get(r.port) ?? [];
      if (!list.includes(r.pid)) list.push(r.pid);
      portOwners.set(r.port, list);
    }
  } catch {
    // No table: still known are the daemon's own PID and the user's PIDs.
  }
  return { procs, portOwners, at: Date.now() };
}

async function readPosixSnapshot(ports: number[]): Promise<ProcessSnapshot> {
  const procs: ProcessRow[] = [];
  const text = await run(["ps", "-axo", "pid=,ppid=,comm=,args="]);
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3]!.replace(/^.*\//, ""), commandLine: m[4] ?? "" });
  }
  const portOwners = new Map<number, number[]>();
  if (ports.length) {
    const lsof = await run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]);
    let pid = 0;
    for (const line of lsof.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n")) {
        const port = Number(/:(\d+)$/.exec(line)?.[1] ?? 0);
        if (ports.includes(port)) {
          const list = portOwners.get(port) ?? [];
          if (!list.includes(pid)) list.push(pid);
          portOwners.set(port, list);
        }
      }
    }
  }
  return { procs, portOwners, at: Date.now() };
}

export interface ProtectedSources {
  endpoints: () => EndpointRef[];
  userEntries: () => string[];
}

export interface ProtectedTargets {
  hits: ProtectedEntry[];
  note: string;
}

/**
 * As the daemon runs it: scans each command, and only for one that
 * kills does it look at the process table (a cached snapshot, a few seconds
 * old at most).
 */
export class ProtectedProcesses {
  private snapshot: ProcessSnapshot | null = null;
  private pending: Promise<ProcessSnapshot> | null = null;

  constructor(
    private readonly sources: ProtectedSources,
    private readonly opts: {
      selfPid?: number;
      /** Replaces the real process table (tests). */
      readSnapshot?: (ports: number[]) => Promise<ProcessSnapshot>;
      maxAgeMs?: number;
    } = {},
  ) {}

  private ports(): number[] {
    return [...new Set(this.sources.endpoints().map((e) => localPort(e.baseUrl)).filter((p): p is number => p !== null))];
  }

  /** Forget the snapshot (endpoints changed). */
  invalidate(): void {
    this.snapshot = null;
  }

  async current(maxAgeMs = this.opts.maxAgeMs ?? 3_000): Promise<ProcessSnapshot> {
    if (this.snapshot && Date.now() - this.snapshot.at <= maxAgeMs) return this.snapshot;
    if (!this.pending) {
      const read = this.opts.readSnapshot ?? readProcessSnapshot;
      this.pending = read(this.ports()).finally(() => {
        this.pending = null;
      });
    }
    this.snapshot = await this.pending;
    return this.snapshot;
  }

  async entries(maxAgeMs?: number): Promise<{ entries: ProtectedEntry[]; procs: ProcessRow[] }> {
    const snap = await this.current(maxAgeMs);
    const entries = resolveProtected({
      selfPid: this.opts.selfPid ?? process.pid,
      procs: snap.procs,
      portOwners: snap.portOwners,
      endpoints: this.sources.endpoints(),
      userEntries: this.sources.userEntries(),
    });
    return { entries, procs: snap.procs };
  }

  /**
   * Null when the command stops nothing protected; otherwise what it hits, and a note for the reviewer.
   * `ownShells` are listed in it: those are the agent's to stop.
   */
  async targets(
    command: string,
    ctx: { ownShells?: Array<{ id: string; title?: string }>; backendPort?: number } = {},
  ): Promise<ProtectedTargets | null> {
    const intents = scanKillCommand(command);
    if (intents.length === 0) return null;
    const { entries, procs } = await this.entries();
    const hits = protectedHits(intents, entries, procs);
    if (hits.length === 0) return null;
    return {
      hits,
      note: protectedNote(hits, ctx.ownShells ?? [], { all: intents.some((i) => i.all), backendPort: ctx.backendPort }),
    };
  }
}
