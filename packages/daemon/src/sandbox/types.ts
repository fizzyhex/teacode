// The contract between the sandbox core (packages/daemon/src/sandbox/) and
// its users (the Discord adapter, the engine, the agent API). Sessions that
// run sandboxed do every shell command inside Anthropic's sandbox-runtime as
// the `srt-sandbox` user, with writes only in their folders and network only
// to granted domains (see the plan's "Sandbox + owner/friend/none").

/** A session's sandbox, kept in its meta. Absent: unsandboxed. */
export interface SessionSandbox {
  enabled: true;
  /** Extra writable folders beside the session's cwd (absolute). */
  writeRoots?: string[];
}

/** Whether sandboxed sessions can run on this device right now. */
export type SandboxAvailability =
  | {
      ok: true;
      /**
       * Windows: whether srt's profile read grant is recorded ("granted": any
       * grant, current or not, or a state that couldn't be read). With one,
       * sandboxed commands can read parts of the user's profile, so teacode's
       * own folders there get explicit read denies. Absent elsewhere.
       */
      profileGrant?: "none" | "granted";
    }
  | {
      ok: false;
      /** Short, user-facing: why not, and what to do (e.g. the install command). */
      reason: string;
      code: "not-installed" | "outdated" | "no-desktop-session" | "unsupported-os" | "error";
    };

/** A network destination a sandboxed command asked for that no rule decided. */
export interface NetworkAsk {
  sessionId: string;
  /** The session's cwd when asked: grants are keyed on it. */
  cwd: string;
  host: string;
  port: number;
}

/** How a network ask was answered. `folder`: remembered for (cwd, host) until 7 days without use. */
export type NetworkAnswer = "folder" | "turn" | "deny";

/**
 * An answer and who gave it: a Discord user's display name, or OWNER_APPROVER
 * when the owner answered from a teacode client. Kept with the folder or turn
 * grant, and shown on the site's chip ("approved by fizzy").
 */
export interface NetworkDecision {
  answer: NetworkAnswer;
  by?: string;
}

/** Who approved, when the teacode owner answered from one of their own clients. */
export const OWNER_APPROVER = "the owner";

/** A decision from an asker that may or may not say who answered. */
export function networkDecision(got: NetworkAnswer | NetworkDecision): NetworkDecision {
  if (typeof got === "string") return { answer: got };
  const by = got.by?.replace(/\s+/g, " ").trim().slice(0, 64);
  return by ? { answer: got.answer, by } : { answer: got.answer };
}

/** Who answers network asks for a session (the Discord adapter posts a card); null: deny. */
export type NetworkAsker = (ask: NetworkAsk) => Promise<NetworkAnswer | NetworkDecision>;

/**
 * What the sandbox core offers the rest of the daemon. The engine implements
 * the session parts; the Discord adapter only uses this interface.
 */
export interface SandboxControl {
  availability(): Promise<SandboxAvailability>;
  /** Whether the session runs sandboxed. */
  isSandboxed(sessionId: string): Promise<boolean>;
  /** Turn a session's sandbox on or off (off: owner only, enforced by the caller). */
  setSandboxed(sessionId: string, on: boolean): Promise<void>;
  /** Fork a session into a sandboxed copy (the friend redirect). Returns the new session id. */
  forkSandboxed(sessionId: string, opts?: { title?: string }): Promise<string>;
  /**
   * Whether any turn of the session (main agent or subagent) is running: what network asks and
   * "just this turn" grants live for. Not a steer check: a friend may steer only the main agent's
   * turn, which the engine checks itself (submitChat steerOnly, isMainTurnRunning).
   */
  isTurnRunning(sessionId: string): boolean;
  /** Register who answers a session's network asks (the Discord adapter). Returns an unregister function. */
  setNetworkAsker(asker: NetworkAsker | null): void;
  /** The live folder network grants (the owner's list in /discord). */
  listGrants?(): NetworkGrantInfo[];
  /** Revoke one folder grant; whether there was one. */
  revokeGrant?(cwd: string, host: string, port: number | null): boolean;
}

/** A remembered "allow for this folder". */
export interface NetworkGrantInfo {
  cwd: string;
  host: string;
  /** null: any port. */
  port: number | null;
  createdAt: number;
  lastUsedAt: number;
}
