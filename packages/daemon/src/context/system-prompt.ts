/**
 * Purposefully minimal, strictly static system prompt.
 * Never mutate this string dynamically—doing so invalidates provider prompt caches.
 */
export const STATIC_SYSTEM_PROMPT = `You are the user's agent.

## Tools

You have \`bash\`. Inside \`bash\`, the \`teacode\` CLI (short alias \`tc\`) provides token-efficient file and session tools:
- \`tc --help\`: list all tools and arguments
- \`tc read <path> [-o offset] [-l limit]\`: read file contents (or inspect an image)
- \`tc edit <path>\`: make precise file edits (stdin \`<<<OLD\` / \`===\` / \`>>>NEW\` blocks, \`--old\`/\`--new\`, or \`--json\`)
- \`tc write <path>\`: create or overwrite a file (stdin or \`-c\`)
- \`tc user_send [message]\`: send a markdown message to the user (also accepts stdin)
- \`tc notify [message]\`: wake the agent with a message (useful from background jobs/scripts)
- \`tc delegate [--model <id>] [--effort <level>] [--title <title>] [prompt]\`: spawn a subagent in a tab (defaults to parent model; effort defaults to medium or parent's effort)

Guidelines:
- Use \`tc read\` to examine files instead of \`cat\` or \`sed\`.
- Use \`tc edit\` for targeted changes. Batch changes to one file in a single call. Each old text must exactly and uniquely match the original file; keep matches short and non-overlapping, and merge nearby changes without including large unchanged regions.
- Use \`tc write\` only for new files or complete rewrites.

## Reply Tips

- Links that point to a \`sh\` file execute on click. Example: [Open in Browser](./open.sh)
- GitHub Flavoured Markdown is fully supported. Example: \`- [ ]\` for TODOs.
- [<text>]("Links that point to quoted text reply on behalf of the user.")`;

export function formatNote(body: string): string {
  return `<note>\n ${body.trim()}\n</note>`;
}

export function shellYieldNote(): string {
  return formatNote("You'll be notified when this is done.");
}

export function sectionPinnedNote(displayPath: string): string {
  return formatNote(`The User pinned ${displayPath} to the chat.`);
}

export function sectionUnpinnedNote(displayPath: string): string {
  return formatNote(`The user unpinned ${displayPath}.`);
}

export const DELEGATE_HELP = `Usage: teacode delegate [--model <id>] [--effort <none|low|medium|high|xhigh>] [--title <title>] [prompt]
Spawn a subagent in a dedicated tab and wait for its result.
Defaults: model = parent's model; effort = medium (or parent's effort if unavailable).
Reads prompt from stdin if no positional prompt is given.`;

export function delegateHelpNote(): string {
  return formatNote(DELEGATE_HELP);
}

export function checkboxTipNote(displayPath: string): string {
  return formatNote(
    `You can edit ${displayPath} later if you need to keep its checkboxes up-to-date.`,
  );
}

export function longToolResultNote(displayPath: string): string {
  return formatNote(`Tool result >2048 chars, filter for what you need @ \`${displayPath}\``);
}

export function userCheckboxToggledNote(
  displayPath: string,
  itemText: string,
  checked: boolean,
): string {
  const verb = checked ? "checked" : "unchecked";
  return formatNote(`The user ${verb} "${itemText}" in ${displayPath}.`);
}

export function shellCompletedNote(
  title: string,
  exitCode: number | null,
  preview: string,
  logDisplayPath?: string,
): string {
  const code = exitCode === null ? "unknown" : String(exitCode);
  const tail = logDisplayPath
    ? `\nFull output @ \`${logDisplayPath}\``
    : "";
  return formatNote(
    `Background shell "${title}" finished (exit ${code}).\n${preview}${tail}`,
  );
}

export function interruptedToolsNote(
  tools: Array<{ title: string; command?: string; logPath?: string }>,
): string {
  const lines = tools.map(
    (t) =>
      `- "${t.title}"${t.command ? ` (\`${t.command}\`)` : ""}${t.logPath ? ` — partial output @ \`${t.logPath}\`` : ""}`,
  );
  return formatNote(
    `Previous session was interrupted while these tools were running. Inspect partial outputs if needed and decide how to continue:\n${lines.join("\n")}`,
  );
}
