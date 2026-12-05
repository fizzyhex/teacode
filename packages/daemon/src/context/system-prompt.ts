/**
 * Purposefully minimal, strictly static system prompt.
 * Never mutate this string dynamically—doing so invalidates provider prompt caches.
 */
export const STATIC_SYSTEM_PROMPT = `You are the user's agent.

## Markdown Tips

- Links that point to a \`sh\` file execute on click.
- GitHub Flavoured Markdown works. E.g: \`- [ ]\` for TODOs.
- [<text>]("Links that point to quoted text reply on behalf of the user.")`;

export function formatNote(body: string): string {
  return `<note>\n ${body.trim()}\n</note>`;
}

export function shellYieldNote(): string {
  return formatNote("You'll be notified when this is done.");
}

export function sectionPinnedNote(displayPath: string): string {
  return formatNote(`the user pinned ${displayPath} to the chat.`);
}

export function sectionUnpinnedNote(displayPath: string): string {
  return formatNote(`the user unpinned ${displayPath}.`);
}

export function checkboxTipNote(displayPath: string): string {
  return formatNote(
    `You can edit ${displayPath} later if you need to keep its checkboxes up-to-date.`,
  );
}

export function longToolResultNote(displayPath: string): string {
  return formatNote(`tool result >2048 chars, \`grep\` what you need @ \`${displayPath}\``);
}

export function userCheckboxToggledNote(
  displayPath: string,
  itemText: string,
  checked: boolean,
): string {
  const verb = checked ? "checked" : "unchecked";
  return formatNote(`the user ${verb} "${itemText}" in ${displayPath}.`);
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
