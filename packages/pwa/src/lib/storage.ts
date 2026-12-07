import type { ClientKind } from "./protocol.ts";

export interface StoredAuth {
  token: string;
  name: string;
  kind: ClientKind;
  deviceId?: string;
  mode: "owner" | "guest";
}

const AUTH_STORAGE_KEY = "teacode.pwa.auth.v1";
const GUEST_NAME_KEY = "teacode.pwa.guestName.v1";

export function loadStoredAuth(): StoredAuth | null {
  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAuth>;
    if (
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.name === "string" &&
      parsed.name.length > 0 &&
      (parsed.mode === "owner" || parsed.mode === "guest") &&
      (parsed.kind === "phone" || parsed.kind === "browser" || parsed.kind === "desktop" || parsed.kind === "cli")
    ) {
      return {
        token: parsed.token,
        name: parsed.name,
        kind: parsed.kind,
        deviceId: typeof parsed.deviceId === "string" ? parsed.deviceId : undefined,
        mode: parsed.mode,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredAuth(auth: StoredAuth): void {
  try {
    window.localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(auth));
  } catch {
    // Ignore quota/private mode errors.
  }
}

export function clearStoredAuth(): void {
  try {
    window.localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function loadGuestName(): string {
  try {
    return window.localStorage.getItem(GUEST_NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveGuestName(name: string): void {
  try {
    window.localStorage.setItem(GUEST_NAME_KEY, name);
  } catch {
    // Ignore storage errors.
  }
}
