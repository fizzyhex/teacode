// Adds both Mistral Nanos to teacode's settings.json and lets them and Qwen4 take turns on the GPU.
import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2]!;
const s = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const ps = (script: string) => ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script];
const qwen = s.endpoints.find((e: any) => e.id === "strata");
if (!qwen) throw new Error("no Qwen4 endpoint");
qwen.launch = { shares: "gpu", start: ps("D:\\seppia\\start-seppia-bg.ps1"), stop: ps("D:\\seppia\\stop-seppia.ps1") };
// Each has its own port, so teacode can tell which one is up.
const nanos = [
  { id: "mistral-nano", script: "uncensored", model: "mistral-nano-uncensored", name: "Mistral Nano Uncensored", port: 18453 },
  { id: "mistral-nano-original", script: "original", model: "mistral-nano-original", name: "Mistral Nano Original", port: 18454 },
];
s.endpoints = s.endpoints.filter((e: any) => !nanos.some((n) => n.id === e.id));
for (const n of nanos) {
  s.endpoints.push({
    id: n.id,
    name: n.name,
    baseUrl: `http://127.0.0.1:${n.port}/v1`,
    autostart: { kind: "scheduled-task", name: n.id },
    launch: {
      shares: "gpu",
      start: [...ps("C:\\seppia-nano\\start-nano-bg.ps1"), "-Name", n.script],
      stop: [...ps("C:\\seppia-nano\\stop-nano.ps1"), "-Name", n.script],
    },
    reasoningEfforts: ["high", "low", "max"],
  });
  s.nicknames = { ...s.nicknames, [`${n.id}/${n.model}`]: n.name };
}
writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`);
console.log(JSON.stringify({ endpoints: s.endpoints, nicknames: s.nicknames, defaultModel: s.defaultModel }, null, 1));
