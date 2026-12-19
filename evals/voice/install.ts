// Install Discord voice's runtime and models into a teacode home, as Settings' Install does.
//   bun evals/voice/install.ts --home <dir> [--asr <id>] [--tts <id>]
import { installVoice, runtimePaths } from "../../packages/daemon/src/discord/voice/runtime.ts";

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const home = arg("home");
if (!home) throw new Error("--home <dir> is required (never your real teacode home)");
let last = "";
await installVoice(home, { asr: arg("asr"), tts: arg("tts") }, (p) => {
  const line = `${p.step} ${Math.round(p.fraction * 100)}%`;
  if (line !== last) console.log((last = line));
});
console.log(JSON.stringify(runtimePaths(home)));
