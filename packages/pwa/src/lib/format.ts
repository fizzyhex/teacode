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
  return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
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

export function formatPairingCodeInput(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8);
  if (clean.length > 4) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}
