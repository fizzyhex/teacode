// `tc switch`: the daemon adds a "↳ X handed over to Y" row (tool `handover`)
// for it, so the agent's own bash row for the command says the same thing.

/** Exactly `tc switch <ticket>`, a ticket being what the daemon mints: eight of `a-z` and `2-9`. */
export const SWITCH_COMMAND = /^\s*(?:tc|teacode)\s+switch\s+[a-z2-9]{8}\s*$/;

/** The bits of a transcript row this needs (`ToolRunInfo` has them). */
export interface SwitchRowInfo {
  id: string;
  tool: string;
  command?: string | null;
  status: string;
  exitCode?: number | null;
}

export type SwitchRowItem = { kind: "tool"; data: SwitchRowInfo } | { kind: string; data?: unknown };

/** A finished `tc switch <ticket>` run in a shell tool. */
export function isSucceededSwitchRun(t: SwitchRowInfo): boolean {
  return (
    (t.tool === "bash" || t.tool === "shell") &&
    t.status === "completed" &&
    (t.exitCode ?? 0) === 0 &&
    SWITCH_COMMAND.test(t.command ?? "")
  );
}

/**
 * Ids of the bash rows to hide: a succeeded `tc switch` run with a handover
 * row beside it (in the same unbroken run of tool rows). A switch that failed
 * has no handover row and stays visible with its error.
 */
export function hiddenSwitchRowIds(items: readonly SwitchRowItem[]): Set<string> {
  const hidden = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind !== "tool" || !isSucceededSwitchRun(it.data as SwitchRowInfo)) continue;
    const near = (step: -1 | 1) => {
      for (let j = i + step; j >= 0 && j < items.length; j += step) {
        const other = items[j]!;
        if (other.kind !== "tool") return false;
        if ((other.data as SwitchRowInfo).tool === "handover") return true;
      }
      return false;
    };
    if (near(1) || near(-1)) hidden.add((it.data as SwitchRowInfo).id);
  }
  return hidden;
}
