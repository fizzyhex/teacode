// The agent's guess at the next prompt, shown as ghost text in an empty
// composer (`prompt.suggestion`). Mirrors the desktop's accept rule.

/** Whether the ghost shows: an empty composer, no IME composition, no picker. */
export function ghostVisible(draft: string, suggestion: string | null | undefined, composing: boolean, pickerOpen: boolean): boolean {
  return Boolean(suggestion?.trim()) && draft.length === 0 && !composing && !pickerOpen;
}

/**
 * The text Tab or ArrowRight puts in the composer when the ghost shows
 * (never sent on its own), else null and the key does what it always does.
 */
export function acceptGhost(
  draft: string,
  suggestion: string | null | undefined,
  key: string,
  composing: boolean,
  pickerOpen: boolean,
): string | null {
  if (key !== "Tab" && key !== "ArrowRight") return null;
  if (!ghostVisible(draft, suggestion, composing, pickerOpen)) return null;
  return suggestion!;
}
