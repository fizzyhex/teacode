import type { TipInfo } from "./protocol.ts";

/** The card's outcome line once a tip's action has run (or while it runs); null while it waits. */
export function tipOutcome(tip: TipInfo): { tone: "busy" | "ok" | "fail"; text: string; detail?: string } | null {
  if (tip.state === "running") return { tone: "busy", text: "Running…" };
  const result = tip.result;
  if (tip.state === "done") return { tone: "ok", text: "Done", detail: lastLine(result?.output) };
  if (tip.state === "failed") {
    const code = result?.exitCode;
    return {
      tone: "fail",
      text: code != null ? `Didn't work (exit ${code})` : "Didn't work",
      detail: result?.output?.trim() || undefined,
    };
  }
  return null;
}

function lastLine(output: string | undefined): string | undefined {
  const lines = (output ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : undefined;
}

/** Who left it, for the card's corner: teacode's own tips say nothing. */
export function tipSource(tip: TipInfo): string | null {
  return tip.source === "agent" ? `From ${tip.agent ?? "an agent"}` : null;
}
