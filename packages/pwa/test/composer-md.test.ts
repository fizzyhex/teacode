import { describe, expect, test } from "bun:test";
import { tokenizeUserText } from "../src/lib/chips.ts";
import { mentionTokens, presentFiles } from "../src/lib/composer.ts";
import {
  applyEditToText,
  backspaceEdit,
  BOLD,
  chipRangesFromParts,
  CODE,
  continuation,
  cycleTask,
  editLines,
  GLYPH,
  indentEdit,
  inFence,
  insertLink,
  ITALIC,
  LINK,
  linePrefix,
  MARKER,
  mdShortcut,
  mirrorLines,
  moveLinesEdit,
  newlineEdit,
  setHeading,
  shortcutEdit,
  STRIKE,
  styleLine,
  toggleWrap,
  type Edit,
} from "../src/lib/composer-md.ts";

/** Applies `edit` and returns the text with the selection marked as `[` `]` (or `|` for a caret). */
function show(text: string, edit: Edit | null): string {
  if (!edit) return "<none>";
  const t = applyEditToText(text, edit);
  if (edit.selStart === edit.selEnd) return `${t.slice(0, edit.selStart)}|${t.slice(edit.selStart)}`;
  return `${t.slice(0, edit.selStart)}[${t.slice(edit.selStart, edit.selEnd)}]${t.slice(edit.selEnd)}`;
}

/** `text` with `[`…`]` or `|` marking the selection → [text, start, end]. */
function sel(marked: string): [string, number, number] {
  const caret = marked.indexOf("|");
  if (caret >= 0) return [marked.replace("|", ""), caret, caret];
  const a = marked.indexOf("[");
  const b = marked.indexOf("]");
  return [marked.slice(0, a) + marked.slice(a + 1, b) + marked.slice(b + 1), a, b - 1];
}

const wrap = (marked: string, m: string, chips = false) => {
  const [t, s, e] = sel(marked);
  return show(t, toggleWrap(t, s, e, m, chips ? chipsOf(t) : []));
};

const chipsOf = (text: string) =>
  chipRangesFromParts(
    tokenizeUserText(text, {
      aliases: ["Claude", "Codex"],
      files: [{ label: "plan.md", path: "/w/plan.md" }],
      macroNames: ["review"],
      mediaNames: ["image #1"],
    }),
  );

describe("formatting wrap / unwrap", () => {
  test("wraps a selection and keeps it selected", () => {
    expect(wrap("make [this] bold", "**")).toBe("make **[this]** bold");
    expect(wrap("make [this] italic", "*")).toBe("make *[this]* italic");
    expect(wrap("run [ls -la] now", "`")).toBe("run `[ls -la]` now");
    expect(wrap("[gone]", "~~")).toBe("~~[gone]~~");
  });

  test("unwraps a selection that includes its markers, or sits between them", () => {
    expect(wrap("make [**this**] plain", "**")).toBe("make [this] plain");
    expect(wrap("make **[this]** plain", "**")).toBe("make [this] plain");
    expect(wrap("~~[x]~~", "~~")).toBe("[x]");
  });

  test("with no selection inserts a pair around the caret, and steps back out of an empty one", () => {
    expect(wrap("say |", "**")).toBe("say **|**");
    expect(wrap("say **|**", "**")).toBe("say |");
    expect(wrap("|", "`")).toBe("`|`");
  });

  test("keeps spaces at the selection's ends outside the markers", () => {
    // Double-click on Windows selects the word and its trailing space.
    expect(wrap("a [word ]b", "**")).toBe("a **[word]** b");
    expect(wrap("[   ]", "**")).toBe("<none>");
  });

  test("link: around a selection, around a URL, or empty", () => {
    const link = (marked: string) => {
      const [t, s, e] = sel(marked);
      return show(t, insertLink(t, s, e));
    };
    expect(link("see [docs]")).toBe("see [docs](|)");
    expect(link("see [https://x.y]")).toBe("see [|](https://x.y)");
    expect(link("see |")).toBe("see [|]()");
  });
});

describe("mention ranges survive formatting", () => {
  test("a chip inside the selection stays a whitespace-bounded chip", () => {
    const out = wrap("[ask @Claude to look]", "**", true);
    expect(out).toBe("**[ask @Claude to look]**");
    const text = out.replace(/[[\]]/g, "");
    expect(mentionTokens(text, ["Claude"]).map((m) => m.alias)).toEqual(["Claude"]);
  });

  test("chips at the selection's ends stay outside the markers", () => {
    expect(wrap("[@Claude fix this]", "**", true)).toBe("@Claude **[fix this]**");
    expect(wrap("[review @plan.md]", "*", true)).toBe("*[review]* @plan.md");
    const text = "@Claude **fix this** @plan.md";
    expect(mentionTokens(text, ["Claude"]).length).toBe(1);
    expect(presentFiles(text, [{ label: "plan.md", path: "/w/plan.md" }]).length).toBe(1);
  });

  test("a selection cutting into a chip grows to cover it, then leaves it out", () => {
    expect(wrap("hi @Cla[ude please]", "**", true)).toBe("hi @Claude **[please]**");
    expect(wrap("[@Claude]", "**", true)).toBe("<none>");
  });

  test("a mention multi-tier label keeps its #N suffix", () => {
    expect(wrap("[@Claude #2 go]", "*", true)).toBe("@Claude #2 *[go]*");
  });

  test("chips are found by tokenizeUserText offsets, suffix included", () => {
    const text = "see @plan.md:3-9 and $review with [image #1]";
    expect(chipsOf(text).map((c) => [text.slice(c.start, c.end), c.kind])).toEqual([
      ["@plan.md:3-9", "file"],
      ["$review", "macro"],
      ["[image #1]", "media"],
    ]);
  });
});

describe("lists and newlines", () => {
  const nl = (marked: string) => {
    const [t, s, e] = sel(marked);
    return show(t, newlineEdit(t, s, e));
  };

  test("continues bullets, numbers, tasks and quotes", () => {
    expect(nl("- one|")).toBe("- one\n- |");
    expect(nl("  * one|")).toBe("  * one\n  * |");
    expect(nl("9. nine|")).toBe("9. nine\n10. |");
    expect(nl("- [x] done|")).toBe("- [x] done\n- [ ] |");
    expect(nl("1) [ ] a|")).toBe("1) [ ] a\n2) [ ] |");
    expect(nl("> said|")).toBe("> said\n> |");
  });

  test("an empty item ends the list", () => {
    expect(nl("- one\n- |")).toBe("- one\n|");
    expect(nl("- [ ] |")).toBe("|");
  });

  test("plain text, a caret inside the marker, and code blocks get a plain newline", () => {
    expect(nl("hello|")).toBe("hello\n|");
    expect(nl("-| one")).toBe("-\n| one");
    expect(nl("```\n- a|")).toBe("```\n- a\n|");
  });

  test("Backspace right after a marker removes it", () => {
    const bs = (marked: string) => {
      const [t, s, e] = sel(marked);
      return show(t, backspaceEdit(t, s, e));
    };
    expect(bs("a\n- |b")).toBe("a\n|b");
    expect(bs("- [ ] |")).toBe("|");
    expect(bs("> |q")).toBe("|q");
    expect(bs("- b|")).toBe("<none>");
    expect(bs("plain|")).toBe("<none>");
  });

  test("Tab indents list lines, Shift+Tab outdents; elsewhere Tab is left alone", () => {
    const tab = (marked: string, out = false) => {
      const [t, s, e] = sel(marked);
      return show(t, indentEdit(t, s, e, out));
    };
    expect(tab("- a|")).toBe("  - a|");
    expect(tab("  - a|", true)).toBe("- a|");
    expect(tab("[a\nb]")).toBe("  [a\n  b]");
    expect(tab("plain|")).toBe("<none>");
  });

  test("Alt+Up / Alt+Down move lines", () => {
    const mv = (marked: string, up: boolean) => {
      const [t, s, e] = sel(marked);
      return show(t, moveLinesEdit(t, s, e, up));
    };
    expect(mv("a\nb|", true)).toBe("b|\na");
    expect(mv("a|\nb", false)).toBe("b\na|");
    expect(mv("a|", true)).toBe("<none>");
  });

  test("tasks and headings by line", () => {
    expect(cycleTask("todo")).toEqual([{ start: 0, end: 0 }, "- [ ] "]);
    expect(cycleTask("- todo")).toEqual([{ start: 2, end: 2 }, "[ ] "]);
    expect(cycleTask("- [ ] todo")).toEqual([{ start: 3, end: 4 }, "x"]);
    expect(cycleTask("- [x] todo")).toEqual([{ start: 3, end: 4 }, " "]);
    expect(setHeading("## Hi", 1)).toEqual([{ start: 0, end: 3 }, "# "]);
    expect(setHeading("Hi", 2)).toEqual([{ start: 0, end: 0 }, "## "]);
    expect(setHeading("### Hi", 0)).toEqual([{ start: 0, end: 4 }, ""]);
    const [t, s, e] = sel("[a\nb]");
    // As on the desktop, a selection starting at an insertion moves past it.
    expect(show(t, editLines(t, s, e, cycleTask))).toBe("- [ ] [a\n- [ ] b]");
  });

  test("continuation matches the desktop", () => {
    expect(continuation("- a")).toEqual({ prefix: "- ", empty: false });
    expect(continuation("  * ")).toEqual({ prefix: "  * ", empty: true });
    expect(continuation("plain")).toBeNull();
  });

  test("Enter is a newline inside a fenced block (open or closed), not after it", () => {
    expect(inFence("```js\nlet a", 11)).toBe(true);
    expect(inFence("```js", 5)).toBe(true);
    expect(inFence("```\na\n```", 5)).toBe(true);
    expect(inFence("```\na\n```", 9)).toBe(false);
    expect(inFence("plain", 5)).toBe(false);
  });
});

describe("shortcuts", () => {
  const key = (k: string, o: Partial<KeyboardEvent> = {}) => ({
    key: k,
    code: o.code ?? "",
    ctrlKey: o.ctrlKey ?? true,
    metaKey: o.metaKey ?? false,
    altKey: o.altKey ?? false,
    shiftKey: o.shiftKey ?? false,
  });

  test("the doc editor's set, with Ctrl or Cmd", () => {
    expect(mdShortcut(key("b"))).toEqual({ kind: "wrap", marker: "**" });
    expect(mdShortcut(key("b", { ctrlKey: false, metaKey: true }))).toEqual({ kind: "wrap", marker: "**" });
    expect(mdShortcut(key("i"))).toEqual({ kind: "wrap", marker: "*" });
    expect(mdShortcut(key("e"))).toEqual({ kind: "wrap", marker: "`" });
    expect(mdShortcut(key("X", { shiftKey: true }))).toEqual({ kind: "wrap", marker: "~~" });
    expect(mdShortcut(key("k"))).toEqual({ kind: "link" });
    expect(mdShortcut(key("Enter"))).toEqual({ kind: "task" });
    expect(mdShortcut(key("3"))).toEqual({ kind: "heading", level: 3 });
    expect(mdShortcut(key("0"))).toEqual({ kind: "heading", level: 0 });
  });

  test("leaves everything else to the browser", () => {
    expect(mdShortcut(key("b", { ctrlKey: false }))).toBeNull();
    expect(mdShortcut(key("b", { altKey: true }))).toBeNull();
    expect(mdShortcut(key("x"))).toBeNull(); // cut
    expect(mdShortcut(key("z"))).toBeNull();
    expect(mdShortcut(key("7"))).toBeNull();
    expect(mdShortcut(key("B", { shiftKey: true }))).toBeNull();
  });

  test("non-Latin layouts fall back to the physical key", () => {
    expect(mdShortcut(key("и", { code: "KeyB" }))).toEqual({ kind: "wrap", marker: "**" });
  });

  test("shortcutEdit drives the same edits", () => {
    const [t, s, e] = sel("[hi]");
    expect(show(t, shortcutEdit({ kind: "wrap", marker: "**" }, t, s, e))).toBe("**[hi]**");
    expect(show(t, shortcutEdit({ kind: "heading", level: 2 }, t, s, e))).toBe("## [hi]");
  });
});

describe("styling", () => {
  const flagsOf = (line: string) => {
    const { flags } = styleLine(line, true);
    return [...flags];
  };
  const spans = (line: string) => {
    const f = flagsOf(line);
    const out: Array<[string, number]> = [];
    f.forEach((v, i) => {
      const last = out[out.length - 1];
      if (last && last[1] === v) last[0] += line[i];
      else out.push([line[i]!, v]);
    });
    return out;
  };

  test("inline marks show their markers dim", () => {
    expect(spans("Some **bold** and `code`")).toEqual([
      ["Some ", 0],
      ["**", MARKER],
      ["bold", BOLD],
      ["**", MARKER],
      [" and ", 0],
      ["`", MARKER],
      ["code", CODE],
      ["`", MARKER],
    ]);
    expect(spans("~~x~~")).toEqual([["~~", MARKER], ["x", STRIKE], ["~~", MARKER]]);
    expect(spans("***both***")[1]).toEqual(["both", BOLD | ITALIC]);
    expect(spans("[a](b)")).toEqual([["[", MARKER], ["a", LINK], ["](b)", MARKER]]);
    expect(spans("go https://x.y.")).toEqual([["go ", 0], ["https://x.y", LINK], [".", 0]]);
  });

  test("emphasis rules match the desktop", () => {
    expect(flagsOf("snake_case_name").every((f) => f === 0)).toBe(true);
    expect(flagsOf("a * b * c").every((f) => f === 0)).toBe(true);
    expect(spans("\\*lit\\*")).toEqual([["\\", MARKER], ["*lit", 0], ["\\", MARKER], ["*", 0]]);
  });

  test("line prefixes", () => {
    expect(linePrefix("## Hi")).toEqual({ kind: "heading", level: 2, contentStart: 3 });
    expect(linePrefix("  - item")).toEqual({ kind: "bullet", contentStart: 4 });
    expect(linePrefix("- [x] done")).toEqual({ kind: "task", checked: true, contentStart: 6 });
    expect(linePrefix("3. three")).toEqual({ kind: "ordered", contentStart: 3 });
    expect(linePrefix("> quote")).toEqual({ kind: "quote", contentStart: 2 });
    expect(linePrefix("---", true).kind).toBe("rule");
    expect(linePrefix("#nope").kind).toBe("para");
    expect(spans("1. a")[0]).toEqual(["1. ", GLYPH]);
  });
});

describe("mirror / textarea sync", () => {
  const joined = (text: string, chips = chipsOf(text)) =>
    mirrorLines(text, chips)
      .map((l) => l.runs.map((r) => r.text).join(""))
      .join("\n");

  test("the mirror holds exactly the textarea's characters", () => {
    const samples = [
      "",
      "\n",
      "a\n\nb\n",
      "# Title\n- **bold** and *it* `code` [l](u) ~~s~~\n> q\n1. x\n- [ ] t",
      "```ts\nconst a = 1; // c\n/* multi\nline */\n```\nafter",
      "```\nunclosed\n\n",
      "ask **@Claude** about @plan.md:2 and $review [image #1] 🍵 émoji\t tab",
      "| a | b |\n---\n\\*x\\*",
    ];
    for (const s of samples) expect(joined(s)).toBe(s);
  });

  test("one mirror line per textarea line, code blocks marked", () => {
    const lines = mirrorLines("intro\n```js\nlet a\n```\n- b");
    expect(lines.map((l) => l.kind)).toEqual(["para", "fence-delim", "fence", "fence-delim", "bullet"]);
    expect(lines[1]!.fenceFirst).toBe(true);
    expect(lines[3]!.fenceLast).toBe(true);
    expect(lines[2]!.runs.some((r) => r.hl === "keyword")).toBe(true);
  });

  test("a chip inside formatted text keeps both its chip and the formatting", () => {
    const text = "**ask @Claude now**";
    const runs = mirrorLines(text, chipsOf(text))[0]!.runs;
    const chip = runs.find((r) => r.chip);
    expect(chip).toEqual({ text: "@Claude", flags: BOLD, chip: "agent" });
  });

  test("chips inside code are just code", () => {
    const text = "`@Claude`";
    expect(mirrorLines(text, chipsOf(text))[0]!.runs.some((r) => r.chip)).toBe(false);
  });
});
