// DAVE (Discord's end-to-end voice encryption) as @discordjs/voice loads it.
// tsconfig.json maps "@snazzah/davey" here, so the bundled daemon never runs
// davey's own loader, which can't find its native file inside a compiled
// binary. The voice worker sets TEACODE_DAVEY_NODE to the davey .node in the
// opt-in voice runtime folder; from source it falls back to the dev install.
const { existsSync, readdirSync } = require("node:fs");
const { dirname, join } = require("node:path");

function platformName() {
  const arch = process.arch;
  if (process.platform === "win32") return `davey-win32-${arch}-msvc`;
  if (process.platform === "darwin") return `davey-darwin-${arch}`;
  return `davey-linux-${arch}-gnu`;
}

/** The dev install's davey .node: hoisted, or in bun's node_modules/.bun store. */
function devBinding() {
  const name = platformName();
  try {
    return require(`@snazzah/${name}`);
  } catch {}
  for (let dir = __dirname; ; dir = dirname(dir)) {
    const store = join(dir, "node_modules", ".bun");
    if (existsSync(store)) {
      const hit = readdirSync(store).find((d) => d.startsWith(`@snazzah+${name}@`));
      if (hit) {
        const pkg = join(store, hit, "node_modules", "@snazzah", name);
        const file = readdirSync(pkg).find((f) => f.endsWith(".node"));
        if (file) return require(join(pkg, file));
      }
    }
    if (dirname(dir) === dir) break;
  }
  throw new Error("DAVE isn't installed: install voice from Settings");
}

module.exports = process.env.TEACODE_DAVEY_NODE ? require(process.env.TEACODE_DAVEY_NODE) : devBinding();
