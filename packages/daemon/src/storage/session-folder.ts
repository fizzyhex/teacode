import { existsSync } from "node:fs";
import { mkdir, readdir, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { teacodeHome } from "../models/native/common.ts";
import { resolveCwd } from "./paths.ts";
import { readSettings } from "./settings.ts";

/**
 * A new session without a folder gets a lazy one: `<sessionsRoot>/<name>`.
 * It is only named at first (`<sessionsRoot>/<session id>`, shown as the
 * composer's pending folder), made on disk when the first message is sent, and
 * then becomes the session's cwd. See SessionMeta.cwdPending / autoCwd.
 */

/**
 * The sessions root: settings.json's `sessionsRoot` (`~` allowed), or the
 * TEACODE_SESSIONS_ROOT environment variable, which wins (test runs set it so
 * no suite makes folders in the real home).
 */
export function defaultSessionsRoot(): string {
  return process.env.TEACODE_SESSIONS_ROOT?.trim() || readSettings(teacodeHome()).sessionsRoot;
}

/** `root` as an absolute folder (`~` and `~/x` start at the home folder). */
export function absoluteSessionsRoot(root: string): string {
  const resolved = resolveCwd(root);
  return isAbsolute(resolved) ? resolve(resolved) : resolve(homedir(), resolved);
}

/** A path as clients show it: `~/x` under the home folder, otherwise absolute, forward slashes. */
export function displayFolder(abs: string): string {
  const home = resolve(homedir());
  const full = resolve(abs);
  const cmp = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  if (cmp(full) === cmp(home)) return "~";
  if (cmp(full).startsWith(cmp(home + sep))) return `~/${relative(home, full).split(sep).join("/")}`;
  return full.split(sep).join("/");
}

/** Words too empty to name a folder. */
const FILLER = new Set([
  "a", "an", "the", "and", "or", "to", "of", "for", "in", "on", "at", "with", "from", "by", "is", "are", "be",
  "it", "its", "this", "that", "these", "those", "i", "me", "my", "we", "our", "you", "your", "can", "could",
  "would", "should", "will", "please", "pls", "just", "so", "some", "any", "do", "does", "how", "what", "hey",
  "hi", "hello", "ok", "okay", "let", "lets", "want", "need", "like", "help", "make", "about",
]);

const SLUG_WORDS = 4;
const SLUG_MAX = 32;

/**
 * Up to four meaningful words of a first message as a folder-safe slug
 * ("Can you help me find a tennis ball?" → "find-tennis-ball"); "" for a
 * message with none (only mentions, symbols, another script...).
 */
export function lazyFolderSlug(text: string): string {
  const cleaned = text
    // `@Agent`, `@file` and `/macro` handles, URLs, and code spans are not the subject.
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/(^|\s)[@/][^\s]*/g, " ")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
  const words = (cleaned.match(/[a-z0-9]+/g) ?? []).filter((w) => !FILLER.has(w));
  let slug = "";
  for (const word of words.slice(0, SLUG_WORDS)) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > SLUG_MAX) break;
    slug = next;
  }
  if (!slug && words[0]) slug = words[0].slice(0, SLUG_MAX);
  return slug;
}

function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** `2026-12-08-tennis-ball-<id>`; just `<id>` when the message gives no words. */
export function lazyFolderName(sessionId: string, firstMessage: string, now: Date): string {
  const slug = lazyFolderSlug(firstMessage);
  return slug ? `${localDate(now)}-${slug}-${sessionId}` : sessionId;
}

/** The folder a new session would get, not made: `<root>/<session id>`. */
export function pendingFolderPath(root: string, sessionId: string): string {
  return join(absoluteSessionsRoot(root), sessionId);
}

/**
 * Makes the session's folder from its first message. `created` is false when
 * the folder was already there (then it isn't ours to remove later).
 */
export async function createLazyFolder(
  root: string,
  sessionId: string,
  firstMessage: string,
  now = new Date(),
): Promise<{ path: string; created: boolean }> {
  const path = join(absoluteSessionsRoot(root), lazyFolderName(sessionId, firstMessage, now));
  const existed = existsSync(path);
  await mkdir(path, { recursive: true });
  return { path, created: !existed };
}

/** Removes `path` only if it is an empty folder; anything else (or any error) leaves it alone. */
export async function removeEmptyFolder(path: string): Promise<boolean> {
  try {
    if ((await readdir(path)).length > 0) return false;
    await rmdir(path);
    return true;
  } catch {
    return false;
  }
}
