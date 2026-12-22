import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupScript, downloadSetupScript, installScript, PRUNE_TEMP_FOLDERS_SCRIPT, sandboxTestScript, STATE_SCRIPT, VERIFY_SCRIPT } from "./migrate-to-release.ts";
import { powershellCommand } from "../packages/daemon/src/mesh/ssh-installer.ts";

const windows = process.platform === "win32";

/** PowerShell's own parser: no syntax errors. */
function parses(script: string): string[] {
  const check = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`;
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", check], { input: script, encoding: "utf8" });
  return res.stdout.split(/\r?\n/).filter((l) => l.trim());
}

describe("migrate-to-release scripts", () => {
  const scripts = {
    state: STATE_SCRIPT,
    backup: backupScript("20261209T120000"),
    prune: PRUNE_TEMP_FOLDERS_SCRIPT,
    download: downloadSetupScript("0.0.1"),
    install: installScript("C:\\Users\\x\\AppData\\Local\\Temp\\teacode-setup-0.0.1-x64.exe"),
    verify: VERIFY_SCRIPT,
    sandbox: sandboxTestScript("C:\\t\\setup.exe", "C:\\t\\box"),
  };

  test("each fits in one ssh command line", () => {
    for (const [name, script] of Object.entries(scripts)) expect(() => powershellCommand(script), name).not.toThrow();
  });

  test.if(windows)("each parses as PowerShell", () => {
    for (const [name, script] of Object.entries(scripts)) expect(parses(script), name).toEqual([]);
  });

  test("the download is checked against the release's checksums", () => {
    expect(scripts.download).toContain("releases/download/v0.0.1/teacode-setup-0.0.1-x64.exe");
    expect(scripts.download).toContain("SHA256SUMS.txt");
    expect(scripts.download).toContain("Get-FileHash");
  });

  test("the backup leaves out only the browser profile", () => {
    expect(scripts.backup).toContain(".teacode-backup-20261209T120000");
    expect(scripts.backup).toContain("$_.Name -ne 'browser'");
  });

  /** The folder's 8.3 name (TEACOD~1), as %TEMP% has for a long user name; the same path where the disk keeps none. */
  function shortName(dir: string): string {
    const cmd = "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TC_DIR).ShortPath";
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", env: { ...process.env, TC_DIR: dir } });
    return res.stdout.trim() || dir;
  }

  test.if(windows).each(["long", "short"])("pruning drops the temp folders from cwd-history and keeps the rest (%s names)", (names) => {
    const made = mkdtempSync(join(tmpdir(), "teacode-migrate-"));
    const profile = names === "short" ? shortName(made) : made;
    const temp = join(profile, "Temp");
    mkdirSync(join(profile, ".teacode"), { recursive: true });
    mkdirSync(temp, { recursive: true });
    const history = join(profile, ".teacode", "cwd-history.json");
    const recent = [join(temp, "smoke-driver", "ws-li-e"), "C:\\Users\\simul\\teacode\\2026-12-08-beat-2048-85c11abf", join(temp, "smoke-driver", "ws-strata")];
    writeFileSync(history, JSON.stringify({ recent, dismissed: ["C:\\old"] }));
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PRUNE_TEMP_FOLDERS_SCRIPT], {
      encoding: "utf8",
      env: { ...process.env, USERPROFILE: profile, TMP: temp, TEMP: temp },
    });
    expect(res.stdout.trim()).toBe("pruned:2");
    const after = JSON.parse(readFileSync(history, "utf8"));
    expect(after.recent).toEqual(["C:\\Users\\simul\\teacode\\2026-12-08-beat-2048-85c11abf"]);
    expect(after.dismissed).toEqual(["C:\\old"]);
  });
});
