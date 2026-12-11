// Fences and fence-aware text splitting.

/** A fenced block: the fence is longer than any backtick run in the code. */
export function fence(lang: string, code: string): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((r) => r.length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  const info = /^[\w+#.-]*$/.test(lang) ? lang : "";
  return `${ticks}${info}\n${code}\n${ticks}`;
}

interface OpenFence {
  /** What precedes the fence on its line (quote marks, list marker), and the same as blanks for continuation lines. */
  prefix: string;
  ticks: string;
  info: string;
}

const OPEN = /^([ >]*(?:(?:[-*+]|\d+[.)])[ \t]+)*)(`{3,})([^`]*)$/;
const CLOSE = /^[ >]*(`{3,})[ \t]*$/;

function advance(open: OpenFence | null, line: string): OpenFence | null {
  if (open) {
    const m = CLOSE.exec(line);
    return m && m[1]!.length >= open.ticks.length ? null : open;
  }
  const m = OPEN.exec(line);
  if (!m) return null;
  return { prefix: m[1]!.replace(/[^ >]/g, " "), ticks: m[2]!, info: m[3]! };
}

const reopenLine = (f: OpenFence) => `${f.prefix}${f.ticks}${f.info}`;
const closeLine = (f: OpenFence) => `${f.prefix}${f.ticks}`;

/**
 * Splits text into pieces of at most `limit` characters. Prefers blank-line
 * boundaries, then line boundaries, then (for one huge line) raw slices. A cut
 * inside a fence closes it and re-opens it, with the same info string, in the next piece.
 */
export function splitText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  let open: OpenFence | null = null;

  while (i < lines.length) {
    const cur: string[] = open ? [reopenLine(open)] : [];
    const head = cur.length;
    let len = cur.join("\n").length;
    let state: OpenFence | null = open;
    let brk = -1; // index in `lines` of the last blank line outside a fence
    let j = i;
    for (; j < lines.length; j++) {
      const line = lines[j]!;
      const next: OpenFence | null = advance(state, line);
      const total = len + (cur.length ? 1 : 0) + line.length + (next ? 1 + closeLine(next).length : 0);
      if (total <= limit) {
        if (state === null && line.trim() === "" && cur.length > head) brk = j;
        cur.push(line);
        len += (cur.length > 1 ? 1 : 0) + line.length;
        state = next;
        continue;
      }
      if (cur.length === head) {
        // One line wider than a whole piece: slice it.
        const room = Math.max(1, limit - len - (head ? 1 : 0) - (state ? 1 + closeLine(state).length : 0));
        lines.splice(j, 1, line.slice(0, room), line.slice(room));
        j--;
        continue;
      }
      break;
    }

    let piece: string[];
    if (j >= lines.length) {
      piece = cur;
      if (state) piece = [...cur, closeLine(state)];
      open = null;
      i = j;
    } else if (brk > i && cur.slice(head, brk - i + head).join("\n").length >= limit / 4) {
      piece = cur.slice(0, brk - i + head);
      open = null;
      i = brk + 1;
    } else {
      piece = state ? [...cur, closeLine(state)] : cur;
      open = state;
      i = j;
    }
    const joined = piece.join("\n").trimEnd();
    if (joined.trim()) out.push(joined);
  }
  return out;
}
