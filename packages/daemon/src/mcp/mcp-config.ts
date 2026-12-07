import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { McpServerSource, McpTransport } from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";

/**
 * Where MCP server definitions come from, and which ones are switched on.
 *
 *  - `<TEACODE_HOME>/mcp.json` (source "teacode"): the user's own servers, in
 *    Claude's `{ mcpServers: { name: {...} } }` shape. The only file teacode writes.
 *  - `~/.claude.json` `mcpServers` ("claude") and `projects[<cwd>].mcpServers`
 *    ("claude-project"), the project's `.mcp.json` ("project") and
 *    `$CODEX_HOME/config.toml` `[mcp_servers.*]` ("codex"): read-only imports.
 *  - `<chatRoot>/mcp-config.json`: on/off per server id. Servers are on by
 *    default (except a codex server marked `enabled = false`).
 *
 * Definitions carry env and header values because the daemon needs them to
 * connect; nothing here is sent over RPC as is (see `McpHub.info`).
 */

export interface McpServerDef {
  /** "<source>:<name>", plus ":<hash of the project folder>" for project-scoped sources. */
  id: string;
  name: string;
  source: McpServerSource;
  projectPath?: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** stdio working folder (codex `cwd`; else the project folder for project sources). */
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Header name -> `${VAR}` template filled from the daemon's environment (codex `env_http_headers`, `bearer_token_env_var`). */
  envHeaders?: Record<string, string>;
  /** Default when the toggle file says nothing. */
  defaultEnabled: boolean;
}

/** What `mcp.add` writes to `<TEACODE_HOME>/mcp.json`. */
export interface McpAddInput {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpConfigOptions {
  /** TEACODE_HOME: holds mcp.json. */
  home: string;
  /** Chat root: holds mcp-config.json (the toggles). */
  chatRoot: string;
  /** The user's home folder (~/.claude.json, ~/.codex). Default: os.homedir(). */
  homeDir?: string;
  /** Default: $CODEX_HOME, else <homeDir>/.codex. */
  codexHome?: string;
}

interface TogglesFile {
  version: 1;
  enabled: Record<string, boolean>;
}

/** Precedence when two sources define the same server: earlier wins. */
const SOURCE_ORDER: McpServerSource[] = ["teacode", "project", "claude-project", "claude", "codex"];

export class McpConfigStore {
  readonly mcpJsonPath: string;
  readonly togglesPath: string;
  private readonly homeDir: string;
  private readonly codexHome: string;

  constructor(opts: McpConfigOptions) {
    this.mcpJsonPath = join(opts.home, "mcp.json");
    this.togglesPath = join(opts.chatRoot, "mcp-config.json");
    this.homeDir = resolve(opts.homeDir ?? (process.env.USERPROFILE || process.env.HOME || homedir()));
    this.codexHome = opts.codexHome
      ? resolve(opts.codexHome)
      : process.env.CODEX_HOME
        ? resolve(process.env.CODEX_HOME)
        : join(this.homeDir, ".codex");
  }

  /**
   * Every server visible from these project folders (none: user-level servers
   * only), deduped and in precedence order. Unreadable files are skipped.
   */
  loadDefinitions(cwds: Iterable<string> = []): McpServerDef[] {
    const all: McpServerDef[] = [];
    all.push(...this.readTeacode());
    const claude = readJson(join(this.homeDir, ".claude.json"));
    const seenProjects = new Set<string>();
    for (const cwd of cwds) {
      const key = pathKey(cwd);
      if (seenProjects.has(key)) continue;
      seenProjects.add(key);
      all.push(...readProjectMcpJson(cwd, this.homeDir));
      all.push(...readClaudeProject(claude, cwd));
    }
    all.push(...parseServers(claude?.mcpServers, "claude"));
    all.push(...this.readCodex());
    return dedupe(all.filter((d) => !isTeacodeItself(d)));
  }

  // --- <TEACODE_HOME>/mcp.json ------------------------------------------------

  private readTeacodeRaw(): Record<string, unknown> {
    const raw = readJson(this.mcpJsonPath);
    return raw && typeof raw === "object" ? raw : {};
  }

  private readTeacode(): McpServerDef[] {
    return parseServers(this.readTeacodeRaw().mcpServers, "teacode");
  }

  /** Add (or replace) a server in mcp.json. Returns its definition. */
  addTeacodeServer(input: McpAddInput): McpServerDef {
    const file = this.readTeacodeRaw();
    const servers =
      file.mcpServers && typeof file.mcpServers === "object" ? { ...(file.mcpServers as Record<string, unknown>) } : {};
    const entry: Record<string, unknown> =
      input.transport === "stdio"
        ? { command: input.command, ...(input.args?.length ? { args: input.args } : {}), ...(input.env && Object.keys(input.env).length ? { env: input.env } : {}) }
        : { type: input.transport, url: input.url, ...(input.headers && Object.keys(input.headers).length ? { headers: input.headers } : {}) };
    servers[input.name] = entry;
    // It can hold API keys: private to this user.
    writePrivateFileAtomic(this.mcpJsonPath, `${JSON.stringify({ ...file, mcpServers: servers }, null, 2)}\n`);
    const def = parseServers({ [input.name]: entry }, "teacode")[0];
    if (!def) throw new Error("Invalid MCP server definition");
    return def;
  }

  /** Remove a server from mcp.json. False if it isn't there. */
  removeTeacodeServer(name: string): boolean {
    const file = this.readTeacodeRaw();
    const servers =
      file.mcpServers && typeof file.mcpServers === "object" ? { ...(file.mcpServers as Record<string, unknown>) } : {};
    if (!Object.hasOwn(servers, name)) return false;
    delete servers[name];
    writePrivateFileAtomic(this.mcpJsonPath, `${JSON.stringify({ ...file, mcpServers: servers }, null, 2)}\n`);
    return true;
  }

  // --- codex ----------------------------------------------------------------

  private readCodex(): McpServerDef[] {
    return readCodexServers(this.codexHome);
  }

  // --- toggles ----------------------------------------------------------------

  loadToggles(): TogglesFile {
    const raw = readJson(this.togglesPath);
    const enabled: Record<string, boolean> = {};
    if (raw && typeof raw.enabled === "object" && raw.enabled !== null) {
      for (const [k, v] of Object.entries(raw.enabled as Record<string, unknown>)) {
        if (typeof v === "boolean") enabled[k] = v;
      }
    }
    return { version: 1, enabled };
  }

  isEnabled(def: McpServerDef, toggles: TogglesFile = this.loadToggles()): boolean {
    return toggles.enabled[def.id] ?? def.defaultEnabled;
  }

  setEnabled(serverId: string, enabled: boolean): void {
    const toggles = this.loadToggles();
    toggles.enabled[serverId] = enabled;
    writePrivateFileAtomic(this.togglesPath, `${JSON.stringify(toggles, null, 2)}\n`);
  }

  forget(serverId: string): void {
    const toggles = this.loadToggles();
    if (!(serverId in toggles.enabled)) return;
    delete toggles.enabled[serverId];
    writePrivateFileAtomic(this.togglesPath, `${JSON.stringify(toggles, null, 2)}\n`);
  }
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** TOML via Bun's built-in parser. */
function readCodexServers(codexHome: string): McpServerDef[] {
  const path = join(codexHome, "config.toml");
  let parsed: Record<string, unknown> | null = null;
  try {
    if (!existsSync(path)) return [];
    parsed = parseToml(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  const servers = parsed?.mcp_servers;
  if (!servers || typeof servers !== "object") return [];
  const out: McpServerDef[] = [];
  for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const envHeaders: Record<string, string> = {};
    for (const [header, varName] of Object.entries(stringRecord(v.env_http_headers) ?? {})) {
      envHeaders[header] = `\${${varName}}`;
    }
    if (typeof v.bearer_token_env_var === "string") envHeaders.Authorization = `Bearer \${${v.bearer_token_env_var}}`;
    const def = toDef(name, "codex", {
      type: typeof v.url === "string" ? "http" : "stdio",
      command: v.command,
      args: v.args,
      env: v.env,
      url: v.url,
      headers: v.http_headers,
      cwd: v.cwd,
    });
    if (!def) continue;
    if (Object.keys(envHeaders).length) def.envHeaders = envHeaders;
    if (v.enabled === false) def.defaultEnabled = false;
    out.push(def);
  }
  return out;
}

/** Codex's own config folder, as the codex binary finds it: $CODEX_HOME, else ~/.codex. */
export function defaultCodexHome(): string {
  if (process.env.CODEX_HOME) return resolve(process.env.CODEX_HOME);
  return join(resolve(process.env.USERPROFILE || process.env.HOME || homedir()), ".codex");
}

/**
 * Servers in Codex's config.toml that teacode imports (and so serves to Codex
 * again through its own MCP server). Codex loads them natively too, so its
 * threads turn these off by name. Only names Codex can address with a dotted
 * `-c mcp_servers.<name>.…` override are returned.
 */
export function codexImportedServerNames(codexHome: string = defaultCodexHome()): string[] {
  return readCodexServers(codexHome)
    .filter((d) => !isTeacodeItself(d) && /^[A-Za-z0-9_-]+$/.test(d.name))
    .map((d) => d.name);
}

export function parseToml(text: string): Record<string, unknown> {
  return Bun.TOML.parse(text) as Record<string, unknown>;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return out;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/** Case- and separator-insensitive on Windows. */
export function pathKey(path: string): string {
  const p = resolve(path).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function toDef(
  name: string,
  source: McpServerSource,
  raw: Record<string, unknown>,
  projectPath?: string,
): McpServerDef | null {
  if (!name || name.length > 128) return null;
  const typeRaw = typeof raw.type === "string" ? raw.type.toLowerCase() : undefined;
  const url = typeof raw.url === "string" ? raw.url : undefined;
  const command = typeof raw.command === "string" && raw.command.trim() ? raw.command : undefined;
  let transport: McpTransport;
  if (typeRaw === "sse") transport = "sse";
  else if (typeRaw === "http" || typeRaw === "streamable-http" || typeRaw === "streamablehttp") transport = "http";
  else if (typeRaw === "stdio" || (!typeRaw && command)) transport = "stdio";
  else if (!typeRaw && url) transport = "http";
  else return null;
  if (transport === "stdio" ? !command : !url) return null;
  const id = projectPath ? `${source}:${name}:${shortHash(pathKey(projectPath))}` : `${source}:${name}`;
  const def: McpServerDef = { id, name, source, transport, defaultEnabled: true };
  if (projectPath) def.projectPath = projectPath;
  if (transport === "stdio") {
    def.command = command;
    def.args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : [];
    const env = stringRecord(raw.env);
    if (env && Object.keys(env).length) def.env = env;
    if (typeof raw.cwd === "string" && raw.cwd) def.cwd = raw.cwd;
    else if (projectPath) def.cwd = projectPath;
  } else {
    def.url = url;
    const headers = stringRecord(raw.headers);
    if (headers && Object.keys(headers).length) def.headers = headers;
  }
  return def;
}

function parseServers(value: unknown, source: McpServerSource, projectPath?: string): McpServerDef[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const out: McpServerDef[] = [];
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const def = toDef(name, source, raw as Record<string, unknown>, projectPath);
    if (def) out.push(def);
  }
  return out;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Folders from `cwd` up to its git root (or just `cwd` outside a repository),
 * nearest first, never the home folder itself.
 */
export function projectChain(cwd: string, homeDir: string): string[] {
  const start = resolve(cwd);
  const homeKey = pathKey(homeDir);
  if (!isDirectory(start) || pathKey(start) === homeKey) return [];
  const chain: string[] = [];
  let current = start;
  for (let depth = 0; depth < 32; depth++) {
    if (pathKey(current) !== homeKey) chain.push(current);
    if (existsSync(join(current, ".git"))) return chain;
    const parent = dirname(current);
    if (parent === current || pathKey(current) === homeKey) break;
    current = parent;
  }
  return [start];
}

function readProjectMcpJson(cwd: string, homeDir: string): McpServerDef[] {
  const out: McpServerDef[] = [];
  for (const dir of projectChain(cwd, homeDir)) {
    const file = readJson(join(dir, ".mcp.json"));
    if (file) out.push(...parseServers(file.mcpServers, "project", dir));
  }
  return out;
}

/** `~/.claude.json` `projects[<folder>].mcpServers` for the nearest folder at or above `cwd` that has an entry. */
function readClaudeProject(claude: Record<string, unknown> | null, cwd: string): McpServerDef[] {
  const projects = claude?.projects;
  if (!projects || typeof projects !== "object") return [];
  const byKey = new Map<string, { path: string; value: unknown }>();
  for (const [path, value] of Object.entries(projects as Record<string, unknown>)) {
    byKey.set(pathKey(path), { path, value });
  }
  let current = resolve(cwd);
  for (let depth = 0; depth < 32; depth++) {
    const hit = byKey.get(pathKey(current));
    if (hit && hit.value && typeof hit.value === "object") {
      const servers = parseServers((hit.value as Record<string, unknown>).mcpServers, "claude-project", resolve(hit.path));
      if (servers.length) return servers;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return [];
}

/** teacode's own server, as Claude or a project might list it: never re-imported. */
function isTeacodeItself(def: McpServerDef): boolean {
  if (def.name.toLowerCase() === "teacode") return true;
  return (def.args ?? []).some((a) => /mcp-bash-server(\.ts)?$/i.test(a.replace(/\\/g, "/")));
}

/** What a server runs or connects to, for dedupe. */
function signature(def: McpServerDef): string {
  return def.transport === "stdio"
    ? `stdio\0${def.command}\0${(def.args ?? []).join("\0")}`
    : `${def.transport}\0${def.url}`;
}

/** Same name and same command/url: keep the one from the highest-precedence source. */
function dedupe(defs: McpServerDef[]): McpServerDef[] {
  const sorted = [...defs].sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source));
  const seenIds = new Set<string>();
  const seenNameSig = new Set<string>();
  const out: McpServerDef[] = [];
  for (const def of sorted) {
    if (seenIds.has(def.id)) continue;
    const key = `${def.name.toLowerCase()}\0${signature(def)}`;
    if (seenNameSig.has(key)) continue;
    seenIds.add(def.id);
    seenNameSig.add(key);
    out.push(def);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Values the daemon resolves only when it connects
// ---------------------------------------------------------------------------

/** `${VAR}` and `${VAR:-default}`, as Claude's .mcp.json allows. */
export function expandEnvVars(text: string, env: Record<string, string | undefined> = process.env): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => {
    const value = env[name];
    return value !== undefined && value !== "" ? value : (fallback ?? "");
  });
}

/** A URL safe to show: no user info, no query string, no fragment. */
export function displayUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return url.split(/[?#]/)[0];
  }
}
