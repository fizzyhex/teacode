// What a sandbox host worker needs of Anthropic's sandbox-runtime (srt): set
// the session's policy up once, then turn each command into the argv and
// environment that run it inside the sandbox. Behind an interface so the
// worker logic is testable with a fake (tests run commands unsandboxed).

import { isLoopbackSecretName, isLoopbackSentinel, loopbackFilter, LoopbackSecrets } from "./loopback-secrets.ts";
import type { WorkerPolicy } from "./protocol.ts";
import { vendorSecretDecision, VendorSecrets } from "./vendor-secrets.ts";
import { appendFileSync } from "node:fs";
import type { FilterRequestCallback, RequestDecision, RequestInfo } from "@anthropic-ai/sandbox-runtime";

/** srt's ask answer: only `true` allows; `{ allow: false, reason }` denies, and the client reads the reason. */
export type AskAnswer = true | { allow: false; reason: string };

export type AskCallback = (dest: { host: string; port: number }) => Promise<AskAnswer>;

export interface SandboxBackend {
  /** Set the session's sandbox up (ACL grants, proxies, the WFP check on Windows). Throws when it can't. */
  initialize(policy: WorkerPolicy, ask: AskCallback): Promise<void>;
  /**
   * The argv (spawned with `shell: false`) and environment that run `command`
   * under `policy.shell -c` inside the sandbox, with `env` laid over what the
   * sandbox gives it.
   */
  wrap(command: string, opts: { cwd: string; env: Record<string, string>; commandId: string }): Promise<{
    argv: string[];
    env: Record<string, string>;
  }>;
  /** Undo what initialize did (except srt's kept write grants). */
  reset(): Promise<void>;
  /**
   * A masked credential's real value (`policy.credentials`): kept in this
   * process's environment, where srt reads it, and swapped in for the
   * sentinel a running command already holds once initialized.
   */
  setSecret?(name: string, value: string): void;
  /**
   * A sentinel a command holds for a secret bound for the daemon
   * (`policy.loopbackSecrets`), or its revocation (`null`).
   */
  setLoopbackSecret?(sentinel: string, value: string | null): void;
  /** A sentinel for the vendor's API sign-in (`policy.vendorSecrets`), or its revocation (`null`). */
  setVendorSecret?(sentinel: string, value: string | null): void;
}

/**
 * What of a command's variables may go into the sandbox: a variable that only
 * ever holds a sentinel there (loopback-secrets.ts) is dropped unless it holds
 * one. The daemon swaps them before a `run` is sent; this is the last check
 * before srt-win's command line (or the spawn environment).
 */
export function sandboxSafeEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (isLoopbackSecretName(k) && !isLoopbackSentinel(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Lay `overlay` over an srt-win argv: replace an existing `--env KEY=…`
 * (srt's own PATH, say) or add `--env KEY=VALUE` before the `--` that starts
 * the target. srt-win passes the child nothing of the broker's environment
 * except what is named this way.
 */
export function overlaySrtWinEnv(argv: string[], overlay: Record<string, string>): string[] {
  const out = [...argv];
  const sep = out.indexOf("--");
  if (sep < 0) throw new Error("srt-win argv without a `--` before the target");
  let end = sep;
  for (const [key, value] of Object.entries(overlay)) {
    const pair = `${key}=${value}`;
    let replaced = false;
    for (let i = 0; i < end - 1; i++) {
      if (out[i] === "--env" && out[i + 1]!.toUpperCase().startsWith(`${key.toUpperCase()}=`)) {
        out[i + 1] = pair;
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      out.splice(end, 0, "--env", pair);
      end += 2;
    }
  }
  return out;
}

/** The real backend: srt's SandboxManager, loaded on first use. */
export function srtBackend(): SandboxBackend {
  let srt: typeof import("@anthropic-ai/sandbox-runtime") | undefined;
  let policy: WorkerPolicy | undefined;
  const loopback = new LoopbackSecrets();
  const vendor = new VendorSecrets();
  const load = async () => (srt ??= await import("@anthropic-ai/sandbox-runtime"));
  return {
    async initialize(p, ask) {
      const m = await load();
      policy = p;
      await m.SandboxManager.initialize(
        {
          network: {
            allowedDomains: p.network.allowedDomains,
            deniedDomains: p.network.deniedDomains,
            // A vendor host: the proxy sees inside TLS, so it can put masked credentials back.
            ...(p.tlsTerminate ? { tlsTerminate: {} } : {}),
            // Sentinels for the daemon's own secrets become real values on their
            // way to its exact loopback host:port, over plain HTTP (never leaves
            // the machine): the only headers this hook sets.
            ...(requestFilter(p, loopback, vendor)),
          },
          filesystem: {
            denyRead: p.filesystem.denyRead,
            ...(p.filesystem.allowRead?.length ? { allowRead: p.filesystem.allowRead } : {}),
            allowWrite: p.filesystem.allowWrite,
            denyWrite: p.filesystem.denyWrite,
          },
          ...(p.srtWinPath ? { windows: { srtWin: { path: p.srtWinPath } } } : {}),
          ...(p.credentials?.envVars.length
            ? { credentials: { envVars: p.credentials.envVars.map((v) => ({ name: v.name, mode: "mask" as const, injectHosts: v.injectHosts })) } }
            : {}),
        },
        async (dest) => ask({ host: dest.host, port: dest.port ?? 0 }),
      );
    },
    async wrap(command, opts) {
      const m = await load();
      if (!policy) throw new Error("the sandbox is not initialized");
      const wrapped = await m.SandboxManager.wrapWithSandboxArgv(command, policy.shell, undefined, undefined, opts.cwd, {
        commandId: opts.commandId,
      });
      // A masked credential's name is srt's to set (to its sentinel): never from
      // the caller, and never its real value in what the sandbox is spawned with.
      const masked = new Set((policy.credentials?.envVars ?? []).map((v) => v.name.toUpperCase()));
      const caller: Record<string, string> = {};
      for (const [k, v] of Object.entries(sandboxSafeEnv(opts.env))) if (!masked.has(k.toUpperCase())) caller[k] = v;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(sandboxSafeEnv(wrapped.env))) if (!masked.has(k.toUpperCase())) env[k] = v;
      if (process.platform === "win32") return { argv: overlaySrtWinEnv(wrapped.argv, caller), env };
      // macOS/Linux: the sandboxed process inherits the spawn environment.
      return { argv: wrapped.argv, env: { ...env, ...caller } };
    },
    async reset() {
      loopback.clear();
      vendor.clear();
      if (srt) await srt.SandboxManager.reset();
    },
    setLoopbackSecret(sentinel, value) {
      loopback.set(sentinel, value);
    },
    setVendorSecret(sentinel, value) {
      vendor.set(sentinel, value);
    },
    setSecret(name, value) {
      process.env[name] = value;
      const entry = policy?.credentials?.envVars.find((v) => v.name === name);
      // Whole-value masking registers under the variable's name: the same
      // sentinel, now standing for the new value (srt's register is idempotent on it).
      if (srt && entry) srt.SandboxManager.getSentinelRegistry().register(name, value, entry.injectHosts);
    },
  };
}

/**
 * srt's `filterRequest` for a worker's policy: the vendor's sign-in sentinels
 * (vendor-secrets.ts) first, then the daemon's own loopback ones. None: no hook.
 */
export function requestFilter(
  p: Pick<WorkerPolicy, "loopbackSecrets" | "vendorSecrets" | "tlsTerminate">,
  loopback: LoopbackSecrets,
  vendor: VendorSecrets,
): { filterRequest?: FilterRequestCallback; allowPlaintextHeaderSet?: boolean } {
  const loopbackTargets = p.loopbackSecrets?.targets ?? [];
  const vendorTargets = p.tlsTerminate ? (p.vendorSecrets?.targets ?? []) : [];
  if (!loopbackTargets.length && !vendorTargets.length) return {};
  const loop = loopbackTargets.length ? loopbackFilter(loopback, loopbackTargets) : null;
  // Diagnostics: TEACODE_SANDBOX_TRACE=<file> appends each request's host, path and decision (no headers).
  const trace = process.env.TEACODE_SANDBOX_TRACE;
  const decide = async (request: Request, info?: RequestInfo): Promise<RequestDecision> => {
    if (vendorTargets.length) {
      const decision = vendorSecretDecision(vendor, vendorTargets, request, info);
      if (decision) return decision;
    }
    return loop ? loop(request, info) : { action: "allow" };
  };
  const filterRequest: FilterRequestCallback = async (request, info) => {
    const decision = await decide(request, info);
    if (trace) {
      const path = (info?.requestTarget ?? "").split("?")[0];
      try {
        appendFileSync(trace, `${info?.scheme ?? "?"} ${info?.target?.host ?? "?"}:${info?.target?.port ?? "?"} ${request.method} ${path} -> ${decision.action}${decision.setHeaders?.length ? " (swapped)" : ""}\n`);
      } catch {
        // Diagnostics only
      }
    }
    return decision;
  };
  // Plain-HTTP header sets: only the loopback swap makes any (vendor swaps need HTTPS).
  return { filterRequest, ...(loopbackTargets.length ? { allowPlaintextHeaderSet: true } : {}) };
}
