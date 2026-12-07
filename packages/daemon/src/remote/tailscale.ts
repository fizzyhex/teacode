import { existsSync } from "node:fs";
import type { TailscaleStatus } from "@teacode/protocol";

/** Ports Funnel accepts unless the tailnet policy says otherwise. */
export const DEFAULT_FUNNEL_PORTS = [443, 8443, 10000];

const WINDOWS_CLI = "C:\\Program Files\\Tailscale\\tailscale.exe";
const MAC_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/**
 * Where the `tailscale` CLI is, as an argv prefix. `TEACODE_TAILSCALE` overrides
 * discovery (a path). Null when Tailscale isn't installed.
 */
export function findTailscaleCli(): string[] | null {
  const override = process.env.TEACODE_TAILSCALE?.trim();
  if (override) return existsSync(override) ? [override] : null;
  const onPath = Bun.which("tailscale");
  if (onPath) return [onPath];
  if (process.platform === "win32" && existsSync(WINDOWS_CLI)) return [WINDOWS_CLI];
  if (process.platform === "darwin" && existsSync(MAC_CLI)) return [MAC_CLI];
  return null;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** One handler in a serve config, e.g. `{ Proxy: "http://127.0.0.1:4789" }`. */
interface ServeHandler {
  Proxy?: string;
  Path?: string;
  Text?: string;
}

/** The parts of `tailscale serve status --json` we read (ipn.ServeConfig). */
export interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean; HTTP?: boolean; TCPForward?: string; TerminateTLS?: string }>;
  Web?: Record<string, { Handlers?: Record<string, ServeHandler> }>;
  AllowFunnel?: Record<string, boolean>;
  /** Foreground `tailscale serve` sessions, keyed by session id. */
  Foreground?: Record<string, ServeConfig>;
  Services?: Record<string, unknown>;
}

/** What we learn from `tailscale status --json`. */
export interface TailscaleInfo extends TailscaleStatus {
  /** Ports Funnel may use on this node. */
  funnelPorts: number[];
}

interface StatusJson {
  BackendState?: string;
  CertDomains?: string[] | null;
  Self?: {
    DNSName?: string;
    Capabilities?: string[] | null;
    CapMap?: Record<string, unknown> | null;
  } | null;
}

const FUNNEL_PORTS_CAP = "https://tailscale.com/cap/funnel-ports";

/** Turn `tailscale status --json` output into a TailscaleStatus with one actionable problem line. */
export function parseTailscaleStatus(raw: string): TailscaleInfo {
  let json: StatusJson;
  try {
    json = JSON.parse(raw) as StatusJson;
  } catch {
    return {
      installed: true,
      running: false,
      funnelPorts: [],
      problem: "Tailscale didn't answer. Make sure it's running on this computer.",
    };
  }
  const state = json.BackendState ?? "";
  const running = state === "Running";
  const dnsName = json.Self?.DNSName?.replace(/\.$/, "") || undefined;
  const caps = new Set<string>([
    ...(json.Self?.Capabilities ?? []),
    ...Object.keys(json.Self?.CapMap ?? {}),
  ]);
  const httpsEnabled = (json.CertDomains?.length ?? 0) > 0 || caps.has("https");
  const funnelAllowed = caps.has("funnel") || caps.has("https://tailscale.com/cap/funnel");

  let funnelPorts = funnelAllowed ? [...DEFAULT_FUNNEL_PORTS] : [];
  for (const cap of caps) {
    if (!cap.startsWith(`${FUNNEL_PORTS_CAP}?`)) continue;
    const ports = new URLSearchParams(cap.slice(cap.indexOf("?") + 1)).get("ports");
    if (ports) {
      funnelPorts = ports
        .split(",")
        .map((p) => Number(p.trim()))
        .filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
    }
  }

  let problem: string | undefined;
  if (!running) {
    problem =
      state === "NeedsLogin" || state === "NoState"
        ? "Sign in to Tailscale on this computer."
        : state === "NeedsMachineAuth"
          ? "Approve this computer in the Tailscale admin console."
          : "Start Tailscale on this computer.";
  } else if (!dnsName) {
    problem = "Turn on MagicDNS in the Tailscale admin console.";
  } else if (!httpsEnabled) {
    problem = "Turn on HTTPS certificates in the Tailscale admin console.";
  }

  return {
    installed: true,
    running,
    dnsName: running ? dnsName : undefined,
    httpsEnabled: running ? httpsEnabled : undefined,
    funnelAllowed: running ? funnelAllowed : undefined,
    problem,
    funnelPorts: running ? funnelPorts : [],
  };
}

/** Parse `tailscale serve status --json`. Empty output means no config. Throws on anything else. */
export function parseServeConfig(raw: string): ServeConfig {
  const text = raw.trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Unexpected serve status");
  return parsed as ServeConfig;
}

function* allConfigs(config: ServeConfig): Generator<ServeConfig> {
  yield config;
  for (const fg of Object.values(config.Foreground ?? {})) if (fg) yield fg;
}

/** Is anything (ours or not, background or foreground) configured on this HTTPS port? */
export function portInUse(config: ServeConfig, port: number): boolean {
  for (const c of allConfigs(config)) {
    if (c.TCP?.[String(port)]) return true;
    for (const hostPort of Object.keys(c.Web ?? {})) {
      if (hostPort.endsWith(`:${port}`)) return true;
    }
  }
  return false;
}

/**
 * Is the background config on `port` exactly what we set up: a single root
 * handler proxying to `target`? Anything else there belongs to someone else.
 */
export function portServesTarget(config: ServeConfig, dnsName: string, port: number, target: string): boolean {
  return ourHandler(config, dnsName, port, target) === "alone";
}

/**
 * What became of the root handler we configured on `port`:
 *  - "alone": still ours, and the only handler there (safe to turn the port off).
 *  - "shared": still ours, but someone added other handlers next to it, so
 *    turning the port off would remove theirs too.
 *  - "gone": not there any more, or it proxies somewhere else (not ours).
 */
export function ourHandler(
  config: ServeConfig,
  dnsName: string,
  port: number,
  target: string,
): "alone" | "shared" | "gone" {
  const handlers = config.Web?.[`${dnsName}:${port}`]?.Handlers ?? {};
  const root = handlers["/"];
  if (!root || normalizeTarget(root.Proxy) !== normalizeTarget(target)) return "gone";
  return Object.keys(handlers).length === 1 ? "alone" : "shared";
}

function normalizeTarget(t: string | undefined): string {
  return (t ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * The `tailscale` CLI. Every command we run is listed here; nothing else
 * touches the node's config, and never `serve reset` / `funnel reset`.
 */
export class TailscaleCli {
  constructor(
    private readonly argv: string[],
    private readonly timeoutMs = 20_000,
  ) {}

  private async run(args: string[]): Promise<CliResult> {
    const proc = Bun.spawn([...this.argv, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
      windowsHide: true,
    });
    const timer = setTimeout(() => proc.kill(), this.timeoutMs);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }

  async status(): Promise<TailscaleInfo> {
    const res = await this.run(["status", "--json"]);
    // `status --json` prints JSON even when stopped or logged out (exit code may be non-zero).
    return parseTailscaleStatus(res.stdout);
  }

  /** Raw `tailscale status --json` (teacode Mesh reads its Self, User and Peer maps). */
  async statusJson(): Promise<string> {
    return (await this.run(["status", "--json"])).stdout;
  }

  async serveConfig(): Promise<ServeConfig> {
    const res = await this.run(["serve", "status", "--json"]);
    if (res.code !== 0) throw new Error(cliError(res, "Couldn't read the Tailscale Serve settings."));
    return parseServeConfig(res.stdout);
  }

  /**
   * `tailscale serve --bg --https=<port> <target>` (tailnet only). tailscaled
   * proxies with the original Host and *sets* X-Forwarded-For to the peer's
   * address (any value the client sent is dropped).
   */
  async serve(port: number, target: string): Promise<void> {
    const res = await this.run(["serve", "--bg", `--https=${port}`, target]);
    if (res.code !== 0) throw new Error(cliError(res, "Tailscale couldn't start serving teacode."));
  }

  /** `tailscale funnel --bg --https=<port> <target>` (public internet). */
  async funnel(port: number, target: string): Promise<void> {
    const res = await this.run(["funnel", "--bg", `--https=${port}`, target]);
    if (res.code !== 0) throw new Error(cliError(res, "Tailscale couldn't start sharing the session."));
  }

  /** Remove the handler on one port: `tailscale serve|funnel --https=<port> off`. */
  async off(kind: "serve" | "funnel", port: number): Promise<void> {
    const res = await this.run([kind, `--https=${port}`, "off"]);
    if (res.code !== 0) throw new Error(cliError(res, "Tailscale couldn't remove the teacode settings."));
  }
}

function cliError(res: CliResult, fallback: string): string {
  const detail = (res.stderr || res.stdout).trim().split(/\r?\n/).find((l) => l.trim()) ?? "";
  return detail ? `${fallback} Tailscale said: ${detail.slice(0, 200)}` : fallback;
}
