import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EndpointAutostart, OpenAICompatEndpoint } from "@teacode/protocol";
import { LOCAL_OPENAI_SERVERS, normalizeBaseUrl, type LocalServerKind, type OpenAICompatSource } from "../models/openai-compat.ts";
import { compareVersions, readVersion } from "../providers/platform.ts";
import { shellQuote } from "./command.ts";
import { findGitExecutable } from "../tools/shell.ts";
import type { TipCandidate, TipDetector } from "./tip-service.ts";

/**
 * Built-in tip detectors.
 *
 * autostart: a model server answers now, but what starts it at sign-in is
 * turned off. The tip turns it on. The owner's endpoints in settings.json say
 * what starts them, e.g.
 *   { "id": "strata", "name": "Strata", "baseUrl": "http://127.0.0.1:8080/v1",
 *     "autostart": { "kind": "scheduled-task", "name": "\\strata-gsq" } }
 * The built-in local servers (LOCAL_OPENAI_SERVERS) are covered where the
 * runtime itself installs a start-at-sign-in that can be turned off and on
 * without admin rights (see builtinAutostart).
 */

/** What an autostart check may look at. */
export interface AutostartHost {
  exec: Exec;
  /** Whether a file exists. */
  exists(path: string): boolean;
  env: Record<string, string | undefined>;
}

/** How a kind of autostart is checked and turned on. */
interface AutostartKind {
  platforms: readonly string[];
  /** true: on; false: off; null: can't tell (missing, no permission): no tip. */
  enabled(name: string, host: AutostartHost): Promise<boolean | null>;
  enable(name: string): string[];
}

export type Exec = (argv: string[]) => Promise<{ exitCode: number | null; stdout: Uint8Array }>;

const defaultExec: Exec = async (argv) => {
  try {
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const timer = setTimeout(() => proc.kill(), 10_000);
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    clearTimeout(timer);
    return { exitCode, stdout: new Uint8Array(stdout) };
  } catch {
    return { exitCode: null, stdout: new Uint8Array() };
  }
};

/** schtasks writes its XML as UTF-16 when it says so with a BOM, else in the console's code page. */
function decodeOutput(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  return new TextDecoder().decode(bytes);
}

/** Whether a task's XML (`schtasks /Query /XML`) has the task itself enabled (its triggers aside). */
export function scheduledTaskEnabled(xml: string): boolean | null {
  if (!/<Task[\s>]/.test(xml)) return null;
  // Enabled is the default: the element is only written when it's false.
  const settings = /<Settings>([\s\S]*?)<\/Settings>/.exec(xml);
  return !(settings && /<Enabled>\s*false\s*<\/Enabled>/i.test(settings[1]!));
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
/** Where Task Manager's Startup apps keeps "Disabled" for the Startup folder's shortcuts and the Run values. */
const APPROVED_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved";
/** What Task Manager writes when an item is enabled. */
const APPROVED_ON = "020000000000000000000000";

/** The values `reg query` lists: name, type, data (fields are separated by four spaces). */
export function parseRegValues(output: string): Array<{ name: string; type: string; data: string }> {
  const out: Array<{ name: string; type: string; data: string }> = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^ {4}(.+?) {4}(REG_[A-Z_]+)(?: {4}(.*))?$/.exec(line);
    if (m) out.push({ name: m[1]!, type: m[2]!, data: (m[3] ?? "").trim() });
  }
  return out;
}

/**
 * Whether Task Manager lets a startup item run, from `reg query <StartupApproved\...> /v <name>`:
 * an even first byte is enabled, an odd one disabled; no value is enabled.
 */
export function startupApproved(res: { exitCode: number | null; stdout: Uint8Array }, name: string): boolean | null {
  if (res.exitCode === null) return null;
  // reg exits 1 when the value isn't there: nothing has disabled it.
  if (res.exitCode !== 0) return true;
  const value = parseRegValues(decodeOutput(res.stdout)).find((v) => v.name.toLowerCase() === name.toLowerCase());
  if (!value) return true;
  const first = Number.parseInt(value.data.slice(0, 2), 16);
  return Number.isNaN(first) ? null : first % 2 === 0;
}

/** A file or value name, not a path. */
const plainName = (name: string) => !/[\\/]/.test(name);

/** The Windows Startup folder of the signed-in user. */
function startupFolder(env: AutostartHost["env"]): string | null {
  return env.APPDATA ? join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup") : null;
}

const approvedArgv = (subkey: "StartupFolder" | "Run", name: string) => [
  "reg",
  "add",
  `${APPROVED_KEY}\\${subkey}`,
  "/v",
  name,
  "/t",
  "REG_BINARY",
  "/d",
  APPROVED_ON,
  "/f",
];

export const AUTOSTART_KINDS: Record<EndpointAutostart["kind"], AutostartKind> = {
  "scheduled-task": {
    platforms: ["win32"],
    async enabled(name, { exec }) {
      const res = await exec(["schtasks", "/Query", "/TN", name, "/XML"]);
      if (res.exitCode !== 0) return null;
      return scheduledTaskEnabled(decodeOutput(res.stdout));
    },
    enable: (name) => ["schtasks", "/Change", "/TN", name, "/ENABLE"],
  },
  "systemd-user": {
    platforms: ["linux"],
    async enabled(name, { exec }) {
      const res = await exec(["systemctl", "--user", "is-enabled", name]);
      const state = decodeOutput(res.stdout).trim();
      if (state === "enabled" || state === "enabled-runtime" || state === "alias" || state === "static") return true;
      if (state === "disabled") return false;
      return null;
    },
    enable: (name) => ["systemctl", "--user", "enable", name],
  },
  "startup-shortcut": {
    platforms: ["win32"],
    async enabled(name, { exec, exists, env }) {
      const folder = startupFolder(env);
      // No shortcut: nothing to turn on (making one is the program's business).
      if (!plainName(name) || !folder || !exists(join(folder, name))) return null;
      return startupApproved(await exec(["reg", "query", `${APPROVED_KEY}\\StartupFolder`, "/v", name]), name);
    },
    enable: (name) => approvedArgv("StartupFolder", name),
  },
  "run-key": {
    platforms: ["win32"],
    async enabled(name, { exec }) {
      if (!plainName(name)) return null;
      const res = await exec(["reg", "query", RUN_KEY, "/v", name]);
      if (res.exitCode !== 0) return null;
      return startupApproved(await exec(["reg", "query", `${APPROVED_KEY}\\Run`, "/v", name]), name);
    },
    enable: (name) => approvedArgv("Run", name),
  },
};

/**
 * What a built-in local server's own installer sets up to start it at sign-in,
 * on this platform, when that can be turned back on without admin rights.
 * Null when there's nothing (vLLM, llama.cpp: no installer autostart), or
 * nothing teacode can turn on:
 *  - Ollama, Windows: the app copies `Ollama.lnk` into the Startup folder on its
 *    first run; Ollama's FAQ has people turn it off in Task Manager.
 *  - LM Studio, Windows: "Run LLM server on login" is an Electron login item, a
 *    Run value that runs `LM Studio.exe`. With the setting off there's no value,
 *    and a value written by hand wouldn't show in LM Studio, so only a value
 *    Task Manager disabled counts.
 *  - Ollama, macOS: the app registers its login item itself at each start; one
 *    the user turned off can only be turned on in System Settings.
 *  - Ollama, Linux: install.sh's `ollama.service` is a system unit (sudo).
 *  - LM Studio, macOS/Linux: no way to tell from outside the app; llmster's unit is a system one.
 */
export async function builtinAutostart(
  kind: LocalServerKind,
  platform: string,
  host: AutostartHost,
): Promise<EndpointAutostart | null> {
  if (platform !== "win32") return null;
  if (kind === "ollama") return { kind: "startup-shortcut", name: "Ollama.lnk" };
  if (kind === "lmstudio") {
    const res = await host.exec(["reg", "query", RUN_KEY]);
    if (res.exitCode !== 0) return null;
    const value = parseRegValues(decodeOutput(res.stdout)).find(
      (v) => /\\LM Studio\.exe"?(\s|$)/i.test(v.data) && plainName(v.name),
    );
    return value ? { kind: "run-key", name: value.name } : null;
  }
  return null;
}

/** host:port of a base URL, for the card. */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** A server the autostart detector looks at: an owner's endpoint or a built-in local one. */
export interface AutostartServer {
  /** Provider id (the tip's key). */
  id: string;
  /** What people see, e.g. "Ollama" or the endpoint's name. */
  label: string;
  baseUrl: string;
  apiKey?: string;
}

async function defaultReachable(server: AutostartServer): Promise<boolean> {
  try {
    const res = await fetch(`${normalizeBaseUrl(server.baseUrl)}/models`, {
      headers: server.apiKey ? { authorization: `Bearer ${server.apiKey}` } : {},
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** The tip for one server whose autostart is off. */
export function autostartTip(server: AutostartServer, autostart: EndpointAutostart): TipCandidate {
  const argv = AUTOSTART_KINDS[autostart.kind].enable(autostart.name);
  return {
    key: `autostart:${server.id}`,
    title: `Start ${server.label} when you sign in?`,
    why: `It's answering at ${hostOf(server.baseUrl)}, but nothing starts it after a restart.`,
    action: { label: "Start at sign-in", command: argv.map(shellQuote).join(" ") },
    run: { argv },
  };
}

/** What Auto review needs of Claude Code that the installed copy lacks (Approvals.claudeUpdateNeeded). */
export interface ClaudeUpdateNeed {
  binaryPath: string;
  version: string;
  /** The first version that can. */
  min: string;
  reason: string;
}

/** The tip: run `claude update` with the copy teacode drives. */
export function claudeUpdateTip(need: ClaudeUpdateNeed): TipCandidate {
  return {
    key: `claude-update:${need.min}`,
    title: "Update Claude Code for Auto review?",
    why: `${need.reason.replace(/ Update it \(claude update\)\.$/, "")} Until then teacode's reviewer checks Claude's actions instead.`,
    action: { label: "Update Claude Code", command: "claude update" },
    run: { argv: [need.binaryPath, "update"] },
  };
}

/**
 * claude-update: Auto review asks Claude Code for its own classifier (or one
 * on a chosen model) and the installed version is too old for it. The
 * version is read again on each check, so an update made elsewhere takes the
 * tip away (and `redetect` refreshes what teacode knows of the install).
 */
export function claudeUpdateDetector(deps: {
  need: () => ClaudeUpdateNeed | null;
  readVersion?: (binaryPath: string) => Promise<string | undefined>;
  redetect?: () => void;
}): TipDetector {
  const read = deps.readVersion ?? ((path: string) => readVersion(path));
  return {
    id: "claude-update",
    async detect() {
      const need = deps.need();
      if (!need) return [];
      const now = await read(need.binaryPath);
      if (now && compareVersions(now, need.min) >= 0) {
        deps.redetect?.();
        return [];
      }
      return [claudeUpdateTip(now ? { ...need, version: now } : need)];
    },
  };
}

export function autostartDetector(deps: {
  endpoints: () => readonly OpenAICompatEndpoint[];
  reachable?: (server: AutostartServer) => Promise<boolean>;
  exec?: Exec;
  exists?: (path: string) => boolean;
  env?: Record<string, string | undefined>;
  platform?: string;
  /** The built-in local servers (default LOCAL_OPENAI_SERVERS). */
  localServers?: readonly OpenAICompatSource[];
}): TipDetector {
  const reachable = deps.reachable ?? defaultReachable;
  const host: AutostartHost = { exec: deps.exec ?? defaultExec, exists: deps.exists ?? existsSync, env: deps.env ?? process.env };
  const platform = deps.platform ?? process.platform;
  const check = async (server: AutostartServer, autostart: EndpointAutostart): Promise<TipCandidate | null> => {
    const kind = AUTOSTART_KINDS[autostart.kind];
    if (!kind.platforms.includes(platform)) return null;
    if ((await kind.enabled(autostart.name, host)) !== false) return null;
    if (!(await reachable(server))) return null;
    return autostartTip(server, autostart);
  };
  return {
    id: "autostart",
    async detect() {
      const tips: TipCandidate[] = [];
      const endpoints = deps.endpoints();
      for (const e of endpoints) {
        if (!e.autostart) continue;
        // Of the servers that can't run side by side one starts at sign-in; teacode starts the others when they're used.
        const beside = e.launch?.shares ? endpoints.filter((o) => o.id !== e.id && o.autostart && o.launch?.shares === e.launch!.shares) : [];
        if ((await Promise.all(beside.map((o) => AUTOSTART_KINDS[o.autostart!.kind].enabled(o.autostart!.name, host)))).includes(true)) continue;
        const tip = await check({ id: e.id, label: e.name, baseUrl: e.baseUrl, apiKey: e.apiKey }, e.autostart);
        if (tip) tips.push(tip);
      }
      // An endpoint with a built-in server's id replaces it (OpenAICompatDiscovery.sources).
      const taken = new Set(endpoints.map((e) => e.id));
      for (const s of deps.localServers ?? LOCAL_OPENAI_SERVERS) {
        if (taken.has(s.providerId) || s.kind === "custom") continue;
        const autostart = await builtinAutostart(s.kind, platform, host);
        if (!autostart) continue;
        const tip = await check({ id: s.providerId, label: s.label, baseUrl: s.baseUrl }, autostart);
        if (tip) tips.push(tip);
      }
      return tips;
    },
  };
}

/** Windows: warn when Git for Windows isn't installed and offer a one-click winget install. */
export function missingGitDetector(deps: {
  platform?: string;
  findGit?: () => string | null;
  whichWinget?: () => string | null;
} = {}): TipDetector {
  const platform = deps.platform ?? process.platform;
  const findGit = deps.findGit ?? (() => findGitExecutable({ platform }));
  const whichWinget = deps.whichWinget ?? (() => Bun.which("winget"));
  return {
    id: "missing-git",
    async detect() {
      if (platform !== "win32") return [];
      if (findGit()) return [];
      const hasWinget = Boolean(whichWinget());
      const argv = hasWinget
        ? [
            "winget",
            "install",
            "--id",
            "Git.Git",
            "-e",
            "--source",
            "winget",
            "--accept-package-agreements",
            "--accept-source-agreements",
          ]
        : [];
      return [
        {
          id: "missing-git",
          category: "setup",
          title: "Git for Windows isn't installed",
          body: "teacode needs Git for Windows for bash commands, git branches, and the sandbox.",
          actionLabel: hasWinget ? "Install Git" : "Open git-scm.com",
          ...(hasWinget
            ? {
                action: {
                  kind: "run" as const,
                  argv,
                  commandPreview: argv.map(shellQuote).join(" "),
                },
              }
            : {
                action: {
                  kind: "open-url" as const,
                  url: "https://git-scm.com/downloads/win",
                },
              }),
        } as unknown as TipCandidate,
      ];
    },
  };
}
