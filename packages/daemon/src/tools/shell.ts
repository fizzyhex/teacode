import { spawn, type Subprocess } from "bun";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentRole, ToolRunInfo } from "@teacode/protocol";
import { getSessionChatDir, getSessionTmpDir, resolveCwd, toDisplayPath } from "../storage/paths.ts";
import type { SessionStore } from "../storage/session-store.ts";
import { longToolResultNote, movedToBackgroundNote, shellYieldNote } from "../context/system-prompt.ts";
import { ensureTeacodeBinShims } from "./bin-shims.ts";

export const MAX_INLINE_TOOL_OUTPUT = 2048;

export interface ResolvedShell {
  binary: string;
  argsPrefix: string[];
}

export function resolveBashExecutable(): ResolvedShell {
  if (process.env.TEACODE_BASH && existsSync(process.env.TEACODE_BASH)) {
    return { binary: process.env.TEACODE_BASH, argsPrefix: ["-c"] };
  }

  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    ];
    for (const c of candidates) {
      if (existsSync(c)) {
        return { binary: c, argsPrefix: ["-c"] };
      }
    }
    const foundBash = Bun.which("bash");
    if (foundBash) {
      return { binary: foundBash, argsPrefix: ["-c"] };
    }
    const foundWsl = Bun.which("wsl");
    if (foundWsl) {
      return { binary: foundWsl, argsPrefix: ["bash", "-c"] };
    }
    return { binary: "cmd.exe", argsPrefix: ["/c"] };
  }

  if (existsSync("/bin/bash")) return { binary: "/bin/bash", argsPrefix: ["-c"] };
  const whichBash = Bun.which("bash");
  if (whichBash) return { binary: whichBash, argsPrefix: ["-c"] };
  return { binary: "/bin/sh", argsPrefix: ["-c"] };
}

export function resolvePowerShellExecutable(): ResolvedShell {
  if (process.env.TEACODE_POWERSHELL && existsSync(process.env.TEACODE_POWERSHELL)) {
    return { binary: process.env.TEACODE_POWERSHELL, argsPrefix: ["-NoProfile", "-Command"] };
  }

  const foundPwsh = Bun.which("pwsh");
  if (foundPwsh) {
    return { binary: foundPwsh, argsPrefix: ["-NoProfile", "-Command"] };
  }

  if (process.platform === "win32") {
    const foundPs = Bun.which("powershell");
    if (foundPs) {
      return { binary: foundPs, argsPrefix: ["-NoProfile", "-Command"] };
    }
    const winPs = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    if (existsSync(winPs)) {
      return { binary: winPs, argsPrefix: ["-NoProfile", "-Command"] };
    }
  }

  return resolveBashExecutable();
}

function killProcessTree(proc: Subprocess<"pipe", "pipe", "pipe">): void {
  if (process.platform === "win32" && typeof proc.pid === "number" && proc.pid > 0) {
    try {
      Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
    } catch {
      // Fallback to direct kill below
    }
  }
  try {
    proc.kill();
  } catch {
    // Already exited
  }
}

export interface ShellRunResult {
  tool: ToolRunInfo;
  backgrounded: boolean;
  outputForAgent: string;
  logDisplayPath: string;
}

interface ActiveProcess {
  id: string;
  runId?: string;
  sessionId: string;
  proc: Subprocess<"pipe", "pipe", "pipe">;
  info: ToolRunInfo;
  logPath: string;
  logDisplayPath: string;
  outputBuffer: string;
  listeners: Set<(chunk: string) => void>;
  isInteractive?: boolean;
  subagentId?: string;
  /** Set while an agent waits for this shell: ends the wait early, leaving it running in the background. */
  stopWaiting?: () => void;
  /** The user moved it to the background (message.sendNow) rather than the yield running out. */
  movedByUser?: boolean;
}

/** A shell the user moved to the background so the agent could read a message. */
export interface BackgroundedShell {
  id: string;
  title: string;
  logDisplayPath: string;
}

export interface ShellManagerCallbacks {
  onStarted?: (sessionId: string, tool: ToolRunInfo, subagentId?: string) => void;
  onOutput?: (sessionId: string, toolId: string, chunk: string, subagentId?: string) => void;
  onBackgrounded?: (sessionId: string, toolId: string, logDisplayPath: string, subagentId?: string) => void;
  onFinished?: (
    sessionId: string,
    tool: ToolRunInfo,
    preview: string,
    logDisplayPath: string,
    wasBackgrounded: boolean,
    subagentId?: string,
  ) => void;
}

export class ShellManager {
  private readonly active = new Map<string, ActiveProcess>();
  private readonly shell = resolveBashExecutable();
  private readonly powershell = resolvePowerShellExecutable();
  private readonly binDir: string;
  private daemonHttpUrl?: string;
  private daemonToken?: string;

  constructor(
    private readonly store: SessionStore,
    private readonly callbacks: ShellManagerCallbacks = {},
  ) {
    this.binDir = ensureTeacodeBinShims(join(this.store.paths.tmpRoot, "bin"));
  }

  setDaemonHttpUrl(url: string, token?: string): void {
    this.daemonHttpUrl = url;
    this.daemonToken = token;
  }

  private buildChildEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    let existingPath = "";
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k.toUpperCase() === "PATH") {
        existingPath = existingPath ? `${existingPath}${delimiter}${v}` : v;
      } else {
        env[k] = v;
      }
    }
    env.PATH = existingPath ? `${this.binDir}${delimiter}${existingPath}` : this.binDir;
    env.TERM = "xterm-256color";
    if (this.daemonHttpUrl) {
      env.TEACODE_DAEMON_HTTP = this.daemonHttpUrl;
    }
    if (this.daemonToken) {
      env.TEACODE_DAEMON_TOKEN = this.daemonToken;
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) env[k] = v;
    }
    return env;
  }

  getRunningCount(sessionId: string): number {
    let count = 0;
    for (const p of this.active.values()) {
      if (p.sessionId === sessionId && !p.isInteractive) count++;
    }
    return count;
  }

  isRunning(shellId: string): boolean {
    return this.active.has(shellId);
  }

  private async snapshotResponseFiles(
    sessionId: string,
    subagentId?: string,
  ): Promise<Map<string, string> | null> {
    if (await this.store.hasResponseEditTipBeenSent(sessionId, subagentId)) {
      return null;
    }
    const snapshot = new Map<string, string>();
    const collectDir = async (dir: string, recurseSubdirs: boolean) => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        const fullPath = join(dir, ent.name);
        if (recurseSubdirs && ent.isDirectory() && ent.name.startsWith("sub-")) {
          await collectDir(fullPath, false);
        } else if (ent.isFile() && /^response-\d+\.md$/i.test(ent.name)) {
          const content = await readFile(fullPath, "utf8").catch(() => null);
          if (content !== null) {
            snapshot.set(fullPath, content);
          }
        }
      }
    };
    const rootDir = getSessionChatDir(this.store.paths, sessionId, subagentId);
    await collectDir(rootDir, !subagentId);
    return snapshot.size > 0 ? snapshot : null;
  }

  private async detectResponseEditTip(
    sessionId: string,
    snapshot: Map<string, string>,
    subagentId?: string,
  ): Promise<string | null> {
    if (await this.store.hasResponseEditTipBeenSent(sessionId, subagentId)) {
      return null;
    }
    for (const [filePath, beforeContent] of snapshot) {
      const afterContent = await readFile(filePath, "utf8").catch(() => null);
      if (afterContent === null || afterContent === beforeContent) continue;
      if (this.store.isLastCheckboxWrite(filePath, afterContent)) continue;
      return this.store.claimResponseEditTip(sessionId, filePath, subagentId);
    }
    return null;
  }

  async runShell(opts: {
    sessionId: string;
    command: string;
    yieldSeconds: number;
    title: string;
    cwd?: string;
    subagentId?: string;
    agentRole?: AgentRole;
  }): Promise<ShellRunResult> {
    const id = `sh-${randomUUID().slice(0, 8)}`;
    const tmpDir = getSessionTmpDir(this.store.paths, opts.sessionId, opts.subagentId);
    await mkdir(tmpDir, { recursive: true });
    const logPath = join(tmpDir, `${id}.log`);
    const logDisplayPath = toDisplayPath(this.store.paths, logPath);

    const startedAt = new Date().toISOString();
    const info: ToolRunInfo = {
      id,
      sessionId: opts.sessionId,
      tool: "bash",
      title: opts.title,
      status: "running",
      command: opts.command,
      logPath: logDisplayPath,
      startedAt,
    };

    await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: info }, opts.subagentId);
    this.callbacks.onStarted?.(opts.sessionId, info, opts.subagentId);

    const responseSnapshot = await this.snapshotResponseFiles(opts.sessionId, opts.subagentId);

    const proc = spawn([this.shell.binary, ...this.shell.argsPrefix, opts.command], {
      cwd: resolveCwd(opts.cwd),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: this.buildChildEnv({
        TEACODE_SESSION_ID: opts.sessionId,
        TEACODE_SUBAGENT_ID: opts.subagentId,
        TEACODE_PARENT_TOOL_ID: id,
        TEACODE_AGENT_ROLE: opts.agentRole === "researcher" ? "researcher" : undefined,
      }),
    });

    const entry: ActiveProcess = {
      id,
      sessionId: opts.sessionId,
      proc,
      info,
      logPath,
      logDisplayPath,
      outputBuffer: "",
      listeners: new Set(),
      subagentId: opts.subagentId,
    };
    this.active.set(id, entry);

    let wasBackgrounded = false;

    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (!chunk) continue;
          entry.outputBuffer += chunk;
          await appendFile(logPath, chunk, "utf8").catch(() => {});
          this.callbacks.onOutput?.(opts.sessionId, id, chunk, opts.subagentId);
          for (const listener of entry.listeners) listener(chunk);
        }
      } catch {
        // Stream closed
      }
    };

    const pumpsDone = Promise.all([pump(proc.stdout), pump(proc.stderr)]);

    const exitPromise = proc.exited.then(async (exitCode) => {
      await pumpsDone;
      this.active.delete(id);
      const finished: ToolRunInfo = {
        ...entry.info,
        status: exitCode === 0 ? "completed" : "failed",
        exitCode,
        finishedAt: new Date().toISOString(),
      };
      entry.info = finished;
      await this.store.appendLog(
        opts.sessionId,
        { type: "tool_state", tool: finished },
        opts.subagentId,
      );

      const editTip = responseSnapshot
        ? await this.detectResponseEditTip(opts.sessionId, responseSnapshot, opts.subagentId)
        : null;

      let preview = this.formatOutputForAgent(entry.outputBuffer, logDisplayPath);
      if (editTip) {
        preview = preview ? `${preview}\n\n${editTip}` : editTip;
      }
      this.callbacks.onFinished?.(
        opts.sessionId,
        finished,
        preview,
        logDisplayPath,
        wasBackgrounded,
        opts.subagentId,
      );
      return { tool: finished, editTip };
    });

    // Immediate backgrounding if yield <= 0
    if (opts.yieldSeconds <= 0) {
      wasBackgrounded = true;
      entry.info = { ...entry.info, status: "backgrounded" };
      await this.store.appendLog(
        opts.sessionId,
        { type: "tool_state", tool: entry.info },
        opts.subagentId,
      );
      this.callbacks.onBackgrounded?.(opts.sessionId, id, logDisplayPath, opts.subagentId);
      return {
        tool: entry.info,
        backgrounded: true,
        outputForAgent: `Started background shell \`${id}\` (${opts.title}).\n${shellYieldNote()}`,
        logDisplayPath,
      };
    }

    // Race completion against yield timeout
    const yieldMs = Math.max(50, opts.yieldSeconds * 1000);
    let yieldTimer: ReturnType<typeof setTimeout> | undefined;
    const raceResult = await Promise.race([
      exitPromise.then((res) => ({ done: true as const, tool: res.tool, editTip: res.editTip })),
      new Promise<{ done: false }>((resolve) => {
        yieldTimer = setTimeout(() => resolve({ done: false }), yieldMs);
        entry.stopWaiting = () => resolve({ done: false });
      }),
    ]);
    clearTimeout(yieldTimer);
    entry.stopWaiting = undefined;

    if (raceResult.done) {
      let outputForAgent = this.formatOutputForAgent(
        entry.outputBuffer,
        logDisplayPath,
        raceResult.tool.exitCode,
      );
      if (raceResult.editTip) {
        outputForAgent = outputForAgent ? `${outputForAgent}\n\n${raceResult.editTip}` : raceResult.editTip;
      }
      return {
        tool: raceResult.tool,
        backgrounded: false,
        outputForAgent,
        logDisplayPath,
      };
    }

    // Still running after yield timeout -> transition to background
    wasBackgrounded = true;
    entry.info = { ...entry.info, status: "backgrounded" };
    await this.store.appendLog(
      opts.sessionId,
      { type: "tool_state", tool: entry.info },
      opts.subagentId,
    );
    this.callbacks.onBackgrounded?.(opts.sessionId, id, logDisplayPath, opts.subagentId);

    const partial = this.formatOutputForAgent(entry.outputBuffer, logDisplayPath);
    const note = entry.movedByUser ? movedToBackgroundNote() : shellYieldNote();
    return {
      tool: entry.info,
      backgrounded: true,
      outputForAgent: `${partial}\n\n${note}`.trim(),
      logDisplayPath,
    };
  }

  /**
   * Opens a standalone interactive terminal tab, attaches to an active running shell,
   * or replays a completed tool run's captured output log.
   */
  async openTerminal(opts: {
    sessionId: string;
    shellId?: string;
    cwd?: string;
    onData: (data: string) => void;
    onExit: (exitCode: number | null) => void;
  }): Promise<{ terminalId: string; bufferedOutput: string; title?: string; exited?: number | null }> {
    if (opts.shellId && this.active.has(opts.shellId)) {
      const existing = this.active.get(opts.shellId)!;
      existing.listeners.add(opts.onData);
      existing.proc.exited.then((code) => opts.onExit(code));
      return {
        terminalId: existing.id,
        bufferedOutput: existing.outputBuffer,
        title: existing.info.title,
      };
    }

    if (opts.shellId) {
      // Completed/historical tool run (either local shell or ACP tool call): replay its saved log.
      const detail = await this.store.getSessionDetail(opts.sessionId, 0, 0, false);
      const tool = detail?.tools.find((t) => t.id === opts.shellId);
      const tmpDir = getSessionTmpDir(this.store.paths, opts.sessionId);
      const safeId = opts.shellId.replace(/[^a-zA-Z0-9._-]/g, "_");
      const candidateLog = join(tmpDir, `${safeId}.log`);
      let logText = "";
      if (existsSync(candidateLog)) {
        logText = await readFile(candidateLog, "utf8").catch(() => "");
      }
      const headerLines: string[] = [];
      if (tool?.command) headerLines.push(`$ ${tool.command}`);
      else if (tool?.title) headerLines.push(`# ${tool.tool}: ${tool.title}`);
      const bufferedOutput =
        headerLines.length > 0
          ? `${headerLines.join("\n")}\n\n${logText || "(no output captured)"}`
          : logText || "(no output captured)";
      const exited =
        tool?.status === "running" || tool?.status === "backgrounded"
          ? null
          : (tool?.exitCode ?? (tool?.status === "failed" ? 1 : 0));
      return {
        terminalId: opts.shellId,
        bufferedOutput,
        title: tool?.title ?? opts.shellId,
        exited,
      };
    }

    const terminalId = `term-${randomUUID().slice(0, 8)}`;
    const proc = spawn([this.shell.binary], {
      cwd: resolveCwd(opts.cwd),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: this.buildChildEnv({
        TEACODE_SESSION_ID: opts.sessionId,
      }),
    });

    const entry: ActiveProcess = {
      id: terminalId,
      sessionId: opts.sessionId,
      proc,
      info: {
        id: terminalId,
        sessionId: opts.sessionId,
        tool: "bash",
        title: "Interactive terminal",
        status: "running",
        startedAt: new Date().toISOString(),
      },
      logPath: "",
      logDisplayPath: "",
      outputBuffer: "",
      listeners: new Set([opts.onData]),
      isInteractive: true,
    };
    this.active.set(terminalId, entry);

    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          entry.outputBuffer += chunk;
          for (const listener of entry.listeners) listener(chunk);
        }
      } catch {
        // closed
      }
    };

    void Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    proc.exited.then((code) => {
      this.active.delete(terminalId);
      opts.onExit(code);
    });

    return { terminalId, bufferedOutput: "" };
  }

  /**
   * Runs a shell or PowerShell codeblock in an existing idle terminal (if provided
   * and not currently busy) or spawns a new terminal if none is provided or the
   * requested terminal is busy.
   */
  runCodeBlockInTerminal(opts: {
    sessionId: string;
    code: string;
    shell: "bash" | "powershell";
    terminalId?: string;
    cwd?: string;
    title?: string;
    onData: (terminalId: string, data: string) => void;
    onExit: (terminalId: string, exitCode: number | null, runId: string) => void;
  }): { terminalId: string; runId: string; reused: boolean; title: string; bufferedOutput: string } {
    const canReuse = Boolean(opts.terminalId && !this.active.has(opts.terminalId));
    const terminalId = canReuse ? opts.terminalId! : `term-${randomUUID().slice(0, 8)}`;
    const runId = `run-${randomUUID().slice(0, 8)}`;

    const resolved = opts.shell === "powershell" ? this.powershell : this.shell;
    const firstLine =
      opts.code
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0) ?? opts.shell;
    const title =
      opts.title?.trim() ||
      (firstLine.length > 36 ? `${firstLine.slice(0, 35)}…` : firstLine);

    const promptPrefix = opts.shell === "powershell" ? "PS>" : "$";
    const header = `${canReuse ? "\n" : ""}${promptPrefix} ${opts.code.trimEnd()}\n`;

    const proc = spawn([resolved.binary, ...resolved.argsPrefix, opts.code], {
      cwd: resolveCwd(opts.cwd),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: this.buildChildEnv({
        TEACODE_SESSION_ID: opts.sessionId,
      }),
    });

    const entry: ActiveProcess = {
      id: terminalId,
      runId,
      sessionId: opts.sessionId,
      proc,
      info: {
        id: terminalId,
        sessionId: opts.sessionId,
        tool: opts.shell,
        title,
        status: "running",
        command: opts.code,
        startedAt: new Date().toISOString(),
      },
      logPath: "",
      logDisplayPath: "",
      outputBuffer: header,
      listeners: new Set([(chunk) => opts.onData(terminalId, chunk)]),
      isInteractive: true,
    };
    this.active.set(terminalId, entry);

    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (!chunk) continue;
          entry.outputBuffer += chunk;
          for (const listener of entry.listeners) listener(chunk);
        }
      } catch {
        // closed
      }
    };

    const pumpsDone = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    proc.exited.then(async (code) => {
      await pumpsDone.catch(() => {});
      if (this.active.get(terminalId)?.runId === runId) {
        this.active.delete(terminalId);
      }
      opts.onExit(terminalId, code, runId);
    });

    return { terminalId, runId, reused: canReuse, title, bufferedOutput: header };
  }

  writeTerminalInput(terminalId: string, data: string): boolean {
    const entry = this.active.get(terminalId);
    if (!entry) return false;
    entry.proc.stdin.write(data);
    return true;
  }

  /**
   * End every wait an agent has on a running shell of this session (or
   * subagent): each keeps running in the background and the agent's tool call
   * returns at once. Returns the shells moved.
   */
  moveToBackground(sessionId: string, subagentId?: string): BackgroundedShell[] {
    const moved: BackgroundedShell[] = [];
    for (const entry of this.active.values()) {
      if (entry.sessionId !== sessionId || entry.subagentId !== subagentId || !entry.stopWaiting) continue;
      entry.movedByUser = true;
      entry.stopWaiting();
      moved.push({ id: entry.id, title: entry.info.title, logDisplayPath: entry.logDisplayPath });
    }
    return moved;
  }

  killProcess(id: string): boolean {
    const entry = this.active.get(id);
    if (!entry) return false;
    killProcessTree(entry.proc);
    this.active.delete(id);
    return true;
  }

  killAll(): void {
    for (const entry of this.active.values()) {
      killProcessTree(entry.proc);
    }
    this.active.clear();
  }

  private formatOutputForAgent(
    output: string,
    logDisplayPath: string,
    exitCode?: number | null,
  ): string {
    const header = exitCode !== undefined && exitCode !== null ? `[exit ${exitCode}]\n` : "";
    if (output.length > MAX_INLINE_TOOL_OUTPUT) {
      const head = output.slice(0, 1024);
      const tail = output.slice(-512);
      return `${header}${head}\n...[truncated]...\n${tail}\n\n${longToolResultNote(logDisplayPath)}`;
    }
    return `${header}${output}`.trim();
  }
}
