import type { ComponentChildren, Ref } from "preact";
import {
  BOLD,
  CODE,
  GLYPH,
  ITALIC,
  LINK,
  MARKER,
  STRIKE,
  type MirrorLine,
  type MirrorRun,
} from "../lib/composer-md.ts";

// The styled layer behind the composer's textarea. It holds exactly the
// textarea's characters in the same font, size and wrapping, so styling may
// only change what doesn't move text: colour, backgrounds, strokes, lines.
// Real bold and italic faces are wider or narrower, so bold is a stroke and
// italic a slant on each word (see .cm-i in styles.css).

function runClass(r: MirrorRun): string {
  const c: string[] = [];
  if (r.flags & MARKER) c.push("cm-mk");
  if (r.flags & GLYPH) c.push("cm-glyph");
  if (r.flags & BOLD) c.push("cm-b");
  if (r.flags & ITALIC) c.push("cm-i");
  if (r.flags & STRIKE) c.push("cm-s");
  if (r.flags & CODE) c.push("cm-code");
  if (r.flags & LINK) c.push("cm-link");
  if (r.chip) c.push("cm-chip", `cm-chip-${r.chip}`);
  if (r.hl) c.push(`hl-${r.hl}`);
  return c.join(" ");
}

function lineClass(l: MirrorLine): string {
  const c = ["cm-line", `cm-${l.kind}`];
  if (l.kind === "heading" && l.level) c.push(`cm-h${l.level}`);
  if (l.fenceFirst) c.push("cm-fence-first");
  if (l.fenceLast) c.push("cm-fence-last");
  return c.join(" ");
}

const piece = (r: MirrorRun, text: string, key: number): ComponentChildren => {
  const cls = runClass(r);
  return cls ? (
    <span key={key} class={cls}>
      {text}
    </span>
  ) : (
    text
  );
};

/**
 * A line with slanted text. A slant needs an inline-block per word, and the
 * browser may break a line beside an inline-block where the textarea would
 * not (`*|word`), so every word holding one is kept whole (`.cm-word`).
 */
function slantedLine(runs: MirrorRun[]): ComponentChildren[] {
  type Piece = { run: MirrorRun; text: string };
  const out: ComponentChildren[] = [];
  let word: Piece[] = [];
  let key = 0;
  const flush = () => {
    if (word.length === 0) return;
    const nodes = word.map((p) => piece(p.run, p.text, key++));
    out.push(word.some((p) => p.run.flags & ITALIC) ? <span key={key++} class="cm-word">{nodes}</span> : nodes);
    word = [];
  };
  for (const r of runs) {
    for (const part of r.text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s/.test(part)) {
        flush();
        out.push(piece({ ...r, flags: r.flags & ~ITALIC }, part, key++));
      } else {
        word.push({ run: r, text: part });
      }
    }
  }
  flush();
  return out;
}

function Line({ line }: { line: MirrorLine }) {
  const cls = lineClass(line);
  if (line.runs.length === 0) {
    return (
      <div class={cls}>
        <br />
      </div>
    );
  }
  const body = line.runs.some((r) => r.flags & ITALIC)
    ? slantedLine(line.runs)
    : line.runs.map((r, i) => piece(r, r.text, i));
  return <div class={cls}>{body}</div>;
}

export function ComposerMirror({ lines, mirrorRef }: { lines: MirrorLine[]; mirrorRef: Ref<HTMLDivElement> }) {
  return (
    <div class="composer-mirror" ref={mirrorRef} aria-hidden="true">
      {lines.map((l, i) => (
        <Line key={i} line={l} />
      ))}
    </div>
  );
}
