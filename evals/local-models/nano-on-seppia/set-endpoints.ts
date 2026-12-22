// Adds Mistral Nano to teacode's settings.json and lets it and Qwen4 take turns on the GPU.
import { readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2]!;
const s = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const ps = (script: string) => ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script];
const qwen = s.endpoints.find((e: any) => e.id === "strata");
if (!qwen) throw new Error("no Qwen4 endpoint");
qwen.launch = { shares: "gpu", start: ps("D:\\seppia\\start-seppia-bg.ps1"), stop: ps("D:\\seppia\\stop-seppia.ps1") };
s.endpoints = s.endpoints.filter((e: any) => e.id !== "mistral-nano");
s.endpoints.push({
  id: "mistral-nano",
  name: "Mistral Nano Uncensored",
  baseUrl: "http://127.0.0.1:18453/v1",
  autostart: { kind: "scheduled-task", name: "mistral-nano" },
  launch: { shares: "gpu", start: ps("C:\\seppia-nano\\start-nano-bg.ps1"), stop: ps("C:\\seppia-nano\\stop-nano.ps1") },
  reasoningEfforts: ["high", "low", "max"],
});
s.nicknames = { ...s.nicknames, "mistral-nano/mistral-nano-uncensored": "Mistral Nano Uncensored" };
writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`);
console.log(JSON.stringify({ endpoints: s.endpoints, nicknames: s.nicknames, defaultModel: s.defaultModel }, null, 1));
