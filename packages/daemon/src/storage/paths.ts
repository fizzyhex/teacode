import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface StoragePaths {
  chatRoot: string;
  tmpRoot: string;
}

const RESPONSE_FILE_RE = /^response-\d+\.md$/i;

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

export function getSessionChatDir(paths: StoragePaths, sessionId: string, subagentId?: string): string {
  const base = join(paths.chatRoot, sessionId);
  return subagentId ? join(base, `sub-${subagentId}`) : base;
}

export function getSessionTmpDir(paths: StoragePaths, sessionId: string, subagentId?: string): string {
  const base = join(paths.tmpRoot, sessionId);
  return subagentId ? join(base, `sub-${subagentId}`) : base;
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
