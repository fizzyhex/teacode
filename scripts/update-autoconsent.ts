// Rebuilds crates/teacode-ui/assets/autoconsent/autoconsent.js, the consent-popup
// script every desktop browser tab runs (DuckDuckGo autoconsent, MPL-2.0).
//
//   bun run scripts/update-autoconsent.ts            # latest npm release
//   bun run scripts/update-autoconsent.ts 18.20.0    # a given version
//
// It packs @duckduckgo/autoconsent from npm (npm checks the tarball's integrity),
// unpacks it in a temp folder, drops assets/autoconsent/entry.ts in next to the
// package's own standalone entry, and bundles that into one minified IIFE. The
// package's LICENSE is copied alongside. Rules are baked in, so bump the version
// now and then (DuckDuckGo publishes most days) and commit the result; record
// the new version in THIRD_PARTY_NOTICES.md.

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO = path.resolve(import.meta.dir, "..");
const OUT_DIR = path.join(REPO, "crates", "teacode-ui", "assets", "autoconsent");
const PKG = "@duckduckgo/autoconsent";

function run(cmd: string[], cwd: string): string {
  const res = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed:\n${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const version = process.argv[2] ?? run([npm, "view", PKG, "version"], REPO);
const work = mkdtempSync(path.join(tmpdir(), "teacode-autoconsent-"));
try {
  const tgz = run([npm, "pack", `${PKG}@${version}`, "--silent"], work).split(/\r?\n/).pop()!;
  // A relative archive path: Git's tar reads "C:\..." as a remote host.
  run(["tar", "-xzf", tgz], work);
  const pkgDir = path.join(work, "package");
  const pkgVersion = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;
  if (pkgVersion !== version) throw new Error(`packed ${pkgVersion}, wanted ${version}`);

  const entry = path.join(pkgDir, "standalone", "teacode.ts");
  copyFileSync(path.join(OUT_DIR, "entry.ts"), entry);
  const built = await Bun.build({ entrypoints: [entry], format: "iife", target: "browser", minify: true });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  const code = await built.outputs[0]!.text();

  mkdirSync(OUT_DIR, { recursive: true });
  const header =
    `/*! ${PKG} ${version} (https://github.com/duckduckgo/autoconsent), MPL-2.0, see LICENSE.\n` +
    ` * Built by scripts/update-autoconsent.ts from assets/autoconsent/entry.ts. Do not edit. */\n`;
  writeFileSync(path.join(OUT_DIR, "autoconsent.js"), header + code);
  copyFileSync(path.join(pkgDir, "LICENSE"), path.join(OUT_DIR, "LICENSE"));
  console.log(`autoconsent ${version}: ${(code.length / 1024).toFixed(0)} KB`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
