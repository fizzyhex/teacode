/**
 * Every subagent `rootId` started, directly or through its own subagents,
 * nearest first (breadth-first). A cycle in the parent links stops the walk.
 */
export function subagentDescendants(
  metas: readonly { id: string; parentSubagentId?: string }[],
  rootId: string,
): string[] {
  const children = new Map<string, string[]>();
  for (const m of metas) {
    if (!m.parentSubagentId) continue;
    const list = children.get(m.parentSubagentId);
    if (list) list.push(m.id);
    else children.set(m.parentSubagentId, [m.id]);
  }
  const out: string[] = [];
  const seen = new Set([rootId]);
  const queue = [rootId];
  for (let i = 0; i < queue.length; i++) {
    for (const child of children.get(queue[i]!) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}
