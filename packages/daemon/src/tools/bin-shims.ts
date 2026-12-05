import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT_PATH = resolve(__dirname, "teacode-cli.ts");

function toPosixPath(p: string): string {
  // Convert C:\foo\bar -> /c/foo/bar for Git Bash / MSYS2 compatibility
  const norm = p.replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(norm)) {
    return `/${norm[0]!.toLowerCase()}${norm.slice(2)}`;
  }
  return norm;
}

/**
 * Ensures `teacode` and `tc` executable shims exist in `binDir` so any `bash`
 * command spawned by teacode can invoke `teacode` / `tc` directly on PATH.
 */
export function ensureTeacodeBinShims(binDir: string): string {
  mkdirSync(binDir, { recursive: true });

  const bunExec = process.execPath || "bun";
  const bunPosix = toPosixPath(bunExec);
  const scriptPosix = toPosixPath(CLI_SCRIPT_PATH);

  // Use LF line endings explicitly so Git Bash on Windows executes cleanly
  const shContent = `#!/usr/bin/env bash\nexec "${bunPosix}" run "${scriptPosix}" "$@"\n`;
  const cmdContent = `@echo off\r\n"${bunExec}" run "${CLI_SCRIPT_PATH}" %*\r\n`;

  for (const name of ["teacode", "tc"]) {
    const shPath = join(binDir, name);
    writeFileSync(shPath, shContent, { encoding: "utf8" });
    try {
      chmodSync(shPath, 0o755);
    } catch {
      // chmod may be a no-op on Windows
    }

    if (process.platform === "win32") {
      writeFileSync(join(binDir, `${name}.cmd`), cmdContent, { encoding: "utf8" });
    }
  }

  return binDir;
}
