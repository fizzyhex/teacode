import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  dateRelatives,
  mentionedPaths,
  NEAR_DUPLICATE,
  normalizeBody,
  normalizeDescription,
  normalizeName,
  normalizeType,
  overlap,
  relativeDates,
  type MemoryHint,
} from "./memory-checks.ts";
import { MEMORY_HELP } from "./memory-prompt.ts";
import {
  clip,
  dirOf,
  firstLine,
  formatMemoryFile,
  INDEX_DESCRIPTION_MAX,
  MEMORY_TYPE_SCOPES,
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
  /** The files a save or delete changed, with what they held before and after (null: no file), for undo. */
  changes?: MemoryFileChange[];
}

export interface MemoryFileChange {
  path: string;
  before: string | null;
  after: string | null;
}

/** A file's text, or null when there is none. */
export function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export interface MemoryCommandContext {
  scopes: MemoryScopes;
  /** Today, for messages that name dates. */
  now?: Date;
  /** Which hints to give (see memory-checks.ts); none when left out. */
  hints?: ReadonlySet<MemoryHint>;
  /** The session's folder: relative paths in memories resolve against the project, else this. */
  cwd?: string;
  /** This agent's memory use so far in the session (for the help-first hint). */
  session?: { helpSeen: boolean; saved: number };
}

/** Where a path a memory names is, or null when it can't be told (relative, with no folder). */
function resolveMentioned(path: string, ctx: MemoryCommandContext): string | null {
  if (/^~[\\/]/.test(path)) return join(homedir(), path.slice(2));
  if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) return path;
  const base = ctx.scopes.project?.root ?? ctx.cwd;
  return base ? resolve(base, path) : null;
}

/** The paths `text` names that don't exist (any more). */
export function missingPaths(text: string, ctx: MemoryCommandContext): string[] {
  return mentionedPaths(text).filter((p) => {
    const abs = resolveMentioned(p, ctx);
    return abs !== null && !existsSync(abs);
  });
}

const where = (ctx: MemoryCommandContext) => ctx.scopes.project?.label ?? "this folder";

const USAGE = "Usage: tc memory <save|list|show|search|delete> ... (`tc memory --help` for the format)";

const SAVE_USAGE =
  `Usage: tc memory save <short-name> -t <${MEMORY_TYPES.join("|")}> -d "<the fact in one line>" ["<body>"] [--project|--global]\n` +
  'e.g. tc memory save tabs-not-spaces -t feedback -d "Indent with tabs, never spaces" "Why: their screen reader reads every space."';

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
    if (ctx.session) ctx.session.helpSeen = true;
    // Today's date with it: memories need absolute dates, and not every agent is told the date.
    const output = `${MEMORY_HELP}\n\nToday is ${isoToday(ctx.now ?? new Date())}.`;
    return { output, isError: false, title: "memory --help", action: "help" };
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
      case "--title":
      case "--key":
        out.name = value();
        break;
      case "-b":
      case "--body":
      case "-m":
      case "--text":
      case "--content":
      case "--note":
      case "--message":
      case "--value":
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
        // `save global <name> ...`: a scope where the name goes.
        if (out.name === undefined && out.scope === undefined && /^(global|project)$/i.test(a) && i < args.length - 1) {
          out.scope = a.toLowerCase() as MemoryScope;
        } else if (out.name === undefined) out.name = a;
        else out.body.push(a);
    }
  }
  return out;
}

/** Where a type is kept unless --project/--global says otherwise. */
function defaultScope(type: MemoryType): MemoryScope {
  return MEMORY_TYPE_SCOPES[type];
}

/** A short name from a sentence: its first few words that say something. */
function shortName(text: string): string {
  return normalizeName(firstLine(text))
    .split("-")
    .filter((w) => !NAME_FILLER.has(w))
    .slice(0, 5)
    .join("-");
}

const NAME_FILLER = new Set(["a", "an", "the", "to", "of", "is", "are", "be", "s", "user", "users", "i", "my", "that", "should"]);

/** How many words a name can have before it is taken for the memory's text. */
const SENTENCE_WORDS = 7;

function save(args: string[], stdin: string | null, ctx: MemoryCommandContext): MemoryCommandResult {
  const parsed = parseSaveArgs(args);
  if (typeof parsed === "string") return err("save", `${parsed}\n${SAVE_USAGE}`);

  // The body: positional text, else stdin. A whole memory file (frontmatter) fills in what the flags left out.
  let bodyText = parsed.body.join(" ").trim();
  if (!bodyText && stdin) bodyText = stdin;
  const fixes: string[] = [];

  // A sentence where the name goes is the memory's text, given without a name.
  let rawName = parsed.name ?? "";
  if (rawName.trim().split(/\s+/).length >= SENTENCE_WORDS && !bodyText.trim()) {
    bodyText = rawName.trim();
    rawName = shortName(parsed.description || bodyText);
    fixes.push(`the text in the name's place became the body, named ${rawName}`);
  }
  const file = parseMemoryFile(bodyText);
  if (!rawName) rawName = file.name ?? "";

  const name = normalizeName(rawName);
  if (!name) return err("save", `Missing <name>.\n${SAVE_USAGE}`);
  if (name !== rawName.trim()) fixes.push(`name "${rawName.trim()}" -> ${name}`);

  const all = readAll(ctx.scopes);
  const existing = all.find((r) => r.name === name);

  const rawType = parsed.type ?? file.type;
  let type = normalizeType(rawType);
  if (!type && rawType === undefined && existing) type = existing.type;
  if (!type) {
    const scopeWord = /^(global|project|local)$/i.test(rawType?.trim() ?? "");
    return err(
      "save",
      rawType === undefined
        ? `Missing -t <type>: one of ${MEMORY_TYPES.join(", ")} (\`tc memory --help\` says which is which).\n${SAVE_USAGE}`
        : scopeWord
          ? `"${rawType}" is where it is kept, not a type: use --${rawType!.trim().toLowerCase() === "global" ? "global" : "project"}, and -t one of ${MEMORY_TYPES.join(", ")}.\n${SAVE_USAGE}`
          : `Unknown type "${rawType}": use one of ${MEMORY_TYPES.join(", ")}.\n${SAVE_USAGE}`,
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
    if (!description) return err("save", `Missing -d "<description>": the fact or rule in one line.\n${SAVE_USAGE}`, `memory save ${name}`);
    if (!existing || body) fixes.push("description taken from the body's first line");
  }
  // A memory outlives the day it was written: "next Monday" gets its date.
  const now = ctx.now ?? new Date();
  const datedDesc = dateRelatives(description, now);
  const datedBody = dateRelatives(body, now);
  description = datedDesc.text;
  const dateFixes = [...new Set([...datedDesc.fixes, ...datedBody.fixes])];
  if (dateFixes.length) fixes.push(`dated: ${dateFixes.join(", ")}`);
  // An update without a body keeps the old one (e.g. only a better description).
  const finalBody = datedBody.text || (existing && !bodyText.trim() ? existing.body : "");

  let scope: MemoryScope = parsed.scope ?? existing?.scope ?? defaultScope(type);
  let scopeNote = "";
  if (scope === "project" && !ctx.scopes.project) {
    scope = "global";
    scopeNote = " (no project folder: kept globally)";
  }
  const dir = dirOf(ctx.scopes, scope)!;
  const path = join(dir, `${name}.md`);
  const text = formatMemoryFile({ name, description, type, body: finalBody });
  const changes: MemoryFileChange[] = [{ path, before: readOrNull(path), after: text }];
  writeAtomicSync(path, text);
  let moved = "";
  if (existing && existing.scope !== scope) {
    changes.push({ path: existing.file, before: readOrNull(existing.file), after: null });
    rmSync(existing.file, { force: true });
    rebuildIndex(dirOf(ctx.scopes, existing.scope)!, existing.scope);
    moved = `, moved from ${existing.scope}`;
  }
  rebuildIndex(dir, scope);

  const verb = existing ? "updated" : "saved";
  const kept = scope === "project" ? `project ${ctx.scopes.project!.label}` : "global";
  const lines = [`${verb} ${name} [${type}, ${kept}${moved}]${scopeNote}`];
  if (fixes.length) lines.push(`fixed: ${fixes.join("; ")}`);
  lines.push(...saveHints({ name, description, body: finalBody, isNew: !existing, others: all.filter((r) => r.name !== name) }, ctx));
  // The row reads "memory · Saved no-coauthor-trailer".
  const title = `${verb === "saved" ? "Saved" : "Updated"} ${name}`;
  return { output: lines.join("\n"), isError: false, title, detail: verb, action: "save", changes };
}

/** The `hint:` lines for a save (only the hints switched on). */
function saveHints(
  m: { name: string; description: string; body: string; isNew: boolean; others: MemoryRecord[] },
  ctx: MemoryCommandContext,
): string[] {
  const on = ctx.hints ?? new Set<MemoryHint>();
  const out: string[] = [];
  const text = `${m.description}\n${m.body}`;
  if (on.has("near-duplicate") && m.isNew) {
    const best = m.others
      .map((r) => ({ r, o: overlap(`${m.name} ${m.description}`, `${r.name} ${r.description}`) }))
      .filter((x) => x.o >= NEAR_DUPLICATE)
      .sort((a, b) => b.o - a.o)[0];
    if (best) {
      out.push(
        `hint: this may repeat ${best.r.name} ("${clip(best.r.description, 80)}"). If it is the same fact, keep one: save under ${best.r.name} and \`tc memory delete ${m.name}\`.`,
      );
    }
  }
  if (on.has("missing-path")) {
    for (const p of missingPaths(text, ctx)) out.push(`hint: ${p} doesn't exist in ${where(ctx)}: check the path.`);
  }
  if (on.has("help-first") && ctx.session && !ctx.session.helpSeen && ctx.session.saved === 0) {
    out.push("hint: `tc memory --help` has the format, the types and what not to save.");
  }
  if (ctx.session) ctx.session.saved++;
  return out;
}

function isoToday(now: Date): string {
  return relativeDates("today", now)[0]!.date!;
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
    let text = `## ${r.name} [${r.type}, ${scopeHeading(ctx, r.scope)}]\n${r.description}${r.body ? `\n\n${r.body}` : ""}`;
    if (ctx.hints?.has("stale-path")) {
      for (const p of missingPaths(`${r.description}\n${r.body}`, ctx)) {
        text += `\ncheck: ${p} no longer exists in ${where(ctx)}. Find where it went before relying on this, then update or delete this memory.`;
      }
    }
    parts.push(text);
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
  const changes: MemoryFileChange[] = [];
  const gone: string[] = [];
  for (const name of wanted) {
    const r = all.find((x) => x.name === name);
    if (!r || !existsSync(r.file)) {
      lines.push(notFound(all, name));
      continue;
    }
    changes.push({ path: r.file, before: readOrNull(r.file), after: null });
    rmSync(r.file, { force: true });
    touched.add(r.scope);
    gone.push(name);
    lines.push(`deleted ${name}`);
  }
  for (const scope of touched) rebuildIndex(dirOf(ctx.scopes, scope)!, scope);
  return {
    output: lines.join("\n"),
    isError: gone.length === 0,
    title: gone.length ? `Deleted ${gone.join(", ")}` : `memory delete ${wanted.join(" ")}`,
    detail: gone.length ? "deleted" : undefined,
    action: "delete",
    ...(changes.length ? { changes } : {}),
  };
}
