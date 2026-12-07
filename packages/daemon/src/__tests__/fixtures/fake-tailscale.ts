/**
 * A stand-in for the `tailscale` CLI. Usage: bun fake-tailscale.ts <state.json> <tailscale args...>
 * State: { status, config, calls, failServe?, failFunnel?, failOff? }. Implements just
 * `status --json`, `serve status --json`, `serve|funnel --bg --https=N <target>`
 * and `serve|funnel --https=N off`, keeping the serve config in the state file.
 */
import { readFileSync, writeFileSync } from "node:fs";

interface State {
  status: unknown;
  config: {
    TCP?: Record<string, unknown>;
    Web?: Record<string, unknown>;
    AllowFunnel?: Record<string, boolean>;
    Foreground?: Record<string, unknown>;
  };
  calls: string[][];
  failServe?: boolean;
  failFunnel?: boolean;
  failOff?: boolean;
}

const [statePath, ...args] = process.argv.slice(2);
const state = JSON.parse(readFileSync(statePath!, "utf8")) as State;
state.calls.push(args);
const save = () => writeFileSync(statePath!, JSON.stringify(state, null, 2));
const dns = String((state.status as { Self?: { DNSName?: string } }).Self?.DNSName ?? "").replace(/\.$/, "");

function fail(msg: string): never {
  save();
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

const [cmd, ...rest] = args;
if (cmd === "status" && rest[0] === "--json") {
  save();
  process.stdout.write(JSON.stringify(state.status));
  process.exit(0);
}
if ((cmd === "serve" || cmd === "funnel") && rest[0] === "status") {
  save();
  process.stdout.write(JSON.stringify(state.config));
  process.exit(0);
}
if (cmd === "serve" || cmd === "funnel") {
  const httpsArg = rest.find((a) => a.startsWith("--https="));
  if (!httpsArg) fail("unsupported");
  const port = httpsArg.slice("--https=".length);
  const key = `${dns}:${port}`;
  const last = rest[rest.length - 1]!;
  if (last === "off") {
    if (state.failOff) fail("off failed");
    if (!state.config.TCP?.[port]) fail(`error: no serve config for port ${port}`);
    delete state.config.TCP![port];
    delete state.config.Web?.[key];
    delete state.config.AllowFunnel?.[key];
    save();
    process.exit(0);
  }
  if (!rest.includes("--bg")) fail("foreground not supported in tests");
  if (cmd === "serve" && state.failServe) fail("serve failed");
  if (cmd === "funnel" && state.failFunnel) fail("funnel failed");
  if (state.config.TCP?.[port]) fail(`error: port ${port} already in use`);
  state.config.TCP = { ...state.config.TCP, [port]: { HTTPS: true } };
  state.config.Web = { ...state.config.Web, [key]: { Handlers: { "/": { Proxy: last } } } };
  if (cmd === "funnel") state.config.AllowFunnel = { ...state.config.AllowFunnel, [key]: true };
  save();
  process.exit(0);
}
fail(`unsupported: ${args.join(" ")}`);
