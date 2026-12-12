// Fine Tune's review (in the Prose lab): a word diff of the model's answer
// against the rewrite, and the small helpers the list uses. Pure: tested
// without a DOM.

import type { FineTuneMessage } from "./protocol.ts";

export interface DiffPart {
  kind: "same" | "add" | "del";
  text: string;
}

/** Past this many word pairs the diff is the whole of one against the whole of the other. */
const MAX_CELLS = 4_000_000;

/** Words and the whitespace after them, so the parts join back into the texts. */
function tokens(s: string): string[] {
  return s.match(/\s+|[^\s]+\s*/g) ?? [];
}

function push(out: DiffPart[], kind: DiffPart["kind"], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last?.kind === kind) last.text += text;
  else out.push({ kind, text });
}

/** `from` to `to`, word by word: the "same" and "del" parts join into `from`, "same" and "add" into `to`. */
export function wordDiff(from: string, to: string): DiffPart[] {
  const a = tokens(from);
  const b = tokens(to);
  const out: DiffPart[] = [];
  if (a.length * b.length > MAX_CELLS) {
    push(out, "del", from);
    push(out, "add", to);
    return out;
  }
  // Longest common subsequence, from the end, so the walk goes forward.
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(out, "same", a[i++]!);
      j++;
    } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) push(out, "del", a[i++]!);
    else push(out, "add", b[j++]!);
  }
  while (i < a.length) push(out, "del", a[i++]!);
  while (j < b.length) push(out, "add", b[j++]!);
  return out;
}

/** One context message as a line or two of the review: who, and what. */
export function tailLine(m: FineTuneMessage): { who: string; text: string } {
  if (m.role === "tool") return { who: `tool · ${m.name}`, text: m.content };
  if (m.role === "assistant") {
    const calls = (m.tool_calls ?? []).map((c) => {
      const args = c.function.arguments as { command?: unknown };
      return typeof args.command === "string" ? `${c.function.name}: ${args.command}` : c.function.name;
    });
    return { who: "teapilot", text: [m.content ?? "", ...calls.map((c) => `→ ${c}`)].filter(Boolean).join("\n") };
  }
  return { who: m.role, text: m.content };
}

/** Starts a browser download of `text` as `name`. */
export function downloadText(name: string, text: string, type = "application/jsonl"): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
