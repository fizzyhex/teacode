/**
 * The `bash` tool every agent gets: the built-in loop's only tool and the MCP
 * bash server's. One static definition for both, so prompt caches stay warm and
 * vendor agents see the same semantics (see ShellManager.runShell). Anything
 * that changes during a session (the shells running) goes in tool results and
 * notes, never here.
 * Dependency-free: the MCP bash server imports it and must start fast.
 */

/** The least a yield is raised to (s): shorter waits make models abandon a command and start it again. */
export const DEFAULT_YIELD_FLOOR_SECONDS = 30;
/** The wait when no yield is given (s): Claude Code's and OpenCode's. */
export const DEFAULT_YIELD_SECONDS = 120;
/** The most any wait lasts (s); `yield: 0` means this. */
export const DEFAULT_YIELD_MAX_SECONDS = 1800;
/**
 * Background shells per session at which commands stop moving to the
 * background on their own. A dev server, a watcher, a database and a build
 * or two is the most real work needs at once; 8 leaves room for that and
 * stops a pile of re-runs early (Codex likewise protects its 8 newest sessions).
 */
export const DEFAULT_BACKGROUND_SOFT_CAP = 8;

export const BASH_TOOL_DESCRIPTION =
  "Run a bash command (or chained commands). The `teacode` (alias `tc`) CLI is on PATH; run `tc --help` for file/session tools. " +
  `Waits up to ${DEFAULT_YIELD_SECONDS}s by default, then the command moves to the background and you're notified when it ends; ` +
  "`tc ps` lists your running shells. stdin is empty, so use non-interactive flags (`-y`, `--no-pager`, `CI=1`, `GIT_EDITOR=true`).";

/** Honest tool description for whatever shell is actually resolved (never call cmd.exe "bash"). */
export function shellToolDescription(kind: "bash" | "wsl" | "cmd" | "powershell" = "bash"): string {
  if (kind === "cmd") {
    return (
      "Run a Windows cmd.exe command (Git Bash / bash is not installed on this machine, so POSIX bash syntax is unavailable). " +
      "The `teacode` (alias `tc`) CLI is on PATH; run `tc --help` for file/session tools. " +
      `Waits up to ${DEFAULT_YIELD_SECONDS}s by default, then the command moves to the background and you're notified when it ends; ` +
      "`tc ps` lists your running shells. stdin is empty, so use non-interactive flags."
    );
  }
  return BASH_TOOL_DESCRIPTION;
}

export function shellToolInputSchema(kind: "bash" | "wsl" | "cmd" | "powershell" = "bash"): Record<string, unknown> {
  if (kind !== "cmd") return BASH_TOOL_INPUT_SCHEMA;
  return {
    ...BASH_TOOL_INPUT_SCHEMA,
    properties: {
      ...(BASH_TOOL_INPUT_SCHEMA.properties as Record<string, unknown>),
      command: {
        type: "string",
        description: "The Windows cmd.exe command to run.",
      },
    },
  };
}

export const BASH_TOOL_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "The bash command (or chained commands) to run.",
    },
    yield: {
      type: "number",
      description: `Optional. Seconds to wait for it before it moves to the background (you're then notified when it ends). Default ${DEFAULT_YIELD_SECONDS}, at least ${DEFAULT_YIELD_FLOOR_SECONDS}, at most ${DEFAULT_YIELD_MAX_SECONDS} (0 also means ${DEFAULT_YIELD_MAX_SECONDS}). A command that starts with \`sleep\` is stopped instead.`,
    },
    background: {
      type: "boolean",
      description:
        "true for servers, watchers and other commands that keep running: starts it in the background and returns its first few seconds of output; you're notified when it ends. Start servers this way, not with `&`.",
    },
    title: {
      type: "string",
      description: "Why? 2-12 words.",
    },
  },
  required: ["command", "title"],
};

/** The `yield` argument as runShell takes it: undefined when missing or not a number (it gets the default). */
export function parseYieldArg(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
