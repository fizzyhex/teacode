/**
 * Finds the processes a shell command tries to stop: `kill`, `pkill`,
 * `killall`, `taskkill`, `tskill`, `pskill`, `Stop-Process` (and its `kill` /
 * `spps` aliases), `wmic … delete|terminate`, CIM `Terminate`, `.Kill()`,
 * `os.kill(…)`, `xargs kill` fed by `pgrep`/`grep`, in Git Bash, cmd and
 * PowerShell forms (`taskkill //PID 9480 //F` included).
 *
 * Pure text work, no process table: protected-processes.ts matches what this
 * finds against the processes teacode depends on. It is a seatbelt, not a
 * sandbox: a script that kills can't be seen from its command line.
 */

/** How a name target is compared with a process. */
export type NameMode =
  /** The whole image name (`killall`, `taskkill /IM` without wildcards). */
  | "exact"
  /** Wildcards `*` and `?` (`taskkill /IM py*`, `Stop-Process -Name py*`). */
  | "glob"
  /** A regular expression found anywhere (`pkill`, `pgrep`, `grep`). */
  | "pattern";

export interface NameTarget {
  pattern: string;
  mode: NameMode;
  /** Compared with the whole command line, not just the image name (`pkill -f`, `grep`). */
  fullCommand: boolean;
}

export interface KillIntent {
  /** The verb that kills, as written (`taskkill`, `Stop-Process`…). */
  verb: string;
  pids: number[];
  names: NameTarget[];
  /** The process and all it started (`taskkill /T`, `kill -- -<pgid>`, `pskill -t`). */
  tree: boolean;
  /** Children of these PIDs (`pkill -P <ppid>`). */
  parentPids: number[];
  /** Every process the user may signal (`kill -9 -1`, `Get-Process | Stop-Process`). */
  all: boolean;
}

const SIGNAL_NAMES = /^-(?:s(?:ig)?)?(?:kill|term|int|hup|quit|stop|cont|usr1|usr2|abrt|alrm|tstp|9|15|2|1|3)$/i;

/** Lower-cased verb without a directory or `.exe`. */
function bareVerb(token: string): string {
  const base = token.replace(/^.*[\\/]/, "").toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/** `//PID` and `-pid` (Git Bash path-mangling guard, taskkill's dash form) read as `/pid`. */
function slashOpt(token: string): string | null {
  const m = /^(?:\/\/?|-)([a-z]+)$/i.exec(token);
  return m ? `/${m[1]!.toLowerCase()}` : null;
}

const INT = /^\d+$/;

function ints(text: string): number[] {
  return text
    .split(/[,\s]+/)
    .filter((t) => INT.test(t))
    .map(Number)
    .filter((n) => n > 0);
}

/**
 * Splits a command line into statements (`;`, `&&`, `||`, `&`, newlines,
 * `$(`, backticks, braces and parentheses), each a list of pipeline stages,
 * each a list of words with quotes removed. A quoted word with spaces in it
 * is also kept for a nested scan (`powershell -c "Stop-Process 9480"`).
 */
export function splitStatements(command: string): { statements: string[][][]; quoted: string[] } {
  const statements: string[][][] = [];
  const quoted: string[] = [];
  let stages: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endStage = () => {
    endWord();
    if (words.length) stages.push(words);
    words = [];
  };
  const endStatement = () => {
    endStage();
    if (stages.length) statements.push(stages);
    stages = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === '"' || c === "'") {
      const close = command.indexOf(c, i + 1);
      const body = close < 0 ? command.slice(i + 1) : command.slice(i + 1, close);
      word += body;
      inWord = true;
      if (/\s/.test(body)) quoted.push(body);
      i = close < 0 ? command.length : close;
      continue;
    }
    if (c === "\\" && i + 1 < command.length && command[i + 1] !== "\n" && /["'\s;&|]/.test(command[i + 1]!)) {
      word += command[i + 1];
      inWord = true;
      i++;
      continue;
    }
    if (/\s/.test(c) && c !== "\n") {
      endWord();
      continue;
    }
    if (c === "|" && command[i + 1] !== "|") {
      endStage();
      continue;
    }
    if (c === "\n" || c === ";" || c === "&" || c === "|" || c === "`" || c === "(" || c === ")" || c === "{" || c === "}") {
      if ((c === "&" || c === "|") && command[i + 1] === c) i++;
      endStatement();
      continue;
    }
    if (c === "$" && command[i + 1] === "(") {
      endStatement();
      i++;
      continue;
    }
    word += c;
    inWord = true;
  }
  endStatement();
  return { statements, quoted };
}

function emptyIntent(verb: string): KillIntent {
  return { verb, pids: [], names: [], tree: false, parentPids: [], all: false };
}

const hasWildcard = (s: string) => /[*?]/.test(s);

function imageTarget(name: string): NameTarget {
  return { pattern: name, mode: hasWildcard(name) ? "glob" : "exact", fullCommand: false };
}

/** Values of `-Name`/`-Id` style PowerShell parameters (comma lists allowed). */
function psParam(args: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!.toLowerCase();
    const colon = /^-([a-z]+):(.*)$/i.exec(args[i]!);
    if (colon && names.includes(colon[1]!.toLowerCase())) {
      out.push(...colon[2]!.split(",").filter(Boolean));
      continue;
    }
    if (a.startsWith("-") && names.includes(a.slice(1)) && i + 1 < args.length) {
      out.push(...args[i + 1]!.split(",").filter(Boolean));
      i++;
    }
  }
  return out;
}

/** Positional (unnamed) PowerShell arguments, skipping `-Param value` pairs and switches. */
function psPositionals(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("-") && !INT.test(a.slice(1))) {
      if (valued.includes(a.slice(1).toLowerCase()) && !a.includes(":")) i++;
      continue;
    }
    out.push(...a.split(",").filter(Boolean));
  }
  return out;
}

/** PowerShell's `Stop-Process` (also `spps`, and `kill` in PowerShell). */
function stopProcess(verb: string, args: string[]): KillIntent {
  const intent = emptyIntent(verb);
  intent.pids.push(...psParam(args, ["id", "pid"]).flatMap(ints));
  for (const n of psParam(args, ["name", "processname"])) intent.names.push({ pattern: n, mode: "glob", fullCommand: false });
  for (const p of psPositionals(args, ["id", "pid", "name", "processname", "inputobject", "erroraction", "ea"])) {
    if (INT.test(p)) intent.pids.push(Number(p));
  }
  return intent;
}

/** POSIX/MSYS `kill` (or PowerShell's `kill` alias, told apart by `-Id`/`-Name`). */
function posixKill(verb: string, args: string[]): KillIntent {
  if (args.some((a) => /^-(id|name|processname)(:|$)/i.test(a))) return stopProcess(verb, args);
  const intent = emptyIntent(verb);
  let i = 0;
  let signalSeen = false;
  // A leading signal: `-9`, `-KILL`, `-SIGKILL`, `-s KILL`, `-n 9`.
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-s" || a === "-n") {
      i += 2;
      continue;
    }
    if (a === "-f" || a === "-W" || a === "-l" || a === "-L") {
      i++;
      continue;
    }
    // One signal at most, before the PIDs: in `kill -9 -1`, `-1` is every process.
    // (`xargs kill -9` appends the PIDs: a lone leading `-9` is still the signal.)
    if (!signalSeen && (i + 1 < args.length || a !== "-1") && (SIGNAL_NAMES.test(a) || /^-\d+$/.test(a))) {
      signalSeen = true;
      i++;
      continue;
    }
    break;
  }
  for (const a of args.slice(i)) {
    if (a === "-1") intent.all = true;
    else if (/^-\d+$/.test(a)) {
      // A process group: the leader and all it started.
      intent.pids.push(Number(a.slice(1)));
      intent.tree = true;
    } else if (INT.test(a) && a !== "0") intent.pids.push(Number(a));
  }
  return intent;
}

/** `pkill`/`pgrep`: a pattern (regex) on the image name, or the whole command line with `-f`. */
function pkill(verb: string, args: string[]): KillIntent {
  const intent = emptyIntent(verb);
  let full = false;
  let exact = false;
  let pattern: string | undefined;
  const valued = new Set(["-u", "-U", "-g", "-G", "-s", "-t", "-P", "--signal", "-F", "--pidfile", "--ns", "--nslist"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-P" && i + 1 < args.length) {
      intent.parentPids.push(...ints(args[i + 1]!));
      i++;
      continue;
    }
    if (valued.has(a)) {
      i++;
      continue;
    }
    if (a === "--full") full = true;
    else if (a === "--exact") exact = true;
    else if (/^-[a-zA-Z]+$/.test(a)) {
      if (a.includes("f")) full = true;
      if (a.includes("x")) exact = true;
    } else if (!a.startsWith("-")) pattern = a;
  }
  if (pattern !== undefined) {
    intent.names.push(exact && !full ? { pattern, mode: "exact", fullCommand: false } : { pattern, mode: "pattern", fullCommand: full });
  } else if (intent.parentPids.length === 0) {
    intent.all = verb !== "pgrep";
  }
  return intent;
}

/** `killall name…` (exact names; `-r` regex). */
function killall(verb: string, args: string[]): KillIntent {
  const intent = emptyIntent(verb);
  const regex = args.includes("-r") || args.includes("--regexp");
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-s" || a === "-u" || a === "--signal" || a === "--user" || a === "-o" || a === "-y") {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    intent.names.push({ pattern: a, mode: regex ? "pattern" : "exact", fullCommand: false });
  }
  return intent;
}

/** Windows `taskkill`: `/PID n`, `/IM name`, `/T`, `/FI "PID eq n"`; `//X` and `-x` forms too. */
function taskkill(verb: string, args: string[]): KillIntent {
  const intent = emptyIntent(verb);
  for (let i = 0; i < args.length; i++) {
    const opt = slashOpt(args[i]!);
    const next = args[i + 1];
    if (opt === "/t") intent.tree = true;
    else if (opt === "/pid" && next !== undefined) {
      intent.pids.push(...ints(next));
      i++;
    } else if (opt === "/im" && next !== undefined) {
      intent.names.push(imageTarget(next));
      i++;
    } else if (opt === "/fi" && next !== undefined) {
      addFilter(intent, next);
      i++;
    } else if ((opt === "/s" || opt === "/u" || opt === "/p") && next !== undefined) i++;
  }
  return intent;
}

/** A taskkill/tasklist filter: `PID eq 9480`, `IMAGENAME eq python.exe`. */
function addFilter(intent: KillIntent, filter: string): void {
  const m = /^\s*(pid|imagename|windowtitle)\s+(eq|ne|gt|lt|ge|le)\s+(.+?)\s*$/i.exec(filter);
  if (!m) return;
  const [, field, op, value] = m as unknown as [string, string, string, string];
  if (op.toLowerCase() !== "eq") {
    intent.all = true;
    return;
  }
  if (field.toLowerCase() === "pid") intent.pids.push(...ints(value));
  else if (field.toLowerCase() === "imagename") intent.names.push(imageTarget(value));
}

/** `tskill <pid|name>`, `pskill [-t] <pid|name>`. */
function pidOrName(verb: string, args: string[]): KillIntent {
  const intent = emptyIntent(verb);
  for (const a of args) {
    if (/^[-/]t$/i.test(a)) intent.tree = true;
    else if (a.startsWith("-") || a.startsWith("/")) continue;
    else if (INT.test(a)) intent.pids.push(Number(a));
    else intent.names.push(imageTarget(a));
  }
  return intent;
}

/**
 * WMI and CIM: `wmic process where "processid=9480" delete`, `wmic process
 * 9480 call terminate`, `Get-CimInstance Win32_Process -Filter "Name='x'" |
 * Invoke-CimMethod -MethodName Terminate`.
 */
function wmiTargets(verb: string, text: string): KillIntent {
  const intent = emptyIntent(verb);
  for (const m of text.matchAll(/\b(?:processid|handle)\s*=\s*['"]?(\d+)/gi)) intent.pids.push(Number(m[1]));
  for (const m of text.matchAll(/\bname\s*(?:=|like)\s*['"]?([^'"\s)]+)/gi)) {
    const raw = m[1]!;
    intent.names.push(raw.includes("%") ? { pattern: raw.replace(/%/g, "*"), mode: "glob", fullCommand: false } : imageTarget(raw));
  }
  for (const m of text.matchAll(/\bcommandline\s*like\s*['"]?([^'"]+)/gi)) {
    intent.names.push({ pattern: m[1]!.replace(/%/g, "*"), mode: "glob", fullCommand: true });
  }
  const bare = /\bprocess\s+(\d+)\s+(?:delete|call)/i.exec(text);
  if (bare) intent.pids.push(Number(bare[1]));
  if (intent.pids.length === 0 && intent.names.length === 0) intent.all = true;
  return intent;
}

/** Process lookups whose output a later `xargs kill` / `kill $(…)` / `| Stop-Process` acts on. */
function lookupTargets(stage: string[]): NameTarget[] {
  const verb = bareVerb(stage[0] ?? "");
  const args = stage.slice(1);
  if (verb === "pgrep") return pkill(verb, args).names;
  if (verb === "pidof") return args.filter((a) => !a.startsWith("-")).map((a) => ({ pattern: a, mode: "exact", fullCommand: false }));
  if (verb === "grep" || verb === "egrep" || verb === "findstr" || verb === "rg" || verb === "select-string" || verb === "sls") {
    const pats = args.filter((a) => !a.startsWith("-") && !a.startsWith("/"));
    return pats.slice(0, 1).map((p) => ({ pattern: p, mode: "pattern", fullCommand: true }));
  }
  if (verb === "get-process" || verb === "gps" || verb === "ps" && args.some((a) => /^-name$/i.test(a))) {
    return psParam(args, ["name", "processname"])
      .concat(psPositionals(args, ["name", "processname", "id", "erroraction", "ea"]).filter((a) => !INT.test(a)))
      .map((n) => ({ pattern: n, mode: "glob", fullCommand: false }));
  }
  if (verb === "where-object" || verb === "where" || verb === "?") {
    const text = stage.join(" ");
    const out: NameTarget[] = [];
    for (const m of text.matchAll(/-(?:eq|like|match|contains)\s+['"]?([^'"\s)}]+)/gi)) {
      out.push({ pattern: m[1]!, mode: /like/i.test(m[0]) ? "glob" : "pattern", fullCommand: /commandline|path/i.test(text) });
    }
    return out;
  }
  if (verb === "tasklist") {
    const intent = emptyIntent(verb);
    for (let i = 0; i < args.length; i++) if (slashOpt(args[i]!) === "/fi" && args[i + 1]) addFilter(intent, args[i + 1]!);
    return intent.names;
  }
  return [];
}

function lookupPids(stage: string[]): number[] {
  const verb = bareVerb(stage[0] ?? "");
  if (verb === "get-process" || verb === "gps") return psParam(stage.slice(1), ["id"]).flatMap(ints);
  return [];
}

/** True when the kill's targets come from somewhere this scan can't read (a variable, `$(…)`, xargs). */
function unresolvedArgs(args: string[]): boolean {
  return args.length === 0 || args.some((a) => a.includes("$") || a.includes("%"));
}

/** The kills in one statement, with the lookups in its pipeline feeding them. */
function scanStatement(stages: string[][], intents: KillIntent[]): { killsWithoutTargets: boolean } {
  let killsWithoutTargets = false;
  for (let s = 0; s < stages.length; s++) {
    let words = stages[s]!;
    // Prefixes that run the real verb: sudo, xargs, env, command, Start-Process -ArgumentList…
    let viaXargs = false;
    while (words.length > 1) {
      const v = bareVerb(words[0]!);
      if (v === "sudo" || v === "doas" || v === "command" || v === "exec" || v === "nohup" || v === "env" || v === "builtin" || v === "winpty" || v === "cmd" && /^\/c$/i.test(words[1]!)) {
        words = words.slice(v === "cmd" ? 2 : 1);
        while (words.length > 1 && (words[0]!.startsWith("-") || words[0]!.includes("="))) words = words.slice(1);
        continue;
      }
      if (v === "xargs") {
        viaXargs = true;
        words = words.slice(1);
        while (words.length > 1 && words[0]!.startsWith("-")) words = words.slice(/^-[IdLnPsE]$/.test(words[0]!) ? 2 : 1);
        continue;
      }
      break;
    }
    const verb = bareVerb(words[0] ?? "");
    const args = words.slice(1);
    let intent: KillIntent | null = null;
    if (verb === "kill") intent = posixKill(verb, args);
    else if (verb === "pkill") intent = pkill(verb, args);
    else if (verb === "killall") intent = killall(verb, args);
    else if (verb === "taskkill") intent = taskkill(verb, args);
    else if (verb === "tskill" || verb === "pskill" || verb === "pskill64") intent = pidOrName(verb, args);
    else if (verb === "stop-process" || verb === "spps") intent = stopProcess(verb, args);
    else if (verb === "wmic" && /\b(delete|terminate)\b/i.test(words.join(" "))) intent = wmiTargets(verb, words.join(" "));
    else if ((verb === "invoke-cimmethod" || verb === "invoke-wmimethod") && /terminate/i.test(words.join(" "))) {
      intent = wmiTargets(verb, stages.slice(0, s + 1).map((w) => w.join(" ")).join(" | "));
    } else if (verb === "remove-ciminstance" || verb === "remove-wmiobject") {
      const text = stages.slice(0, s + 1).map((w) => w.join(" ")).join(" | ");
      if (/win32_process/i.test(text)) intent = wmiTargets(verb, text);
    }
    if (!intent) continue;
    // Fed by an earlier stage of the pipeline: `pgrep x | xargs kill`, `Get-Process x | Stop-Process`.
    const fed = s > 0 && (viaXargs || verb === "stop-process" || verb === "spps" || verb === "kill");
    if (fed && intent.pids.length === 0 && intent.names.length === 0) {
      const feeders = stages.slice(0, s);
      const names = feeders.flatMap(lookupTargets);
      const pids = feeders.flatMap(lookupPids);
      intent.names.push(...names);
      intent.pids.push(...pids);
      intent.all = names.length === 0 && pids.length === 0 && feeders.some((f) => /^(get-process|gps|ps|tasklist)$/.test(bareVerb(f[0] ?? "")));
      if (!intent.all && names.length === 0 && pids.length === 0) killsWithoutTargets = true;
    } else if (intent.pids.length === 0 && intent.names.length === 0 && !intent.all && intent.parentPids.length === 0 && unresolvedArgs(args)) {
      killsWithoutTargets = true;
    }
    intents.push(intent);
  }
  return { killsWithoutTargets };
}

/** Kill calls written as code: `os.kill(9480, 9)`, `process.kill(9480)`, `.Kill()` on a looked-up process. */
function codeKills(text: string): KillIntent[] {
  const out: KillIntent[] = [];
  const add = (verb: string, pid: number) => {
    const intent = emptyIntent(verb);
    intent.pids.push(pid);
    out.push(intent);
  };
  for (const m of text.matchAll(/\b(?:os\.kill|process\.kill|os\.killpg)\(\s*(\d+)/g)) add("kill()", Number(m[1]));
  for (const m of text.matchAll(/\bProcess\(\s*(\d+)\s*\)\s*\.\s*(?:kill|terminate|send_signal)\b/g)) add("psutil", Number(m[1]));
  for (const m of text.matchAll(/GetProcessById\(\s*(\d+)\s*\)\s*\.\s*Kill\b/gi)) add(".Kill()", Number(m[1]));
  for (const m of text.matchAll(/Get-Process\s+(?:-Id\s+)?(\d+)\s*\)\s*\.\s*Kill\b/gi)) add(".Kill()", Number(m[1]));
  for (const m of text.matchAll(/(?:Get-Process|gps)\s+(?:-Name\s+)?['"]?([A-Za-z][\w.*-]*)['"]?\s*\)\s*\.\s*Kill\b/gi)) {
    const intent = emptyIntent(".Kill()");
    intent.names.push({ pattern: m[1]!, mode: "glob", fullCommand: false });
    out.push(intent);
  }
  for (const m of text.matchAll(/GetProcessesByName\(\s*['"]([^'"]+)['"]\s*\)[^;\n]*\.Kill\b/gi)) {
    const intent = emptyIntent(".Kill()");
    intent.names.push({ pattern: m[1]!, mode: "exact", fullCommand: false });
    out.push(intent);
  }
  return out;
}

/**
 * Every attempt in `command` to stop processes, with what it targets. Empty
 * for a command that kills nothing (the common case: callers skip the
 * process table then).
 */
export function scanKillCommand(command: string, depth = 0): KillIntent[] {
  if (!/kill|stop-process|spps|wmic|terminate|remove-ciminstance|remove-wmiobject/i.test(command)) return [];
  const intents: KillIntent[] = [];
  const { statements, quoted } = splitStatements(command);
  let untargeted = false;
  for (const stages of statements) {
    if (scanStatement(stages, intents).killsWithoutTargets) untargeted = true;
  }
  // `kill $(pgrep python)`, `pids=$(pidof ollama); kill $pids`: the lookups anywhere in the command feed the kill.
  if (untargeted) {
    const names = statements.flatMap((stages) => stages.flatMap(lookupTargets));
    if (names.length > 0) {
      const intent = emptyIntent("kill");
      intent.names.push(...names);
      intents.push(intent);
    }
  }
  intents.push(...codeKills(command));
  if (depth < 3) {
    for (const q of quoted) intents.push(...scanKillCommand(q, depth + 1));
  }
  return intents.filter((i) => i.pids.length > 0 || i.names.length > 0 || i.all || i.parentPids.length > 0);
}

function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

/** Image name without a directory or `.exe`, lower-cased. */
export function imageBase(name: string): string {
  const base = name.replace(/^.*[\\/]/, "").toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/** Whether a name target picks out a process with this image name and command line. */
export function nameTargetMatches(target: NameTarget, name: string, commandLine: string): boolean {
  const base = imageBase(name);
  const pat = target.pattern.trim();
  if (!pat) return false;
  if (target.mode === "exact") {
    const p = imageBase(pat);
    return p === base || pat.toLowerCase() === name.toLowerCase();
  }
  if (target.mode === "glob") {
    const re = globToRegExp(pat.toLowerCase().endsWith(".exe") ? pat.slice(0, -4) : pat);
    if (re.test(base)) return true;
    return target.fullCommand && globToRegExp(`*${pat}*`).test(commandLine);
  }
  let re: RegExp;
  try {
    re = new RegExp(pat, "i");
  } catch {
    const lower = pat.toLowerCase();
    return base.includes(lower) || (target.fullCommand && commandLine.toLowerCase().includes(lower));
  }
  return re.test(base) || re.test(name) || (target.fullCommand && re.test(commandLine));
}
