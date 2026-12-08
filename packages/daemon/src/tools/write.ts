import type { ChatSection, SectionAuthor } from "@teacode/protocol";
import { markTipSent, tipSentInWindow, type SessionStore } from "../storage/session-store.ts";
import { checkboxTipNote } from "../context/system-prompt.ts";

const CHECKBOX_REGEX = /^\s*[-*+]\s+\[[ xX]\]/m;

export interface WriteToolResult {
  section: ChatSection;
  toolResultText: string;
  injectedCheckboxTip: boolean;
}

export async function executeWriteTool(opts: {
  store: SessionStore;
  sessionId: string;
  content: string;
  author?: SectionAuthor;
  subagentId?: string;
  preallocated?: { id: string; path: string; displayPath: string };
}): Promise<WriteToolResult> {
  const section = await opts.store.writeSection(opts.sessionId, opts.content, {
    author: opts.author,
    subagentId: opts.subagentId,
    preallocated: opts.preallocated,
  });

  let toolResultText = `wrote ${opts.content.length} chars to \`${section.displayPath}\``;
  let injectedCheckboxTip = false;

  const writeTip = await opts.store.claimResponseWriteTip(opts.sessionId, opts.subagentId);
  if (writeTip) {
    toolResultText = `${toolResultText}\n\n${writeTip}`;
  }

  // First time a chat section contains a checkbox, tell the agent it can edit the file later
  if (!opts.subagentId && CHECKBOX_REGEX.test(opts.content)) {
    const meta = await opts.store.loadMeta(opts.sessionId);
    const windowId = await opts.store.contextWindowId(opts.sessionId);
    if (meta && !tipSentInWindow(meta, "checkboxTipSent", windowId)) {
      markTipSent(meta, "checkboxTipSent", windowId);
      await opts.store.saveMeta(meta);
      toolResultText = `${toolResultText}\n\n${checkboxTipNote(section.displayPath)}`;
      injectedCheckboxTip = true;
    }
  }

  return {
    section,
    toolResultText,
    injectedCheckboxTip,
  };
}
