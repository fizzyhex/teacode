// How a tip's command is written down. Shared by the daemon and the `tc` CLI (no other imports).

/** POSIX single-quoting, for showing argv as one command line. */
export function shellQuote(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command a `tc tip -- <command...>` runs: a single argument is a shell
 * command as written; several are quoted and joined, as the shell passed them.
 */
export function tipCommandFromArgv(argv: readonly string[]): string {
  if (argv.length === 1) return argv[0]!;
  return argv.map(shellQuote).join(" ");
}
