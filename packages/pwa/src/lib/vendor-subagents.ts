// A vendor agent's own subagent (Claude Code's Agent tool) mirrored as a
// teacode subagent: its tab keeps a composer while it runs (messages go to
// it through its agent); once it has finished, sending is refused.

/** The bits of a subagent this needs (`SubagentDetail` has them). */
export interface VendorSubagentInfo {
  id: string;
  status: string;
  vendor?: string;
}

/** What the composer does in subagent `subagentId`'s tab: not a vendor subagent, open to messages, or finished. */
export function vendorSubagentComposer(subagents: VendorSubagentInfo[], subagentId: string | null | undefined): "none" | "open" | "finished" {
  const sub = subagentId ? subagents.find((s) => s.id === subagentId) : undefined;
  if (!sub?.vendor) return "none";
  return sub.status === "running" ? "open" : "finished";
}
