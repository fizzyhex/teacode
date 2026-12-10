import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { normalizeBody, normalizeDescription, normalizeName, normalizeType } from "./memory-checks.ts";
import { MEMORY_HELP } from "./memory-prompt.ts";
import {
  clip,
  dirOf,
  firstLine,
  formatMemoryFile,
  INDEX_DESCRIPTION_MAX,
  MEMORY_TYPES,
  parseMemoryFile,
  readAll,
  rebuildIndex,
  writeAtomicSync,
  type MemoryRecord,
  type MemoryScope,
  type MemoryScopes,
  type MemoryType,
} from "./memory-store.ts";

/** What `tc memory` prints, and the row the session shows for it. */
export interface MemoryCommandResult {
  output: string;
  isError: boolean;
  /** "memory save no-coauthor-trailer" */
  title: string;
  /** The row's short status, e.g. "updated", "3 memories". */
  detail?: string;
  /** The subcommand that ran (`help` for the help). */
  action: string;
}

export interface MemoryCommandContext {
  scopes: MemoryScopes;
  /** Today, for messages that name dates. */
  now?: Date;
}

const USAGE = "Usage: tc memory <save|list|show|search|delete> ... (`tc memory --help` for the format)";

const err = (action: string, output: string, title = `memory ${action}`): MemoryCommandResult => ({
  output,
  isError: true,
  title,
  action,
});

/** Runs one `tc memory` command: `args` as the CLI got them, `stdin` when it was piped. */
export function runMemoryCommand(args: string[], stdin: string | null, ctx: MemoryCommandContext): MemoryCommandResult {
  const sub = (args[0] ?? "").toLowerCase();
  const rest = args.slice(1);
  if (!sub || sub === "--help" || sub === "-h" || sub === "help" || rest.includes("--help") || rest.includes("-h")) {
    return { output: MEMORY_HELP, isError: false, title: "memory --help", action: "help" };
  }
  try {
    switch (sub) {
      case "save":
      case "add":
      case "update":
      case "write":
        return save(rest, stdin, ctx);
      case "list":
      case "ls":
        return list(ctx);
      case "show":
      case "read":
      case "cat":
      case "get":
        return show(rest, ctx);
      case "search":
      case "find":
      case "grep":
        return search(rest, ctx);
      case "delete":
      case "rm":
      case "remove":
      case "forget":
        return remove(rest, ctx);
      default:
        return err(sub, `Unknown subcommand: ${sub}. ${USAGE}`);
    }
  } catch (e) {
    return err(sub, `memory ${sub} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---------------------------------------------------------------------------

interface SaveArgs {
  name?: string;
  type?: string;
  description?: string;
  scope?: MemoryScope;
  body: string[];
}

function parseSaveArgs(args: string[]): SaveArgs | string {
  const out: SaveArgs = { body: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = /^(--?[A-Za-z-]+)=(.*)$/s.exec(a);
    const flag = eq ? eq[1]! : a;
    const value = (): string | undefined => (eq ? eq[2] : args[++i]);
    switch (flag) {
      case "-t":
      case "--type":
        out.type = value();
        break;
      case "-d":
      case "--desc":
      case "--description":
        out.description = value();
        break;
      case "-n":
      case "--name":
        out.name = value();
        break;
      case "-b":
      case "--body":
        out.body.push(value() ?? "");
        break;
      case "--project":
        out.scope = "project";
        break;
      case "--global":
      case "--user":
        out.scope = "global";
        break;
      case "--scope": {
        const v = (value() ?? "").toLowerCase();
        if (v !== "project" && v !== "global") return `--scope takes project or global, not "${v}".`;
        out.scope = v;
        break;
      }
      default:
        if (/^--?[A-Za-z]/.test(a) && a.length > 1) return `Unknown option ${a}.`;
        if (out.name === undefined) out.name = a;
        else out.body.push(a);
    }
  }
  return out;
}

/** Where a type is kept unless --project/--global says otherwise. */
function defaultScope(type: MemoryType): MemoryScope {
  return type === "user" || type === "feedback" ? "global" : "project";
}

function save(args: string[], stdin: string | null, ctx: MemoryCommandContext): MemoryCommandResult {
  const parsed = parseSaveArgs(args);
  if (typeof parsed === "string") return err("save", `${parsed}\nUsage: tc memory save <name> -t <type> -d "<description>" [--project|--global] [body]`);

  // The body: positional text, else stdin. A whole memory file (frontmatter) fills in what the flags left out.
  let bodyText = parsed.body.join(" ").trim();
  if (!bodyText && stdin) bodyText = stdin;
  const file = parseMemoryFile(bodyText);
  const fixes: string[] = [];

  const rawName = parsed.name ?? file.name ?? "";
  const name = normalizeName(rawName);
  if (!name) return err("save", `Missing <name>. Usage: tc memory save <name> -t <${MEMORY_TYPES.join("|")}> -d "<description>" [body]`);
  if (name !== rawName.trim()) fixes.push(`name "${rawName.trim()}" -> ${name}`);

  const all = readAll(ctx.scopes);
  const existing = all.find((r) => r.name === name);

  const rawType = parsed.type ?? file.type;
  let type = normalizeType(rawType);
  if (!type && rawType === undefined && existing) type = existing.type;
  if (!type) {
    return err(
      "save",
      rawType === undefined
        ? `Missing -t <type>: one of ${MEMORY_TYPES.join(", ")} (\`tc memory --help\` says which is which).`
        : `Unknown type "${rawType}": use one of ${MEMORY_TYPES.join(", ")}.`,
      `memory save ${name}`,
    );
  }
  if (rawType !== undefined && type !== rawType.trim()) fixes.push(`type "${rawType.trim()}" -> ${type}`);
  if (file.irregular.includes("type outside metadata")) fixes.push("frontmatter: type moved under metadata");

  const names = new Set(all.map((r) => r.name));
  names.add(name);
  const { body, fixes: bodyFixes } = normalizeBody(file.body, names);
  fixes.push(...bodyFixes);

  let description = normalizeDescription(parsed.description ?? file.description ?? "");
  if ((parsed.description ?? file.description ?? "").trim() && /\n/.test((parsed.description ?? file.description)!.trim())) {
    fixes.push("description joined into one line");
  }
  if (!description) {
    description = existing && !body ? existing.description : firstLine(body);
    if (!description) return err("save", `Missing -d "<description>": the fact or rule in one line.`, `memory save ${name}`);
    if (!existing || body) fixes.push("description taken from the body's first line");
  }
  // An update without a body keeps the old one (e.g. only a better description).
  const finalBody = body || (existing && !bodyText.trim() ? existing.body : "");

  let scope: MemoryScope = parsed.scope ?? existing?.scope ?? defaultScope(type);
  let scopeNote = "";
  if (scope === "project" && !ctx.scopes.project) {
    scope = "global";
    scopeNote = " (no project folder: kept globally)";
  }
  const dir = dirOf(ctx.scopes, scope)!;
  writeAtomicSync(join(dir, `${name}.md`), formatMemoryFile({ name, description, type, body: finalBody }));
  let moved = "";
  if (existing && existing.scope !== scope) {
    rmSync(existing.file, { force: true });
    rebuildIndex(dirOf(ctx.scopes, existing.scope)!, existing.scope);
    moved = `, moved from ${existing.scope}`;
  }
  rebuildIndex(dir, scope);

  const verb = existing ? "updated" : "saved";
  const where = scope === "project" ? `project ${ctx.scopes.project!.label}` : "global";
  const lines = [`${verb} ${name} [${type}, ${where}${moved}]${scopeNote}`];
  if (fixes.length) lines.push(`fixed: ${fixes.join("; ")}`);
  return { output: lines.join("\n"), isError: false, title: `memory save ${name}`, detail: verb, action: "save" };
}

// ---------------------------------------------------------------------------

function scopeHeading(ctx: MemoryCommandContext, scope: MemoryScope): string {
  return scope === "project" ? `project ${ctx.scopes.project?.label ?? ""}`.trim() : "global";
}

/** `- name [type]: description` lines under a heading per scope. */
export function formatListing(records: MemoryRecord[], ctx: MemoryCommandContext): string {
  const out: string[] = [];
  for (const scope of ["project", "global"] as const) {
    const these = records.filter((r) => r.scope === scope);
    if (these.length === 0) continue;
    out.push(`${scopeHeading(ctx, scope)}:`);
    for (const r of these) out.push(`- ${r.name} [${r.type}]: ${clip(r.description, INDEX_DESCRIPTION_MAX)}`);
  }
  return out.join("\n");
}

function list(ctx: MemoryCommandContext): MemoryCommandResult {
  const all = readAll(ctx.scopes);
  return {
    output: all.length ? formatListing(all, ctx) : "No memories yet.",
    isError: false,
    title: "memory list",
    detail: `${all.length} ${all.length === 1 ? "memory" : "memories"}`,
    action: "list",
  };
}

/** Names near `name`, for a "did you mean". */
function closeNames(all: MemoryRecord[], name: string): string[] {
  const parts = name.split("-").filter((p) => p.length >= 3);
  return all
    .filter((r) => r.name.includes(name) || name.includes(r.name) || parts.some((p) => r.name.includes(p)))
    .map((r) => r.name)
    .slice(0, 5);
}

function notFound(all: MemoryRecord[], name: string): string {
  const near = closeNames(all, name);
  return `No memory named ${name}.${near.length ? ` Did you mean: ${near.join(", ")}?` : " `tc memory list` shows them all."}`;
}

function show(args: string[], ctx: MemoryCommandContext): MemoryCommandResult {
  const wanted = args.filter((a) => !a.startsWith("-")).map(normalizeName).filter(Boolean);
  if (wanted.length === 0) return err("show", "Usage: tc memory show <name>...");
  const all = readAll(ctx.scopes);
  const parts: string[] = [];
  let missing = 0;
  for (const name of wanted) {
    const r = all.find((x) => x.name === name);
    if (!r) {
      missing++;
      parts.push(notFound(all, name));
      continue;
    }
    parts.push(`## ${r.name} [${r.type}, ${scopeHeading(ctx, r.scope)}]\n${r.description}${r.body ? `\n\n${r.body}` : ""}`);
  }
  return {
    output: parts.join("\n\n"),
    isError: missing === wanted.length,
    title: `memory show ${wanted.join(" ")}`,
    action: "show",
  };
}

const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "are", "was", "not", "use", "user"]);

function search(args: string[], ctx: MemoryCommandContext): MemoryCommandResult {
  const query = args.filter((a) => !a.startsWith("-")).join(" ").toLowerCase();
  const words = query.split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !STOP.has(w));
  if (words.length === 0) return err("search", "Usage: tc memory search <words>");
  const all = readAll(ctx.scopes);
  const scored = all
    .map((r) => {
      const head = `${r.name} ${r.description}`.toLowerCase();
      const body = r.body.toLowerCase();
      let score = 0;
      for (const w of words) score += head.includes(w) ? 2 : body.includes(w) ? 1 : 0;
      return { r, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
  if (scored.length === 0) {
    return { output: `No memories match "${query}".`, isError: false, title: `memory search ${query}`, detail: "0 found", action: "search" };
  }
  const lines: string[] = [];
  for (const { r } of scored) {
    lines.push(`- ${r.name} [${r.type}, ${scopeHeading(ctx, r.scope)}]: ${clip(r.description, INDEX_DESCRIPTION_MAX)}`);
    const hit = r.body.split("\n").find((l) => words.some((w) => l.toLowerCase().includes(w)) && !r.description.includes(l.trim()));
    if (hit?.trim()) lines.push(`  > ${clip(hit.trim(), 160)}`);
  }
  return { output: lines.join("\n"), isError: false, title: `memory search ${query}`, detail: `${scored.length} found`, action: "search" };
}

function remove(args: string[], ctx: MemoryCommandContext): MemoryCommandResult {
  const wanted = args.filter((a) => !a.startsWith("-")).map(normalizeName).filter(Boolean);
  if (wanted.length === 0) return err("delete", "Usage: tc memory delete <name>...");
  const all = readAll(ctx.scopes);
  const lines: string[] = [];
  const touched = new Set<MemoryScope>();
  let deleted = 0;
  for (const name of wanted) {
    const r = all.find((x) => x.name === name);
    if (!r || !existsSync(r.file)) {
      lines.push(notFound(all, name));
      continue;
    }
    rmSync(r.file, { force: true });
    touched.add(r.scope);
    deleted++;
    lines.push(`deleted ${name}`);
  }
  for (const scope of touched) rebuildIndex(dirOf(ctx.scopes, scope)!, scope);
  return {
    output: lines.join("\n"),
    isError: deleted === 0,
    title: `memory delete ${wanted.join(" ")}`,
    detail: deleted ? "deleted" : undefined,
    action: "delete",
  };
}
