// Adds Mistral Nano on Strata to teacode's model servers, through teacode itself (no restart), and with --default makes
// it the model new sessions, the Discord bot and its guests get. The Nanos on Seppia and Qwen4 stay as they are.
// --back undoes the default. Run it with node on the machine itself: the token and settings stay there.
const fs = require("fs"), os = require("os");
const dir = `${os.homedir()}/.teacode/`, file = `${dir}settings.json`;
const REF = "mistral-nano-strata/mistral-nano-strata", OLD = "mistral-nano/mistral-nano-uncensored";
const token = fs.readFileSync(`${dir}daemon-token`, "utf8").trim();
const load = () => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const settings = load();
const backup = `${file}.bak-strata-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
fs.writeFileSync(backup, fs.readFileSync(file), { flag: "wx" });
const ps = (script) => ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script];
const nano = {
  id: "mistral-nano-strata",
  name: "Mistral Nano Strata",
  baseUrl: "http://127.0.0.1:18455/v1",
  launch: { shares: "gpu", start: ps("C:\\strata-nano\\start-strata-nano-bg.ps1"), stop: ps("C:\\strata-nano\\stop-strata-nano.ps1") },
  reasoningEfforts: ["high", "low", "max"],
};
const endpoints = [...settings.endpoints.filter((e) => e.id !== nano.id), nano];
const pick = process.argv.includes("--default") ? REF : process.argv.includes("--back") ? OLD : undefined;
if (pick) {
  // The new stamp takes every session back to the default (daemon: SessionStore.picksSince).
  if (settings.defaultModel !== pick) settings.defaultModelSince = new Date().toISOString();
  settings.defaultModel = pick;
  const guests = settings.discord?.guestModels;
  if (guests) settings.discord.guestModels = [pick, ...guests.filter((m) => m !== pick)];
  if (settings.voice?.model === (pick === REF ? OLD : REF)) settings.voice.model = pick;
}
// teacode takes start commands only from the file, never from a client: write them, then have it read its servers again.
settings.endpoints = endpoints;
fs.writeFileSync(`${file}.new`, `${JSON.stringify(settings, null, 2)}\n`);
fs.renameSync(`${file}.new`, file);
const ws = new WebSocket("ws://127.0.0.1:4789/ws");
const waiting = new Map();
let n = 0;
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data));
  waiting.get(m.id)?.(m);
  waiting.delete(m.id);
};
const call = (method, params = {}) =>
  new Promise((done, fail) => {
    const id = ++n;
    waiting.set(id, (m) => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : done(m.result)));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
setTimeout(() => { console.log("timeout"); process.exit(1); }, 40000);
ws.onopen = async () => {
  try {
    await call("auth.hello", { token, client: { name: "Nano setup", kind: "cli" } });
    await call("settings.set", { endpoints });
    await call("models.setNickname", { provider: nano.id, model: nano.id, nickname: nano.name });
    const after = load();
    console.log(JSON.stringify(after.endpoints.map((e) => [e.id, e.baseUrl, !!e.launch, e.launch?.shares])));
    console.log("default", after.defaultModel, "guests", JSON.stringify(after.discord?.guestModels), "backup", backup);
    await new Promise((r) => setTimeout(r, 3000));
    const list = await call("models.list", {});
    console.log((list.models ?? list).filter((m) => /nano|strata/.test(m.provider)).map((m) => `${m.provider} | ${m.displayName} | ${m.serverState ?? "up"} | ${m.contextWindow}`).join("\n"));
  } catch (e) { console.log(String(e)); }
  process.exit(0);
};
