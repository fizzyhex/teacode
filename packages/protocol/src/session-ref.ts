/**
 * Session references across linked devices (teacode Mesh).
 *
 * A session that lives on this daemon is addressed by its plain id
 * (`SafeId`: letters, digits, `_`, `-`). A session that lives on a linked
 * peer is addressed as `@<deviceId>/<sessionId>`, where `deviceId` is the
 * peer daemon's stable device id (from its `/health` identity) and
 * `sessionId` is the id on that peer. Device ids follow the same SafeId
 * rules, so a namespaced id never contains anything but `@`, one `/`, and
 * SafeId characters.
 *
 * The daemon a client talks to proxies calls on a namespaced id to the peer
 * (stripping the prefix) and re-emits that peer's events with the prefix
 * added, so clients never connect to more than one daemon.
 */

const SAFE_ID_SOURCE = "[A-Za-z0-9_-]{1,64}";
export const SAFE_ID_RE = new RegExp(`^${SAFE_ID_SOURCE}$`);
export const PEER_SESSION_ID_RE = new RegExp(`^@(${SAFE_ID_SOURCE})/(${SAFE_ID_SOURCE})$`);

export interface ParsedSessionRef {
  /** The peer's device id; null for a session on the daemon being addressed. */
  deviceId: string | null;
  /** The id on the owning daemon (never namespaced). */
  sessionId: string;
}

/** Parses a plain or `@<deviceId>/<id>` session id. Null when it's neither. */
export function parseSessionRef(ref: string): ParsedSessionRef | null {
  if (SAFE_ID_RE.test(ref)) return { deviceId: null, sessionId: ref };
  const m = PEER_SESSION_ID_RE.exec(ref);
  if (!m) return null;
  return { deviceId: m[1]!, sessionId: m[2]! };
}

/** `@<deviceId>/<sessionId>`, or the plain id when `deviceId` is null/undefined. Throws on unsafe parts. */
export function formatSessionRef(deviceId: string | null | undefined, sessionId: string): string {
  if (!SAFE_ID_RE.test(sessionId)) throw new Error(`Invalid session id: ${sessionId}`);
  if (deviceId == null) return sessionId;
  if (!SAFE_ID_RE.test(deviceId)) throw new Error(`Invalid device id: ${deviceId}`);
  return `@${deviceId}/${sessionId}`;
}

/** Whether `ref` names a session on a linked peer (`@<deviceId>/<id>`). */
export function isPeerSessionRef(ref: string): boolean {
  return PEER_SESSION_ID_RE.test(ref);
}

/**
 * Normalises a reference as seen from the daemon whose device id is
 * `selfDeviceId`: a ref that points at itself (`@<self>/<id>`) becomes local.
 */
export function localizeSessionRef(ref: string, selfDeviceId: string): ParsedSessionRef | null {
  const parsed = parseSessionRef(ref);
  if (!parsed) return null;
  if (parsed.deviceId === selfDeviceId) return { deviceId: null, sessionId: parsed.sessionId };
  return parsed;
}
