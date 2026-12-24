// The `remotion` command of sandboxed sessions (see ../remotion.ts): the kit's
// own Remotion CLI, run in the project the command was started in. The kit's
// packages are linked into the project's node_modules first, so its files can
// import `remotion`, `react` and the rest without installing anything.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const kit = path.resolve(__dirname, "..");
const kitModules = path.join(kit, "node_modules");
const names = Object.keys(require(path.join(kit, "package.json")).dependencies);
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** The current folder, or one above it that this command set up: never someone else's project further up. */
function projectRoot() {
  const dir = process.cwd();
  if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  for (let up = path.dirname(dir); up !== path.dirname(up); up = path.dirname(up)) {
    if (real(path.join(up, "node_modules", "remotion")) === real(path.join(kitModules, "remotion"))) return up;
  }
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "video", private: true }, null, 2)}\n`);
  return dir;
}

function link(root) {
  const modules = path.join(root, "node_modules");
  // Two Remotions (or Reacts) in one bundle can't see each other's frame or hooks.
  const own = names.filter((n) => {
    const at = real(path.join(modules, n));
    return at !== null && at !== real(path.join(kitModules, n));
  });
  if (own.length > 0) {
    console.error(
      `This project has its own copy of ${own.join(", ")} in node_modules. In the sandbox only teacode's Remotion can render, and the two can't be mixed.\n` +
        `Remove node_modules (and those names from package.json, so npm doesn't put them back), then run this again: teacode's copies are linked in for you.`,
    );
    process.exit(1);
  }
  for (const n of names) {
    const at = path.join(modules, n);
    if (real(at) !== null) continue;
    fs.mkdirSync(path.dirname(at), { recursive: true });
    // A link to an earlier kit that is gone.
    fs.rmSync(at, { force: true });
    fs.symlinkSync(path.join(kitModules, n), at, "junction");
  }
  // `npx remotion` runs this too, rather than asking npm for a package.
  const bin = path.join(modules, ".bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const f of ["remotion", "remotion.cmd"]) fs.copyFileSync(path.join(__dirname, f), path.join(bin, f));
}

const root = projectRoot();
link(root);
const cli = path.join(kitModules, "@remotion", "cli", "remotion-cli.js");
process.argv[1] = cli;
require(cli);
