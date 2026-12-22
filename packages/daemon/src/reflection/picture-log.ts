import type { ReflectionPicture } from "@teacode/protocol";

/** A picture as a log names it: whether it is there, and what it is, is only looked at when it's shown (pictures.ts). */
export interface LoggedPicture {
  /** As logged: absolute, or relative to the session's folder (a reply's link). */
  path: string;
  at: string;
  source: ReflectionPicture["source"];
  /** Which turn it came in. */
  turn: number;
  /** The user message it was attached to. */
  message?: string;
  /** Stands for a whole batch (see BATCH). */
  batch?: true;
}

/**
 * More than this many pictures out of one folder in one turn is an agent
 * checking its work frame by frame (test captures, contact sheets): the last
 * one stands for them.
 */
export const BATCH = 6;
/** Pictures kept per log, the newest. */
const KEPT = 60;

const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, "").toLowerCase();
const nameKey = (path: string) => {
  const p = path.replaceAll("\\", "/");
  return process.platform === "win32" ? p.toLowerCase() : p;
};

export function addPicture(list: LoggedPicture[], pic: LoggedPicture): void {
  const same = list.findIndex((p) => nameKey(p.path) === nameKey(pic.path));
  if (same >= 0) {
    // Looking again at a picture that was posted or made doesn't make it one that was read.
    if (pic.source === "read" && list[same]!.source !== "read") return;
    list.splice(same, 1);
  }
  if (pic.source !== "posted") {
    const peers = list.filter((p) => p.source !== "posted" && p.turn === pic.turn && folderOf(p.path) === folderOf(pic.path));
    if (peers.length >= BATCH || peers.some((p) => p.batch)) {
      for (const p of peers) list.splice(list.indexOf(p), 1);
      pic = { ...pic, batch: true };
    }
  }
  list.push(pic);
  if (list.length > KEPT) list.splice(0, list.length - KEPT);
}
