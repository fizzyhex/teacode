import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  PROTOCOL_VERSION,
  SAFE_ID_RE,
  type DaemonCapability,
  type DaemonIdentity,
  type HealthResponse,
} from "@teacode/protocol";
import pkg from "../../package.json";
import { newId, writePrivateFileAtomic } from "../auth/tokens.ts";

/**
 * Feature sets this daemon actually serves, advertised in `auth.hello` and
 * `/health`. Each teacode Mesh phase adds its capability here when its
 * methods stop being stubs: "mesh" (peers.*, peer.*, auth.peerLink,
 * federated sessions), "mcp" (mcp.*), "model-stream" (model.stream).
 */
export const DAEMON_CAPABILITIES: readonly DaemonCapability[] = ["mesh", "mcp", "model-stream"];

export const DAEMON_VERSION: string = pkg.version;

/** Set at `bun build --compile` time (`--define`) by scripts that stamp builds. */
declare const TEACODE_BUILD_COMMIT: string | undefined;

/**
 * The git commit this daemon was built from ("abc123def456", "-dirty" when the
 * tree had changes): compiled in by the build, else `TEACODE_BUILD_COMMIT` from
 * the environment, else unknown.
 */
export const BUILD_COMMIT: string | undefined =
  (typeof TEACODE_BUILD_COMMIT === "string" && TEACODE_BUILD_COMMIT) || process.env.TEACODE_BUILD_COMMIT?.trim() || undefined;

/** What `<TEACODE_HOME>/device.json` holds. */
export interface StoredDeviceIdentity {
  /** Stable across restarts and renames; SafeId characters only. */
  id: string;
  /** Display name; the host name when first created. */
  name: string;
  createdAt: string;
}

export function deviceIdentityPath(home: string): string {
  return join(home, "device.json");
}

function defaultDeviceName(): string {
  return (hostname() || "teacode").slice(0, 64);
}

/**
 * Whether `name` is still the default a device got when first created (its OS
 * host name): the mesh then replaces it with the device's tailnet name.
 */
export function isDefaultDeviceName(name: string): boolean {
  return name.trim().toLowerCase() === defaultDeviceName().toLowerCase();
}

/**
 * This daemon's device id and name, created on first use and kept in
 * `<TEACODE_HOME>/device.json`. A missing or corrupt file gets a fresh id.
 */
export function loadDeviceIdentity(home: string): StoredDeviceIdentity {
  try {
    const raw = JSON.parse(readFileSync(deviceIdentityPath(home), "utf8")) as Partial<StoredDeviceIdentity>;
    if (typeof raw.id === "string" && SAFE_ID_RE.test(raw.id)) {
      return {
        id: raw.id,
        name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 64) : defaultDeviceName(),
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
      };
    }
  } catch {
    // Missing or unreadable: create one.
  }
  const fresh: StoredDeviceIdentity = {
    id: newId("dev"),
    name: defaultDeviceName(),
    createdAt: new Date().toISOString(),
  };
  writePrivateFileAtomic(deviceIdentityPath(home), `${JSON.stringify(fresh, null, 2)}\n`);
  return fresh;
}

/** Rename this device (shown to linked peers). */
export function renameDeviceIdentity(home: string, name: string): StoredDeviceIdentity {
  const current = loadDeviceIdentity(home);
  const next = { ...current, name: name.trim().slice(0, 64) || current.name };
  writePrivateFileAtomic(deviceIdentityPath(home), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function daemonIdentity(device: StoredDeviceIdentity): DaemonIdentity {
  return {
    teacode: true,
    version: DAEMON_VERSION,
    protocol: PROTOCOL_VERSION,
    deviceId: device.id,
    deviceName: device.name,
    os: process.platform,
    arch: process.arch,
    capabilities: [...DAEMON_CAPABILITIES],
  };
}

/** `GET /health`: the original `{ ok, service }` plus who this daemon is. */
export function healthResponse(device: StoredDeviceIdentity): HealthResponse {
  return { ok: true, service: "teacode-daemon", ...daemonIdentity(device), ...(BUILD_COMMIT ? { commit: BUILD_COMMIT } : {}) };
}
