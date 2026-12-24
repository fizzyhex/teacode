import { copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DependencyInstallTarget, DeviceDependenciesInfo } from "@teacode/protocol";
import { readSettings, writeSettings, type WebSearchSettings } from "../storage/settings.ts";
import { findGitExecutable, resolveBashExecutable } from "../tools/shell.ts";
import { resolveSearxngUrl } from "../tools/web-tools.ts";
import {
  findAgentBrowser,
  forgetAgentBrowser,
  managedBinary,
  managedDirectory,
  nativeName,
} from "../browser/agent-browser.ts";
import type { SandboxService } from "../sandbox/service.ts";
import { removeVoiceInstall, startVoiceInstall, voiceInstallInfo } from "../discord/voice/setup.ts";

export interface WebSearchAvailability {
  available: boolean;
  activeBackend: "searxng" | "peer" | "donsetch" | "none";
  donsetchInstalled: boolean;
  detail: string;
}

/**
 * Determine whether `tc web_search` can actually succeed on this device right now.
 * Used both for Settings UI status and to keep `tc web_search` out of agent prompts when unavailable.
 */
export function detectWebSearchAvailability(
  ws: WebSearchSettings | undefined,
  opts: { which?: (cmd: string) => string | null; env?: Record<string, string | undefined> } = {},
): WebSearchAvailability {
  const which = opts.which ?? ((c: string) => Bun.which(c));
  const env = opts.env ?? process.env;
  const backend = ws?.backend ?? "auto";
  const donsetchInstalled = Boolean(which("donsetch"));
  const searxngUrl = resolveSearxngUrl(ws?.searxngUrl ?? env.TEACODE_SEARXNG_URL);
  const peerId = ws?.peerId?.trim() || undefined;

  if (backend === "none") {
    return {
      available: false,
      activeBackend: "none",
      donsetchInstalled,
      detail: "Turned off — agents won't see tc web_search.",
    };
  }
  if (backend === "donsetch") {
    return donsetchInstalled
      ? {
          available: true,
          activeBackend: "donsetch",
          donsetchInstalled: true,
          detail: "Ready via donsetch.",
        }
      : {
          available: false,
          activeBackend: "none",
          donsetchInstalled: false,
          detail: "donsetch isn't installed on this device.",
        };
  }
  if (backend === "searxng") {
    if (peerId) {
      return {
        available: true,
        activeBackend: "peer",
        donsetchInstalled,
        detail: "Ready via linked device's SearXNG.",
      };
    }
    if (searxngUrl) {
      return {
        available: true,
        activeBackend: "searxng",
        donsetchInstalled,
        detail: `Ready via SearXNG (${searxngUrl}).`,
      };
    }
    return {
      available: false,
      activeBackend: "none",
      donsetchInstalled,
      detail: "Enter a SearXNG URL or pick a linked device that shares one.",
    };
  }

  // backend === "auto"
  if (peerId) {
    return {
      available: true,
      activeBackend: "peer",
      donsetchInstalled,
      detail: "Ready via linked device's SearXNG.",
    };
  }
  if (searxngUrl) {
    return {
      available: true,
      activeBackend: "searxng",
      donsetchInstalled,
      detail: `Ready via SearXNG (${searxngUrl}).`,
    };
  }
  if (donsetchInstalled) {
    return {
      available: true,
      activeBackend: "donsetch",
      donsetchInstalled: true,
      detail: "Ready via donsetch.",
    };
  }
  return {
    available: false,
    activeBackend: "none",
    donsetchInstalled: false,
    detail: "No search backend set up yet — tc web_search is hidden from agents until configured.",
  };
}

async function runInstallCmd(argv: string[], timeoutMs = 180_000): Promise<{ ok: boolean; output: string }> {
  try {
    const proc = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    const out = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(-2000);
    return { ok: code === 0, output: out };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Install `agent-browser` into `<home>/tools/agent-browser`, copy its native binary
 * into the managed path `agent-browser.ts` already looks up, and install headless Chrome.
 */
export async function installManagedAgentBrowser(home: string): Promise<{ ok: boolean; output: string }> {
  const npm = Bun.which("npm") ?? (process.platform === "win32" ? Bun.which("npm.cmd") : null);
  if (!npm) {
    return { ok: false, output: "Node.js / npm is required to install agent-browser." };
  }
  const dir = managedDirectory(home);
  await mkdir(dir, { recursive: true });
  const install = await runInstallCmd([npm, "install", "--prefix", dir, "agent-browser"], 240_000);
  if (!install.ok) {
    return { ok: false, output: `npm install agent-browser failed: ${install.output}` };
  }

  const name = nativeName();
  const target = managedBinary(home);
  if (name && target) {
    const packaged = join(dir, "node_modules", "agent-browser", "bin", name);
    if (existsSync(packaged)) {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(packaged, target);
      // Install headless Chrome if needed (non-fatal if Chrome is already present).
      const chrome = await runInstallCmd([target, "install"], 240_000);
      forgetAgentBrowser();
      if (!chrome.ok) {
        return {
          ok: true,
          output: `Installed agent-browser to ${target} (Chrome install note: ${chrome.output || "check Chrome"}).`,
        };
      }
      return { ok: true, output: `Installed agent-browser and headless Chrome to ${dir}.` };
    }
  }
  forgetAgentBrowser();
  return { ok: false, output: "agent-browser installed, but its native binary was not found for this platform." };
}

export async function getDeviceDependenciesInfo(deps: {
  home: string;
  sandbox: SandboxService;
}): Promise<DeviceDependenciesInfo> {
  const settings = readSettings(deps.home);
  const gitPath = findGitExecutable();
  const shell = resolveBashExecutable();
  const webSearch = detectWebSearchAvailability(settings.webSearch);
  const abPath = await findAgentBrowser(deps.home);
  const uvPath = Bun.which("uv");
  const sbxAvail = await deps.sandbox.availability().catch(() => ({ ok: false, reason: "Unavailable" } as const));
  const toolsStatus = deps.sandbox.toolsStatus();
  const pyEnabled = settings.sandboxTools?.python === true;
  const tcEnabled = settings.sandboxTools?.toolchain === true;

  return {
    git: {
      installed: Boolean(gitPath),
      shellKind: shell.kind,
      ...(gitPath ? { path: gitPath } : {}),
    },
    webSearch,
    headlessBrowser: {
      installed: Boolean(abPath),
      managedPath: managedDirectory(deps.home),
      ...(abPath ? { binaryPath: abPath } : {}),
      detail: abPath
        ? "Installed — Discord and headless sessions can browse web pages."
        : "Not installed — desktop sessions use WebView2; install for Discord or headless browsing.",
    },
    sandbox: {
      available: sbxAvail.ok,
      detail: sbxAvail.ok ? "Ready for sandboxed sessions." : (sbxAvail as { reason?: string }).reason ?? "Not set up.",
    },
    sandboxToolchain: {
      enabled: tcEnabled,
      pandoc: tcEnabled ? toolsStatus.pandoc : "off",
      imagemagick: tcEnabled ? toolsStatus.imagemagick : "off",
      ripgrep: tcEnabled ? toolsStatus.ripgrep : "off",
      ffmpeg: toolsStatus.ffmpeg,
      remotion: tcEnabled ? toolsStatus.remotion : "off",
    },
    sandboxPython: {
      enabled: pyEnabled,
      uvInstalled: Boolean(uvPath),
      state: !pyEnabled ? "off" : toolsStatus.python,
      detail: !pyEnabled
        ? "Off — opt in to download uv-managed Python packages and yt-dlp for sandboxed sessions."
        : !uvPath
          ? "uv isn't installed on this device yet."
          : toolsStatus.python === "ready"
            ? "Ready (Python packages and yt-dlp on PATH in sandboxed sessions)."
            : toolsStatus.python === "preparing"
              ? "Setting up Python packages and yt-dlp…"
              : `Python setup: ${toolsStatus.python}`,
    },
    voice: voiceInstallInfo(deps.home),
  };
}

export async function installDeviceDependency(
  target: DependencyInstallTarget,
  deps: { home: string; sandbox: SandboxService; changed?: () => void },
): Promise<{ ok: boolean; output: string; dependencies: DeviceDependenciesInfo }> {
  let result: { ok: boolean; output: string };

  switch (target) {
    case "git": {
      if (process.platform !== "win32") {
        result = { ok: false, output: "Install git using your OS package manager." };
      } else {
        const winget = Bun.which("winget");
        if (!winget) {
          result = { ok: false, output: "winget isn't available; install Git for Windows from git-scm.com." };
        } else {
          result = await runInstallCmd([
            winget,
            "install",
            "--id",
            "Git.Git",
            "-e",
            "--source",
            "winget",
            "--accept-package-agreements",
            "--accept-source-agreements",
          ]);
        }
      }
      break;
    }
    case "agent-browser": {
      result = await installManagedAgentBrowser(deps.home);
      break;
    }
    case "uv": {
      if (process.platform === "win32") {
        const winget = Bun.which("winget");
        if (!winget) {
          result = { ok: false, output: "winget isn't available; install uv from docs.astral.sh/uv/." };
        } else {
          result = await runInstallCmd([
            winget,
            "install",
            "--id",
            "astral-sh.uv",
            "-e",
            "--source",
            "winget",
            "--accept-package-agreements",
            "--accept-source-agreements",
          ]);
        }
      } else {
        result = { ok: false, output: "Install uv from https://docs.astral.sh/uv/getting-started/installation/." };
      }
      break;
    }
    case "sandbox-toolchain": {
      const prev = readSettings(deps.home).sandboxTools ?? {};
      writeSettings(deps.home, { sandboxTools: { ...prev, toolchain: true } });
      deps.sandbox.triggerToolchainSetup();
      result = { ok: true, output: "Enabled sandbox toolchain (pandoc, ImageMagick, ripgrep, Remotion); downloading in background." };
      break;
    }
    case "sandbox-python": {
      const prev = readSettings(deps.home).sandboxTools ?? {};
      writeSettings(deps.home, { sandboxTools: { ...prev, python: true } });
      deps.sandbox.triggerPythonSetup();
      result = { ok: true, output: "Enabled sandbox Python & yt-dlp; setting up in background." };
      break;
    }
    case "voice":
      result = startVoiceInstall(deps.home, () => deps.changed?.());
      break;
    case "voice-remove":
      result = removeVoiceInstall(deps.home);
      break;
  }

  const dependencies = await getDeviceDependenciesInfo(deps);
  return { ...result, dependencies };
}
