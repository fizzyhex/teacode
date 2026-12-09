// `tc read` inside a shell call: the read is drawn as a read, with its image
// inlined, wherever the agent put it (`cd dir && tc read a.png`, several
// files, a chain, a subshell, a script). Desktop:
// crates/teacode-ui/src/app/read_rows.rs; both are tested against
// test/fixtures/read-wrapper.json.
//
// What ran decides it, not the command's text. Every read is its own row, a
// child of the shell call that made it (`parentToolId`), carrying the file the
// `tc` process resolved itself in its real working directory (`imagePath`), so
// an image is drawn from that. Only whether the shell call is worth keeping
// beside its reads looks at its text: a call that is just `cd`s and `tc read`s
// gives way to its reads, as a bare `tc read a.png` does; anything else (a
// script, `make && tc read out.png`) stays, with the images right below it.

/** The bits of a tool row this needs (`ToolRunInfo` has them). */
export interface ReadRowInfo {
  id: string;
  tool: string;
  command?: string | null;
  imagePath?: string;
  mediaPath?: string;
  mediaKind?: string;
  parentToolId?: string;
  startedAt: string;
}

export type ReadRowItem = { kind: "tool"; sortKey?: string; data: ReadRowInfo } | { kind: string; sortKey?: string; data?: unknown };

/** A tool row drawn as the image it read (or showed), not as a row. */
export function isImageRead(t: Pick<ReadRowInfo, "imagePath" | "mediaPath" | "mediaKind">): boolean {
  if (t.imagePath?.trim()) return true;
  return Boolean(t.mediaPath?.trim()) && (!t.mediaKind || t.mediaKind === "image");
}

const SILENT_REDIRECTS = ["&>/dev/null", "&> /dev/null", ">>/dev/null", ">/dev/null", "> /dev/null", ">&1", ">&2"];

/**
 * The commands of a shell call, cut at `&&`, `||`, `;`, newlines and subshell
 * or group brackets, each as its words with quotes taken off. Null when the
 * text has something we won't judge: a pipe, `&`, a redirect to anywhere but
 * the void, `$(...)`, backticks or a heredoc.
 */
function simpleCommands(cmd: string): string[][] | null {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: string | null = null;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    // `{ a; }`: the braces are words of their own.
    words = words.filter((w) => w !== "{" && w !== "}");
    if (words.length > 0) commands.push(words);
    words = [];
  };
  const chars = Array.from(cmd);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    const next = chars[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && next !== undefined) word += chars[++i]!;
      else if (c === "`" || (c === "$" && next === "(")) return null;
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\" && next !== undefined) {
      word += chars[++i]!;
      inWord = true;
    } else if (c === "`" || (c === "$" && next === "(")) {
      return null;
    } else if (c === "\n" || c === ";" || c === "(" || c === ")") {
      endWord();
      endCommand();
    } else if ((c === "&" && next === "&") || (c === "|" && next === "|")) {
      i++;
      endWord();
      endCommand();
    } else if (c === "|") {
      return null;
    } else if (c === ">" || c === "<" || c === "&") {
      // `2>&1`, `>/dev/null` and the like only silence; any other redirect writes or reads something.
      const text = chars.slice(i, i + 16).join("");
      const hit = SILENT_REDIRECTS.find((p) => text.startsWith(p));
      if (!hit) return null;
      // The `2` of `2>&1` was taken for a word of its own.
      if (inWord && (word === "1" || word === "2")) {
        word = "";
        inWord = false;
      }
      endWord();
      i += hit.length - 1;
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  if (quote !== null) return null;
  endWord();
  endCommand();
  return commands;
}

/**
 * A shell call that does nothing but move about and `tc read`: its reads are
 * what it was for. At least one read, and nothing else.
 */
export function isReadWrapper(command: string): boolean {
  const commands = simpleCommands(command);
  if (!commands) return false;
  let reads = 0;
  for (const words of commands) {
    const [first, second] = words;
    if (first === "cd" || first === "pushd" || first === "popd") continue;
    if ((first === "tc" || first === "teacode") && second === "read") reads++;
    else return false;
  }
  return reads > 0;
}

/**
 * Takes the shell calls that are only `cd`s and `tc read`s out of `items`,
 * their reads standing in for them, in the call's place and time (desktop:
 * `arrange`). Every other row stays where it is: the images of a call that stays
 * are rows of their own already.
 */
export function dropReadWrappers<T extends ReadRowItem>(items: readonly T[]): T[] {
  const children = new Map<string, T[]>();
  for (const it of items) {
    if (it.kind !== "tool") continue;
    const parent = (it.data as ReadRowInfo).parentToolId;
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(it);
    children.set(parent, list);
  }
  const promoted = new Map<string, T[]>();
  const taken = new Set<string>();
  for (const it of items) {
    if (it.kind !== "tool") continue;
    const tool = it.data as ReadRowInfo;
    const kids = children.get(tool.id);
    if (!kids || kids.length === 0) continue;
    if (tool.tool !== "bash" && tool.tool !== "shell") continue;
    if (!kids.every((k) => (k.data as ReadRowInfo).tool === "read")) continue;
    if (!isReadWrapper(tool.command ?? "")) continue;
    promoted.set(
      tool.id,
      kids.map((k) => ({ ...k, sortKey: it.sortKey, data: { ...(k.data as ReadRowInfo), startedAt: tool.startedAt } }) as T),
    );
    for (const k of kids) taken.add((k.data as ReadRowInfo).id);
  }
  if (promoted.size === 0) return items.slice();

  const out: T[] = [];
  for (const it of items) {
    if (it.kind === "tool") {
      const id = (it.data as ReadRowInfo).id;
      const stand = promoted.get(id);
      if (stand) {
        out.push(...stand);
        continue;
      }
      if (taken.has(id)) continue;
    }
    out.push(it);
  }
  return out;
}

/**
 * Runs of image rows next to each other share one row of tiles (desktop:
 * `ConvRow::Images`): the first of a run leads and holds the run, the others
 * follow and draw nothing of their own.
 */
export function imageRuns<T extends ReadRowItem>(
  items: readonly T[],
): { lead: Map<string, ReadRowInfo[]>; followers: Set<string> } {
  const lead = new Map<string, ReadRowInfo[]>();
  const followers = new Set<string>();
  let run: ReadRowInfo[] | null = null;
  for (const it of items) {
    const tool = it.kind === "tool" ? (it.data as ReadRowInfo) : null;
    if (tool && isImageRead(tool)) {
      if (run) {
        run.push(tool);
        followers.add(tool.id);
      } else {
        run = [tool];
        lead.set(tool.id, run);
      }
    } else {
      run = null;
    }
  }
  return { lead, followers };
}
