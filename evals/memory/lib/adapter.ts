// The memory adapter: the ONLY place that knows how teacode's memory is switched on and off, pointed
// at a folder, frozen and measured.
//
// Memory is a per-device setting (`settings.set { memory }`, Settings > Devices > This device) and lives
// under `<TEACODE_HOME>/memory/`: `global/` (user and feedback notes: the owner's own, shared by every
// project) and `projects/<key>/` (one folder per project; the key comes from the session's project
// folder, which here is the cell's work folder, so every cell has its own project memory).
//
// Isolation. Project memory is per cell already. Global memory is not, and on a real daemon it holds
// the owner's real notes. So the first memory condition moves `global/` aside (to
// `memory/.eval-backup-<runId>/global`, with a marker), every cell starts with an empty `global/`, and
// `restore` puts the owner's notes back. Don't let other sessions save global memory while a run is
// going: whatever the eval leaves in `global/` is thrown away at the end. If a run dies, `bun
// evals/memory/run.ts memory-restore` puts the backup back.
//
// The procedure layer (`tc proc`, `procedure` memory type, `map.md`, `tc memory consolidate`) is built in
// another worktree. Conditions `notes+procedures` and `+consolidation` stay stubbed (NotWired) behind
// `--enable-procedures` until it lands; see TODO(procedures).
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scopesFor } from "../../../packages/daemon/src/memory/memory-store.ts";

export type ConditionId = "none" | "notes" | "notes+procedures" | "+consolidation";

export interface Condition {
  id: ConditionId;
  label: string;
  /** Memory (`tc memory`) is on for the daemon. */
  memory: boolean;
  /** Procedures (`tc proc`) and the map are on. Not built yet: the adapter must refuse until they are. */
  procedures: boolean;
  /** A consolidation pass runs after these Phase A tasks (by index, 1-based: after the 4th, 8th, 12th ...). */
  consolidateEvery?: number;
}

export const CONDITIONS: Record<ConditionId, Condition> = {
  none: { id: "none", label: "no memory", memory: false, procedures: false },
  notes: { id: "notes", label: "notes memory", memory: true, procedures: false },
  "notes+procedures": { id: "notes+procedures", label: "notes + map + procedures", memory: true, procedures: true },
  "+consolidation": { id: "+consolidation", label: "notes + procedures + consolidation", memory: true, procedures: true, consolidateEvery: 4 },
};

export function parseCondition(id: string): Condition {
  const c = (CONDITIONS as Record<string, Condition | undefined>)[id];
  if (!c) throw new Error(`Unknown condition "${id}". Known: ${Object.keys(CONDITIONS).join(", ")}`);
  return c;
}

export class NotWired extends Error {
  constructor(what: string) {
    super(`memory adapter: ${what} is not wired yet (the procedure layer is built in another worktree). Fill in the TODO(procedures) blocks in evals/memory/lib/adapter.ts, or leave --enable-procedures off.`);
  }
}

export interface DaemonInfo {
  url: string;
  /** An authenticated RPC call, for settings the memory system exposes over RPC. */
  call: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
}

export interface CellInfo {
  runId: string;
  condition: Condition;
  /** Model label, e.g. "qwen4". */
  model: string;
  /** The cell's work folder (session cwd): the "workspace" memory belongs to. */
  workdir: string;
  /** The cell's own scratch folder for memory snapshots and archives. */
  cellDir: string;
}

export interface MemoryStats {
  files: number;
  bytes: number;
  /** Extra counters the memory system reports (snapshot tokens, procedure states, ...). */
  extra?: Record<string, number>;
}

export interface MemoryHandle {
  /** This cell's project memory folder (null when the condition has no memory). */
  dir: string | null;
  /** The global memory folder (shared by every project on the daemon; emptied per cell). */
  globalDir?: string | null;
}

export interface MemoryAdapter {
  readonly name: string;
  /** Once, before anything else: where this run's backups and archives go. */
  begin(ctx: { runId: string; outDir: string }): void;
  /** Before any session starts: throw if this condition can't run (so a stub fails now, not after an hour). */
  preflight(cond: Condition): void;
  prepareCondition(cond: Condition, daemon: DaemonInfo): Promise<void>;
  openCell(cell: CellInfo, daemon: DaemonInfo): Promise<MemoryHandle>;
  stats(handle: MemoryHandle): Promise<MemoryStats>;
  freeze(handle: MemoryHandle, cell: CellInfo): Promise<void>;
  /** Make memory exactly the frozen snapshot again (before a Phase B task; and after it, to discard its writes). */
  restoreFrozen(handle: MemoryHandle, cell: CellInfo): Promise<void>;
  reviewHint(cond: Condition): string;
  consolidate(handle: MemoryHandle, cell: CellInfo, daemon: DaemonInfo, afterTask: string): Promise<void>;
  /** Put the daemon's global memory setting back as it was before the run. */
  restore(daemon: DaemonInfo): Promise<void>;
}

function folderStats(dir: string | null): MemoryStats {
  if (!dir || !existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        files++;
        bytes += st.size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

const BACKUP_MARKER = ".eval-backup.json";

function copyDir(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  if (existsSync(from)) cpSync(from, to, { recursive: true });
}

interface SettingsLike {
  memory?: boolean;
  memoryDir?: string;
}

/**
 * The adapter for teacode's memory (packages/daemon/src/memory). Conditions that need the procedure
 * layer throw NotWired unless `procedures` (the --enable-procedures flag) says it has landed AND the
 * TODO(procedures) blocks are filled in.
 */
export class TeacodeMemoryAdapter implements MemoryAdapter {
  readonly name = "teacode memory (settings.set memory, <home>/memory)";
  private runId = "";
  private outDir = "";
  private previous: boolean | undefined;
  private memoryDir: string | undefined;
  private backup: string | undefined;

  constructor(private readonly opts: { procedures: boolean } = { procedures: false }) {}

  begin(ctx: { runId: string; outDir: string }): void {
    this.runId = ctx.runId;
    this.outDir = ctx.outDir;
  }

  preflight(cond: Condition): void {
    if (cond.procedures && !this.opts.procedures) throw new NotWired(`condition ${cond.id} (enable with --enable-procedures once the layer lands)`);
    // TODO(procedures): once the layer has landed, delete this line.
    if (cond.procedures) throw new NotWired(`condition ${cond.id}`);
  }

  private home(): string {
    if (!this.memoryDir) throw new Error("the daemon did not report memoryDir (settings.get): it predates memory");
    return dirname(this.memoryDir);
  }

  async prepareCondition(cond: Condition, daemon: DaemonInfo): Promise<void> {
    if (cond.procedures && !this.opts.procedures) {
      throw new NotWired(`condition ${cond.id} (the procedure layer: tc proc, procedure memory type, map.md, tc memory consolidate; enable with --enable-procedures once it lands)`);
    }
    const before = await daemon.call<SettingsLike>("settings.get");
    if (before.memoryDir) this.memoryDir = before.memoryDir;
    if (this.previous === undefined) this.previous = before.memory ?? false;
    if (cond.memory && !this.memoryDir) throw new Error("this daemon has no memory (settings.get has no memoryDir): update it to a build with memory");
    await daemon.call("settings.set", { memory: cond.memory });
    const after = await daemon.call<SettingsLike>("settings.get");
    if ((after.memory ?? false) !== cond.memory) throw new Error(`could not set the daemon's memory setting to ${cond.memory} (it reads ${after.memory})`);
    if (cond.procedures) {
      // TODO(procedures): turn on whatever enables `tc proc` / `map.md` / the procedure memory type (a setting key
      // and RPC the other worktree defines), read it back, and remember the previous value for `restore`.
      throw new NotWired("the procedure-layer switch");
    }
  }

  /** Moves the owner's global memory aside (once) and leaves an empty `global/` for the run. */
  private isolateGlobal(): void {
    if (this.backup) return;
    const root = this.memoryDir!;
    const global = join(root, "global");
    const backup = join(root, `.eval-backup-${this.runId}`);
    mkdirSync(backup, { recursive: true });
    writeFileSync(join(backup, BACKUP_MARKER), JSON.stringify({ runId: this.runId, at: new Date().toISOString(), note: "the owner's global memory, moved aside by the memory eval; evals/memory/run.ts memory-restore puts it back" }));
    if (existsSync(global)) renameSync(global, join(backup, "global"));
    mkdirSync(global, { recursive: true });
    this.backup = backup;
  }

  async openCell(cell: CellInfo): Promise<MemoryHandle> {
    if (!cell.condition.memory) return { dir: null };
    this.isolateGlobal();
    const scopes = scopesFor(this.home(), cell.workdir);
    if (!scopes.project) throw new Error(`${cell.workdir} is not a project folder for memory`);
    rmSync(scopes.project.dir, { recursive: true, force: true });
    rmSync(scopes.global, { recursive: true, force: true });
    mkdirSync(scopes.global, { recursive: true });
    return { dir: scopes.project.dir, globalDir: scopes.global };
  }

  async stats(handle: MemoryHandle): Promise<MemoryStats> {
    if (!handle.dir) return { files: 0, bytes: 0 };
    const p = folderStats(handle.dir);
    const g = folderStats(handle.globalDir ?? null);
    const indexBytes = indexSize(handle.dir) + indexSize(handle.globalDir ?? null);
    return {
      files: p.files + g.files,
      bytes: p.bytes + g.bytes,
      extra: { notes: countNotes(handle.dir) + countNotes(handle.globalDir ?? null), projectFiles: p.files, globalFiles: g.files, indexBytes, indexTokensEst: Math.ceil(indexBytes / 4) },
    };
  }

  async freeze(handle: MemoryHandle, cell: CellInfo): Promise<void> {
    if (!handle.dir) return;
    copyDir(handle.dir, join(cell.cellDir, "frozen", "project"));
    copyDir(handle.globalDir!, join(cell.cellDir, "frozen", "global"));
  }

  async restoreFrozen(handle: MemoryHandle, cell: CellInfo): Promise<void> {
    if (!handle.dir) return;
    copyDir(join(cell.cellDir, "frozen", "project"), handle.dir);
    copyDir(join(cell.cellDir, "frozen", "global"), handle.globalDir!);
    mkdirSync(handle.globalDir!, { recursive: true });
  }

  reviewHint(cond: Condition): string {
    if (!cond.memory) return "";
    // Identical across the memory conditions: this sentence is part of the treatment. It names `tc memory` because
    // the memory help already tells agents what is worth saving; it only points at this chance to use it.
    return "If this taught you something about how this repo works that the repo itself doesn't show, save it with `tc memory`.";
  }

  async consolidate(): Promise<void> {
    // TODO(procedures): `tc memory consolidate` (another worktree): run it and wait; its tokens are learning cost.
    throw new NotWired("the consolidation pass (tc memory consolidate)");
  }

  async restore(daemon: DaemonInfo): Promise<void> {
    if (this.previous !== undefined) await daemon.call("settings.set", { memory: this.previous }).catch((e) => console.warn(`[adapter] could not restore the memory setting: ${e}`));
    if (this.backup && this.memoryDir) {
      const global = join(this.memoryDir, "global");
      // Keep what the eval left, for the audit trail, out of the owner's memory.
      if (this.outDir) copyDir(global, join(this.outDir, "last-global-memory"));
      rmSync(global, { recursive: true, force: true });
      const saved = join(this.backup, "global");
      if (existsSync(saved)) renameSync(saved, global);
      rmSync(this.backup, { recursive: true, force: true });
      this.backup = undefined;
    }
  }
}

/** Puts back the global memory a crashed run moved aside. Returns what it restored. */
export function restoreCrashedBackups(memoryDir: string): string[] {
  const done: string[] = [];
  if (!existsSync(memoryDir)) return done;
  for (const name of readdirSync(memoryDir)) {
    if (!name.startsWith(".eval-backup-")) continue;
    const dir = join(memoryDir, name);
    const saved = join(dir, "global");
    const global = join(memoryDir, "global");
    rmSync(global, { recursive: true, force: true });
    if (existsSync(saved)) renameSync(saved, global);
    rmSync(dir, { recursive: true, force: true });
    done.push(name);
  }
  return done;
}

function countNotes(dir: string | null): number {
  if (!dir || !existsSync(dir)) return 0;
  return readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").length;
}

function indexSize(dir: string | null): number {
  const f = dir ? join(dir, "MEMORY.md") : "";
  return f && existsSync(f) ? statSync(f).size : 0;
}

/**
 * Plumbing-only adapter: a plain folder per cell with freeze / restore / stats implemented on disk. The
 * agent is NOT told about it and nothing reads it (there is no `tc memory` yet), so this exercises the
 * harness's phase logic and nothing about memory itself. Never use it for a real run.
 */
export class SimMemoryAdapter implements MemoryAdapter {
  readonly name = "sim (plumbing only, no agent-visible memory)";

  begin(): void {}
  preflight(): void {}

  async prepareCondition(): Promise<void> {}

  async openCell(cell: CellInfo): Promise<MemoryHandle> {
    if (!cell.condition.memory) return { dir: null };
    const dir = join(cell.cellDir, "memory");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    return { dir };
  }

  async stats(handle: MemoryHandle): Promise<MemoryStats> {
    return folderStats(handle.dir);
  }

  async freeze(handle: MemoryHandle, cell: CellInfo): Promise<void> {
    if (!handle.dir) return;
    const frozen = join(cell.cellDir, "frozen");
    rmSync(frozen, { recursive: true, force: true });
    cpSync(handle.dir, frozen, { recursive: true });
  }

  async restoreFrozen(handle: MemoryHandle, cell: CellInfo): Promise<void> {
    if (!handle.dir) return;
    rmSync(handle.dir, { recursive: true, force: true });
    cpSync(join(cell.cellDir, "frozen"), handle.dir, { recursive: true });
  }

  reviewHint(cond: Condition): string {
    return cond.memory ? "(sim) If anything here is worth remembering, save it to memory." : "";
  }

  async consolidate(): Promise<void> {}
  async restore(): Promise<void> {}
}

export function makeAdapter(name: string, opts: { procedures?: boolean } = {}): MemoryAdapter {
  if (name === "teacode") return new TeacodeMemoryAdapter({ procedures: opts.procedures ?? false });
  if (name === "sim") return new SimMemoryAdapter();
  throw new Error(`Unknown --memory-adapter "${name}" (teacode | sim)`);
}
