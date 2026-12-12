// What a sandbox host worker needs of Anthropic's sandbox-runtime (srt): set
// the session's policy up once, then turn each command into the argv and
// environment that run it inside the sandbox. Behind an interface so the
// worker logic is testable with a fake (tests run commands unsandboxed).

import type { WorkerPolicy } from "./protocol.ts";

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
          },
          filesystem: {
            denyRead: p.filesystem.denyRead,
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
      for (const [k, v] of Object.entries(opts.env)) if (!masked.has(k.toUpperCase())) caller[k] = v;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(wrapped.env)) if (v !== undefined && !masked.has(k.toUpperCase())) env[k] = v;
      if (process.platform === "win32") return { argv: overlaySrtWinEnv(wrapped.argv, caller), env };
      // macOS/Linux: the sandboxed process inherits the spawn environment.
      return { argv: wrapped.argv, env: { ...env, ...caller } };
    },
    async reset() {
      if (srt) await srt.SandboxManager.reset();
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
