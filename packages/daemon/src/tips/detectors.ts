import type { EndpointAutostart, OpenAICompatEndpoint } from "@teacode/protocol";
import { normalizeBaseUrl } from "../models/openai-compat.ts";
import { compareVersions, readVersion } from "../providers/platform.ts";
import { shellQuote } from "./command.ts";
import type { TipCandidate, TipDetector } from "./tip-service.ts";

/**
 * Built-in tip detectors.
 *
 * autostart: a model server the owner added in settings.json answers now, but
 * what starts it at sign-in (the endpoint's `autostart`) is turned off. The
 * tip turns it on. Endpoints say what starts them, e.g.
 *   { "name": "strata", "baseUrl": "http://127.0.0.1:8080/v1",
 *     "autostart": { "kind": "scheduled-task", "name": "\\strata-gsq" } }
 */

/** How a kind of autostart is checked and turned on. */
interface AutostartKind {
  platforms: readonly string[];
  /** true: on; false: off; null: can't tell (missing, no permission): no tip. */
  enabled(name: string, exec: Exec): Promise<boolean | null>;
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

export const AUTOSTART_KINDS: Record<EndpointAutostart["kind"], AutostartKind> = {
  "scheduled-task": {
    platforms: ["win32"],
    async enabled(name, exec) {
      const res = await exec(["schtasks", "/Query", "/TN", name, "/XML"]);
      if (res.exitCode !== 0) return null;
      return scheduledTaskEnabled(decodeOutput(res.stdout));
    },
    enable: (name) => ["schtasks", "/Change", "/TN", name, "/ENABLE"],
  },
  "systemd-user": {
    platforms: ["linux"],
    async enabled(name, exec) {
      const res = await exec(["systemctl", "--user", "is-enabled", name]);
      const state = decodeOutput(res.stdout).trim();
      if (state === "enabled" || state === "enabled-runtime" || state === "alias" || state === "static") return true;
      if (state === "disabled") return false;
      return null;
    },
    enable: (name) => ["systemctl", "--user", "enable", name],
  },
};

/** host:port of a base URL, for the card. */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

async function defaultReachable(endpoint: OpenAICompatEndpoint): Promise<boolean> {
  try {
    const res = await fetch(`${normalizeBaseUrl(endpoint.baseUrl)}/models`, {
      headers: endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {},
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** The tip for one endpoint whose autostart is off. */
export function autostartTip(endpoint: OpenAICompatEndpoint, autostart: EndpointAutostart): TipCandidate {
  const argv = AUTOSTART_KINDS[autostart.kind].enable(autostart.name);
  return {
    key: `autostart:${endpoint.name}`,
    title: `Start ${endpoint.name} when you sign in?`,
    why: `It's answering at ${hostOf(endpoint.baseUrl)}, but nothing starts it after a restart.`,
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
  reachable?: (endpoint: OpenAICompatEndpoint) => Promise<boolean>;
  exec?: Exec;
  platform?: string;
}): TipDetector {
  const reachable = deps.reachable ?? defaultReachable;
  const exec = deps.exec ?? defaultExec;
  const platform = deps.platform ?? process.platform;
  return {
    id: "autostart",
    async detect() {
      const tips: TipCandidate[] = [];
      for (const endpoint of deps.endpoints()) {
        const autostart = endpoint.autostart;
        if (!autostart) continue;
        const kind = AUTOSTART_KINDS[autostart.kind];
        if (!kind.platforms.includes(platform)) continue;
        if ((await kind.enabled(autostart.name, exec)) !== false) continue;
        if (!(await reachable(endpoint))) continue;
        tips.push(autostartTip(endpoint, autostart));
      }
      return tips;
    },
  };
}
