import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { MacroInfo, SkillScope, SkillSource } from "@teacode/protocol";
import { formatNote } from "./system-prompt.ts";

export interface DiscoveredSkill {
  /** Macro ID & token name, e.g. "skill:do-anything" */
  id: string;
  /** Short slug without prefix, e.g. "do-anything" */
  slug: string;
  /** Display/frontmatter name */
  displayName: string;
  /** Concise single-line description */
  description: string;
  /** Where this skill was discovered */
  source: SkillSource;
  /** Global (~/) vs project (cwd / repo) */
  scope: SkillScope;
  /** Absolute path to SKILL.md */
  filePath: string;
  /** Absolute path to the skill directory */
  dirPath: string;
  /** Whether SKILL.md sets `disable-model-invocation: true` */
  disableModelInvocation: boolean;
  /** Resolved auto-discovery enabled state (global config + default rule) */
  enabled: boolean;
}

export interface SkillsConfigFile {
  version: 1;
  enabled: Record<string, boolean>;
}

export interface SkillRegistryOptions {
  chatRoot: string;
  homeDir?: string;
  codexHome?: string;
}

interface SkillRoot {
  dir: string;
  source: SkillSource;
  scope: SkillScope;
}

const MAX_INDEX_DESC_LEN = 160;
const SKILL_INDEX_MACRO_ID = "__skills_index__";

export { SKILL_INDEX_MACRO_ID };

function normalizePathKey(p: string): string {
  const norm = resolve(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

export function slugifySkillName(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "skill";
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).replace(/\\(["'\\])/g, "$1");
  }
  return trimmed;
}

export interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  disableModelInvocation?: boolean;
  body: string;
}

/**
 * Lightweight, zero-dependency YAML frontmatter parser for SKILL.md files.
 * Supports quoted scalars and `>` / `|` multiline block scalars.
 */
export function parseSkillMarkdown(raw: string): ParsedSkillFrontmatter {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { body: normalized };
  }
  // Ensure the closing `---` is on its own line
  const afterClose = normalized.slice(endIdx + 4);
  if (afterClose.length > 0 && !afterClose.startsWith("\n") && !afterClose.startsWith(" ") && !afterClose.startsWith("\t")) {
    return { body: normalized };
  }

  const fmText = normalized.slice(4, endIdx);
  const body = afterClose.replace(/^[ \t]*\n?/, "");
  const lines = fmText.split("\n");

  const fields = new Map<string, string>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      i++;
      continue;
    }
    const key = match[1]!.toLowerCase();
    const rest = match[2]!.trim();

    if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      i++;
      let baseIndent: number | null = null;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (nextLine.trim() === "") {
          blockLines.push("");
          i++;
          continue;
        }
        const indentMatch = /^( +)/.exec(nextLine);
        if (!indentMatch) break;
        const indent = indentMatch[1]!.length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i++;
      }
      const value = folded
        ? blockLines
            .map((l) => l.trim())
            .filter((l, idx, arr) => l.length > 0 || (idx > 0 && idx < arr.length - 1))
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
        : blockLines.join("\n").trim();
      fields.set(key, value);
    } else {
      fields.set(key, unquoteYamlScalar(rest));
      i++;
    }
  }

  const disableRaw = fields.get("disable-model-invocation")?.toLowerCase();
  const disableModelInvocation = disableRaw === "true" || disableRaw === "yes" || disableRaw === "1";

  return {
    name: fields.get("name") || undefined,
    description: fields.get("description") || undefined,
    disableModelInvocation: disableRaw !== undefined ? disableModelInvocation : undefined,
    body,
  };
}

function compactDescription(raw: string | undefined, body: string, fallbackName: string): string {
  let text = raw?.trim() ?? "";
  if (!text) {
    for (const line of body.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#") || t.startsWith("```") || t.startsWith("---")) continue;
      text = t.replace(/^[-*]\s+/, "");
      break;
    }
  }
  if (!text) {
    text = `Skill ${fallbackName}`;
  }
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_INDEX_DESC_LEN) {
    return singleLine;
  }
  return `${singleLine.slice(0, MAX_INDEX_DESC_LEN - 1).trimEnd()}…`;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Walks up from `cwd` to the enclosing git root (if any).
 * Returns directories from closest-to-`cwd` up to git root.
 * If `cwd` is not inside a git repo, returns `[cwd]`.
 * Excludes `homeDir` so global skills in `~/` are never misclassified as project skills.
 */
async function collectProjectDirs(cwd: string, homeDir: string): Promise<string[]> {
  const start = resolve(cwd);
  const homeKey = normalizePathKey(homeDir);
  if (normalizePathKey(start) === homeKey) {
    return [];
  }
  if (!(await isDirectory(start))) {
    return [];
  }

  const chain: string[] = [];
  let current = start;
  let foundGitRoot = false;

  for (let depth = 0; depth < 32; depth++) {
    if (normalizePathKey(current) !== homeKey) {
      chain.push(current);
    }
    if (await pathExists(join(current, ".git"))) {
      foundGitRoot = true;
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    // Don't walk past homeDir into filesystem root if not in a git repo
    if (normalizePathKey(current) === homeKey) break;
    current = parent;
  }

  return foundGitRoot ? chain : [start];
}

async function findSkillMarkdownFile(skillDir: string): Promise<string | null> {
  const primary = join(skillDir, "SKILL.md");
  try {
    const s = await stat(primary);
    if (s.isFile()) return primary;
  } catch {
    // try lowercase fallback
  }
  const lower = join(skillDir, "skill.md");
  try {
    const s = await stat(lower);
    if (s.isFile()) return lower;
  } catch {
    // ignore
  }
  return null;
}

export class SkillRegistry {
  private readonly configPath: string;
  private readonly homeDir: string;
  private readonly codexHome: string;

  constructor(opts: SkillRegistryOptions) {
    this.configPath = join(opts.chatRoot, "skills-config.json");
    this.homeDir = opts.homeDir ? resolve(opts.homeDir) : homedir();
    this.codexHome = opts.codexHome
      ? resolve(opts.codexHome)
      : process.env.CODEX_HOME
        ? resolve(process.env.CODEX_HOME)
        : join(this.homeDir, ".codex");
  }

  async loadConfig(): Promise<SkillsConfigFile> {
    try {
      const raw = await readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SkillsConfigFile>;
      const enabled: Record<string, boolean> = {};
      if (parsed && typeof parsed.enabled === "object" && parsed.enabled !== null) {
        for (const [k, v] of Object.entries(parsed.enabled)) {
          if (typeof v === "boolean") {
            enabled[k.toLowerCase()] = v;
          }
        }
      }
      return { version: 1, enabled };
    } catch {
      return { version: 1, enabled: {} };
    }
  }

  async saveConfig(config: SkillsConfigFile): Promise<void> {
    await mkdir(dirname(this.configPath), { recursive: true });
    await writeFile(this.configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  }

  async setEnabled(skillId: string, enabled: boolean): Promise<void> {
    const normalized = skillId.toLowerCase().startsWith("skill:")
      ? skillId.toLowerCase()
      : `skill:${slugifySkillName(skillId)}`;
    const config = await this.loadConfig();
    config.enabled[normalized] = enabled;
    await this.saveConfig(config);
  }

  private async buildRoots(cwd?: string | null): Promise<SkillRoot[]> {
    const roots: SkillRoot[] = [];

    if (cwd && cwd.trim().length > 0) {
      const projectDirs = await collectProjectDirs(cwd, this.homeDir);
      for (const dir of projectDirs) {
        roots.push(
          { dir: join(dir, ".claude", "skills"), source: "claude", scope: "project" },
          { dir: join(dir, ".codex", "skills"), source: "codex", scope: "project" },
          { dir: join(dir, ".agents", "skills"), source: "agents", scope: "project" },
        );
      }
    }

    roots.push(
      { dir: join(this.homeDir, ".claude", "skills"), source: "claude", scope: "global" },
      { dir: join(this.codexHome, "skills"), source: "codex", scope: "global" },
      { dir: join(this.homeDir, ".agents", "skills"), source: "agents", scope: "global" },
    );

    return roots;
  }

  async discover(cwd?: string | null): Promise<DiscoveredSkill[]> {
    const [roots, config] = await Promise.all([this.buildRoots(cwd), this.loadConfig()]);
    const seenRealPaths = new Set<string>();
    const seenSlugs = new Set<string>();
    const skills: DiscoveredSkill[] = [];

    for (const root of roots) {
      if (!(await isDirectory(root.dir))) continue;
      let entries;
      try {
        entries = await readdir(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const skillDir = join(root.dir, entry.name);
        if (!(await isDirectory(skillDir))) continue;

        const skillFile = await findSkillMarkdownFile(skillDir);
        if (!skillFile) continue;

        let canonicalFile: string;
        try {
          canonicalFile = normalizePathKey(await realpath(skillFile));
        } catch {
          canonicalFile = normalizePathKey(skillFile);
        }
        if (seenRealPaths.has(canonicalFile)) continue;

        let raw: string;
        try {
          raw = await readFile(skillFile, "utf8");
        } catch {
          continue;
        }

        const parsed = parseSkillMarkdown(raw);
        const displayName = parsed.name?.trim() || entry.name;
        const slug = slugifySkillName(displayName);
        if (seenSlugs.has(slug)) continue;

        seenRealPaths.add(canonicalFile);
        seenSlugs.add(slug);

        const id = `skill:${slug}`;
        const disableModelInvocation = parsed.disableModelInvocation === true;
        const explicitEnabled = config.enabled[id];
        const enabled =
          explicitEnabled !== undefined
            ? explicitEnabled
            : disableModelInvocation
              ? false
              : root.scope === "project";

        skills.push({
          id,
          slug,
          displayName,
          description: compactDescription(parsed.description, parsed.body, displayName),
          source: root.source,
          scope: root.scope,
          filePath: skillFile,
          dirPath: skillDir,
          disableModelInvocation,
          enabled,
        });
      }
    }

    // Sort: project skills first, then enabled, then alphabetical by slug
    skills.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === "project" ? -1 : 1;
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.slug.localeCompare(b.slug);
    });

    return skills;
  }

  async findSkill(nameOrId: string, cwd?: string | null): Promise<DiscoveredSkill | undefined> {
    const cleaned = nameOrId.trim().toLowerCase().replace(/^skill:/, "");
    const targetSlug = slugifySkillName(cleaned);
    const skills = await this.discover(cwd);
    return skills.find(
      (s) => s.slug === targetSlug || s.id === nameOrId.trim().toLowerCase() || s.displayName.toLowerCase() === cleaned,
    );
  }

  async listAsMacros(cwd?: string | null): Promise<MacroInfo[]> {
    const skills = await this.discover(cwd);
    return skills.map((s) => ({
      id: s.id,
      name: s.id,
      aliases: [],
      description: s.description,
      kind: "skill",
      enabled: s.enabled,
      source: s.source,
      scope: s.scope,
      skillName: s.slug,
    }));
  }

  async loadSkillContent(skill: DiscoveredSkill): Promise<string> {
    const raw = await readFile(skill.filePath, "utf8");
    const { body } = parseSkillMarkdown(raw);
    const trimmed = body.trim() || raw.trim();
    return trimmed.replace(/\$\{CLAUDE_SKILL_DIR\}/g, skill.dirPath);
  }

  async formatSkillNote(skill: DiscoveredSkill): Promise<string> {
    const content = await this.loadSkillContent(skill);
    return formatNote(`Skill \`${skill.slug}\` (directory: \`${skill.dirPath}\`):\n\n${content}`);
  }

  formatSkillIndexNote(skills: DiscoveredSkill[]): string | null {
    if (skills.length === 0) return null;
    const lines = skills.map((s) => `- ${s.slug}: ${s.description}`);
    return formatNote(
      `Available skills (run \`tc skill <name>\` to load full instructions when relevant):\n${lines.join("\n")}`,
    );
  }
}
