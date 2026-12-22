import type { ClientKind, ScheduleTrigger } from "./protocol.ts";

export function detectClientKind(): ClientKind {
  if (typeof navigator === "undefined") return "browser";
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) {
    return "phone";
  }
  return "browser";
}

export function defaultDeviceName(): string {
  if (typeof navigator === "undefined") return "Phone";
  const ua = navigator.userAgent || "";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android phone";
  if (/Mac/i.test(ua)) return "Mac browser";
  if (/Windows/i.test(ua)) return "Windows browser";
  if (/Linux/i.test(ua)) return "Linux browser";
  return "Browser";
}

export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const mediaStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches ?? false;
  const navStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return mediaStandalone || navStandalone;
}

export function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Made once: `toLocaleDateString` builds a formatter on every call, which a list of hundreds of sessions feels. */
let dayFormat: Intl.DateTimeFormat | null = null;
function dayOf(ts: number): string {
  dayFormat ??= new Intl.DateTimeFormat([], { month: "short", day: "numeric" });
  return dayFormat.format(ts);
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.round((nowMs - ts) / 1000);
  if (diffSec < 45) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return dayOf(ts);
}

export function formatScheduleTrigger(
  trigger: ScheduleTrigger,
  fireAt?: string,
  nowMs = Date.now(),
): string {
  switch (trigger.kind) {
    case "turnEnd":
      return "After this turn";
    case "delay": {
      if (fireAt) {
        const diffMin = Math.max(0, Math.round((new Date(fireAt).getTime() - nowMs) / 60_000));
        if (diffMin === 0) return "Soon";
        if (diffMin < 60) return `In ${diffMin} min`;
        const hrs = Math.floor(diffMin / 60);
        const rem = diffMin % 60;
        return rem > 0 ? `In ${hrs}h ${rem}m` : `In ${hrs}h`;
      }
      if (trigger.minutes < 60) return `In ${trigger.minutes} min`;
      const hrs = Math.floor(trigger.minutes / 60);
      const rem = trigger.minutes % 60;
      return rem > 0 ? `In ${hrs}h ${rem}m` : `In ${hrs}h`;
    }
    case "at": {
      const target = new Date(fireAt ?? trigger.at);
      if (Number.isNaN(target.getTime())) return "Scheduled";
      const now = new Date(nowMs);
      const sameDay =
        target.getFullYear() === now.getFullYear() &&
        target.getMonth() === now.getMonth() &&
        target.getDate() === now.getDate();
      const time = target.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      if (sameDay) return `Today ${time}`;
      const day = target.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
      return `${day} ${time}`;
    }
    case "usageReset": {
      if (fireAt) {
        const time = formatClockTime(fireAt);
        return trigger.agent ? `${trigger.agent} reset (${time})` : `Usage reset (${time})`;
      }
      return trigger.agent ? `When ${trigger.agent} resets` : "When usage resets";
    }
  }
}

export function shortenCwd(cwd?: string): string {
  if (!cwd) return "";
  const normalized = cwd.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join("/")}`;
}

/** The folder a session's `cwd` names: a path, or undefined for none and for `~` (home, as the user chose). */
export function sessionFolder(cwd?: string | null): string | undefined {
  const trimmed = cwd?.trim();
  return trimmed && trimmed !== "~" ? trimmed : undefined;
}

/** A pending default folder's label: its last two segments (`~/teacode/ab12cd34` -> `teacode/ab12cd34`). */
export function pendingFolderLabel(path: string): string {
  const parts = path
    .replaceAll("\\", "/")
    .split("/")
    .filter((p) => p && p !== "~");
  return parts.length === 0 ? "~" : parts.slice(-2).join("/");
}

/** A path's last segment (`C:\a\proj\` -> `proj`, `~/teacode/ab12` -> `ab12`). */
function lastSegment(path: string): string {
  const parts = path
    .replaceAll("\\", "/")
    .split("/")
    .filter((p) => p && p !== "~");
  return parts.pop() ?? path;
}

export interface FolderChip {
  /** What the chip says. */
  label: string;
  /** Its tooltip: the full path, or what a pending folder is waiting for. */
  title: string;
  /** `pending`: the default folder, made at the first message. `set`: a folder. `home`: `~`. */
  kind: "pending" | "set" | "home";
  /** Offers the X that unsets it to `~`. */
  clearable: boolean;
}

/**
 * The composer's folder chip for a session. A new session shows its default folder
 * as pending; a chosen folder shows normally; `~` (or an older session with no folder) reads `~`.
 */
export function folderChip(session: { cwd?: string; pendingCwd?: string }): FolderChip {
  const folder = sessionFolder(session.cwd);
  if (folder) {
    return { label: lastSegment(folder), title: folder, kind: "set", clearable: true };
  }
  if (session.pendingCwd && session.cwd?.trim() !== "~") {
    return {
      // Its own name ("ab12cd34"), as a made folder reads; the tooltip and the sheet give the path.
      label: lastSegment(session.pendingCwd),
      title: `Created when you send your first message (${session.pendingCwd})`,
      kind: "pending",
      clearable: true,
    };
  }
  return { label: "~", title: "Working folder: home", kind: "home", clearable: false };
}

/** A session row's folder text: the folder, its pending default, or `~`; empty for an older session with none. */
export function sessionRowFolder(s: { cwd?: string; pendingCwd?: string }): string {
  if (sessionFolder(s.cwd)) return shortenCwd(s.cwd);
  if (s.cwd?.trim() === "~") return "~";
  return s.pendingCwd ? pendingFolderLabel(s.pendingCwd) : "";
}

export function formatPairingCodeInput(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8);
  if (clean.length > 4) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}
