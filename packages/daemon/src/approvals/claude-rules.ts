/**
 * Claude Code's auto-mode rules as the user has them (`claude auto-mode
 * config`: the defaults merged with their own `autoMode` edits), for
 * teacode's reviewer when its rules are set to "Claude Code". Read-only: it
 * never changes the user's Claude settings.
 */
import { assertVendorSpawnAllowed } from "../vendor-guard.ts";

export async function loadClaudeRules(binary = process.env.TEACODE_CLAUDE_BIN || "claude"): Promise<unknown> {
  assertVendorSpawnAllowed([binary]);
  const proc = Bun.spawn([binary, "auto-mode", "config"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
  const timer = setTimeout(() => proc.kill(), 30_000);
  try {
    const text = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) throw new Error("claude auto-mode config failed");
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}
