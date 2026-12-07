import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface StoragePaths {
  chatRoot: string;
  tmpRoot: string;
}

const RESPONSE_FILE_RE = /^response-\d+\.md$/i;

/** An agent's question file (`ask-<id>.md`, see engine/asks.ts): kept beside the responses but not one. */
export function isAskFileName(name: string): boolean {
  return /^ask-[a-z0-9]+\.md$/.test(name);
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const normChild = resolve(childPath);
  const normParent = resolve(parentPath);
  const cmpChild = process.platform === "win32" ? normChild.toLowerCase() : normChild;
  const cmpParent = process.platform === "win32" ? normParent.toLowerCase() : normParent;
  return cmpChild === cmpParent || cmpChild.startsWith(cmpParent + sep);
}

export function isSessionResponseFile(
  paths: StoragePaths,
  sessionId: string,
  filePath: string,
): boolean {
  const normFile = resolve(filePath);
  const sessionDir = resolve(getSessionChatDir(paths, sessionId));
  if (!isPathInside(normFile, sessionDir)) {
    return false;
  }
  const rel = relative(sessionDir, normFile);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return false;
  }
  return RESPONSE_FILE_RE.test(basename(normFile));
}

export function getDefaultStoragePaths(): StoragePaths {
  const home = homedir();
  return {
    chatRoot: process.env.TEACODE_CHAT_DIR
      ? resolve(process.env.TEACODE_CHAT_DIR)
      : join(home, ".chat"),
    tmpRoot: process.env.TEACODE_TMP_DIR
      ? resolve(process.env.TEACODE_TMP_DIR)
      : join(home, ".tmp"),
  };
}

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isSafeId(id: string): boolean {
  return SAFE_ID_RE.test(id);
}

/**
 * `<root>/<sessionId>[/sub-<subagentId>]`, refusing ids that aren't plain
 * names and any result that would land outside `root`.
 */
function sessionDirUnder(root: string, sessionId: string, subagentIdIn?: string): string {
  // An empty subagent id has always meant "the session itself".
  const subagentId = subagentIdIn || undefined;
  if (!isSafeId(sessionId) || (subagentId !== undefined && !isSafeId(subagentId))) {
    throw new Error("Invalid session or subagent id.");
  }
  const base = join(root, sessionId);
  const dir = subagentId ? join(base, `sub-${subagentId}`) : base;
  if (!isPathInside(dir, root) || resolve(dir) === resolve(root)) {
    throw new Error("Invalid session or subagent id.");
  }
  return dir;
}

export function getSessionChatDir(paths: StoragePaths, sessionId: string, subagentId?: string): string {
  return sessionDirUnder(paths.chatRoot, sessionId, subagentId);
}

export function getSessionTmpDir(paths: StoragePaths, sessionId: string, subagentId?: string): string {
  return sessionDirUnder(paths.tmpRoot, sessionId, subagentId);
}

export function resolveCwd(cwd?: string | null): string {
  const trimmed = cwd?.trim();
  if (!trimmed || trimmed === "~") {
    return homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function toDisplayPath(paths: StoragePaths, absolutePath: string): string {
  const normalizedInput = absolutePath.replace(/\\/g, "/");
  if (normalizedInput.startsWith("~/.chat/") || normalizedInput.startsWith("~/.tmp/")) {
    return normalizedInput;
  }
  const normAbs = resolve(absolutePath);
  const normChat = resolve(paths.chatRoot);
  const normTmp = resolve(paths.tmpRoot);

  if (isPathInside(normAbs, normChat)) {
    const rel = relative(normChat, normAbs).split(sep).join("/");
    return `~/.chat/${rel}`;
  }
  if (isPathInside(normAbs, normTmp)) {
    const rel = relative(normTmp, normAbs).split(sep).join("/");
    return `~/.tmp/${rel}`;
  }
  return normAbs.split(sep).join("/");
}

/**
 * Resolve a section path the UI sent (absolute, or `~/.chat/...` display form)
 * to a markdown file of this session: `<session>/<name>.md` or
 * `<session>/sub-<id>/<name>.md`. Anything else (other sessions, other files,
 * traversal) gives null.
 */
export function resolveSessionSectionFile(
  paths: StoragePaths,
  sessionId: string,
  sectionPath: string,
): string | null {
  let sessionDir: string;
  try {
    sessionDir = getSessionChatDir(paths, sessionId);
  } catch {
    return null;
  }
  const normalized = sectionPath.replace(/\\/g, "/");
  const absolute = normalized.startsWith("~/.chat/")
    ? join(paths.chatRoot, normalized.slice("~/.chat/".length))
    : isAbsolute(sectionPath)
      ? sectionPath
      : null;
  if (!absolute) return null;
  const full = resolve(absolute);
  if (!isPathInside(full, sessionDir)) return null;
  const parts = relative(resolve(sessionDir), full).split(sep);
  const name = parts[parts.length - 1]!;
  if (!name.toLowerCase().endsWith(".md") || isAskFileName(name)) return null;
  if (parts.length === 1) return full;
  if (parts.length === 2 && parts[0]!.startsWith("sub-") && isSafeId(parts[0]!.slice(4))) return full;
  return null;
}
