/**
 * The `bash` tool every agent gets: the built-in loop's only tool and the MCP
 * bash server's. One static definition for both, so prompt caches stay warm and
 * vendor agents see the same semantics (see ShellManager.runShell).
 * Dependency-free: the MCP bash server imports it and must start fast.
 */
export const BASH_TOOL_DESCRIPTION =
  "Run a bash command (or chained commands). The `teacode` (alias `tc`) CLI is on PATH; run `tc --help` for file/session tools.";

export const BASH_TOOL_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "The bash command (or chained commands) to run.",
    },
    yield: {
      type: "number",
      description:
        "Optional. Seconds you're willing to wait for it before it moves to the background (you're then notified when it ends). Short values are raised to a sensible minimum, so leave it out unless you need longer; 0 waits however long it takes.",
    },
    background: {
      type: "boolean",
      description:
        "true for servers, watchers and other commands that keep running: starts it in the background at once; you're notified when it ends.",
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
