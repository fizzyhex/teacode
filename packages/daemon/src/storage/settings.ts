import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LicensingPreferenceSchema, type LicensingPreference } from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";

/** Daemon-wide settings kept in `<TEACODE_HOME>/settings.json`. */
export interface DaemonSettings {
  /** Vendor agents ask before running tools. Off unless the owner turns it on with /approvals. */
  approvals: boolean;
  /** Preferred model & reasoning level for the Licensing subagent (null = auto default). */
  licensing: LicensingPreference | null;
}

export function settingsPath(home: string): string {
  return join(home, "settings.json");
}

function readRaw(home: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath(home), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    // Missing or unreadable: defaults.
    return {};
  }
}

/** Reads the settings; a missing or corrupt file gives the defaults. */
export function readSettings(home: string): DaemonSettings {
  const raw = readRaw(home);
  const parsedLicensing = LicensingPreferenceSchema.safeParse(raw.licensing);
  return {
    approvals: raw.approvals === true,
    licensing: parsedLicensing.success ? parsedLicensing.data : null,
  };
}

/** Saves some settings (0600), keeping any other keys in the file. */
export function writeSettings(home: string, patch: Partial<DaemonSettings>): DaemonSettings {
  const next: Record<string, unknown> = { ...readRaw(home), ...patch };
  if (patch.licensing === null) {
    delete next.licensing;
  }
  writePrivateFileAtomic(settingsPath(home), `${JSON.stringify(next, null, 2)}\n`);
  return readSettings(home);
}
