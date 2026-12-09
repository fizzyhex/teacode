#!/usr/bin/env bun
/**
 * `bun run scripts/smoke-setup.ts <teacode-setup.exe>`
 *
 * Installs the setup silently into a scratch sandbox (TEACODE_INSTALL_SANDBOX, scratch
 * TEACODE_HOME: no real Start menu, registry or PATH is touched), checks the files, the
 * shortcut and the version, then uninstalls it and checks it is gone. Exits non-zero on
 * the first problem. CI runs it on the release build.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sandboxTestScript } from "./migrate-to-release.ts";
import { releaseVersion } from "./release.ts";

const setup = process.argv[2];
if (!setup) {
  console.error("usage: bun run scripts/smoke-setup.ts <teacode-setup.exe>");
  process.exit(2);
}
const root = path.join(mkdtempSync(path.join(tmpdir(), "teacode-smoke-setup-")), "box");
const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", sandboxTestScript(path.resolve(setup), root)], {
  encoding: "utf8",
  timeout: 10 * 60_000,
});
const out = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
for (const line of out) console.log(`[smoke-setup] ${line}`);
const version = releaseVersion();
const want = [
  "install 0",
  "file teacode-ui.exe True",
  "file teacode-daemon.exe True",
  "file pwa\\index.html True",
  "file bin\\tc.cmd True",
  "file install.json True",
  "lnk True",
  "uninstall 0 gone=True",
];
const missing = want.filter((w) => !out.includes(w));
if (!out.some((l) => l.startsWith(`version ${version}`))) missing.push(`version ${version}`);
if (res.status !== 0 || missing.length) {
  console.error(`[smoke-setup] FAIL: ${missing.join("; ") || `exit ${res.status}`}\n${res.stderr}`);
  process.exit(1);
}
console.log("[smoke-setup] ok");
