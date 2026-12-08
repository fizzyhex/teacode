import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatDeviceHandle, formatModelHandle, type DaemonEvent, type ModelInfo, type PeerInfo } from "@teacode/protocol";
import { devicesInContext } from "../context/active-context.ts";
import { expandModelHandles, sessionTitleFrom } from "../engine/model-handles.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import {
  deviceNoteBody,
  deviceNoteLines,
  osName,
  relativeTime,
  sshCommand,
  type DeviceDirectory,
  type SelfDevice,
} from "../mesh/device-notes.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionStore, type SessionLogEntry } from "../storage/session-store.ts";
import { sleep } from "./support/rpc-client.ts";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const SELF: SelfDevice = {
  deviceId: "dev-self",
  name: "cayd-pc",
  os: "win32",
  osRelease: "10.0.26100",
  hostName: "DESKTOP-7Q2K",
  tailnetName: "cayd-pc.tail1234.ts.net",
};

const COI_ONLINE: PeerInfo = {
  deviceId: "dev-coi",
  name: "coi-sim",
  os: "win32",
  tailscale: { dnsName: "coi-sim.tail1234.ts.net", ips: ["100.64.0.2"], online: true },
  teacode: { version: "0.2.0", protocol: 2, capabilities: ["mesh", "mcp"], url: "https://coi-sim.tail1234.ts.net" },
  ssh: { alias: "coi-sim", host: "coi-sim", installable: true },
  state: "linked",
  rttMs: 38.4,
  sameUser: true,
};
const COI_OFFLINE: PeerInfo = { ...COI_ONLINE, state: "offline", rttMs: undefined, lastSeen: hoursAgo(3) };
const MAC_NO_SSH: PeerInfo = {
  deviceId: "dev-mac",
  name: "studio-mac",
  os: "darwin",
  tailscale: { dnsName: "studio-mac.tail1234.ts.net", ips: [], online: true },
  teacode: { version: "0.2.0", protocol: 2, capabilities: ["mesh"] },
  ssh: null,
  state: "linked",
  sameUser: true,
};
const NAS: PeerInfo = {
  deviceId: "ts-nNAS1",
  name: "nas",
  os: "linux",
  tailscale: { dnsName: "nas.tail1234.ts.net", ips: ["100.64.0.9"], online: true },
  teacode: null,
  ssh: { alias: "nas", host: "nas", installable: true },
  state: "installable",
  sameUser: true,
};
const BOX: PeerInfo = {
  deviceId: "dev-box",
  name: "box",
  os: "linux",
  tailscale: { dnsName: "box.tail1234.ts.net", ips: [], online: true },
  teacode: { version: "0.2.0", protocol: 2, capabilities: ["mesh"], url: "https://box.tail1234.ts.net" },
  ssh: { host: "box.tail1234.ts.net", installable: false },
  state: "linkable",
  sameUser: true,
};
const OLD: PeerInfo = { ...BOX, deviceId: "dev-old", name: "old", teacode: { version: "0.0.9", protocol: 1, capabilities: [] }, state: "incompatible", ssh: null };

function dir(peers: PeerInfo[] = [COI_ONLINE, MAC_NO_SSH, NAS, BOX, OLD]): DeviceDirectory {
  return {
    self: () => SELF,
    peers: () => peers,
    modelCount: (id) => (id === "dev-coi" ? 3 : 0),
    mcpServers: (id) => (id === "dev-coi" ? ["blender", "unity"] : []),
  };
}

function lines(d: DeviceDirectory, id: string, label: string): string {
  return deviceNoteLines({ ...d, self: d.self(), peers: d.peers() }, id, label, NOW).join("\n");
}

describe("device note builder", () => {
  test("this device", () => {
    expect(lines(dir(), "dev-self", "cayd-pc")).toBe(
      "@cayd-pc is this machine (Windows 11, where your shell runs): host DESKTOP-7Q2K, tailnet cayd-pc.tail1234.ts.net.",
    );
    const bare = { ...dir(), self: () => ({ deviceId: "dev-self", name: "box", os: "linux" }) };
    expect(lines(bare, "dev-self", "box")).toBe("@box is this machine (Linux, where your shell runs).");
  });

  test("a linked peer, online: ssh alias, Windows shell, models and MCP servers", () => {
    expect(lines(dir(), "dev-coi", "coi-sim")).toBe(
      [
        "@coi-sim is a linked teacode device: Windows, online (tailnet coi-sim.tail1234.ts.net, 38 ms).",
        "- Shell: `ssh coi-sim` (a Windows shell is usually cmd: chain commands with `&`).",
        '- Its 3 models run here too: `tc delegate --model remote:dev-coi:<provider>/<model> "<prompt>"`.',
        "- Its MCP servers are in `tc mcp list`: blender, unity.",
      ].join("\n"),
    );
  });

  test("a linked peer with no ssh match falls back to its tailnet name, hedged", () => {
    expect(lines(dir(), "dev-mac", "studio-mac")).toBe(
      [
        "@studio-mac is a linked teacode device: macOS, online (tailnet studio-mac.tail1234.ts.net).",
        "- Shell: `ssh studio-mac.tail1234.ts.net`, if it runs an ssh server.",
      ].join("\n"),
    );
  });

  test("an offline peer: last seen, ssh, and asks the user", () => {
    expect(lines(dir([COI_OFFLINE]), "dev-coi", "coi-sim")).toBe(
      [
        "@coi-sim is offline (last seen 3 hours ago): its models and MCP servers are unavailable until it is back.",
        "- It may still answer over ssh with teacode down: `ssh coi-sim` (a Windows shell is usually cmd: chain commands with `&`).",
        "- If you need it, ask the user to wake it or start teacode there.",
      ].join("\n"),
    );
    const noTrace = { ...COI_OFFLINE, ssh: null, tailscale: null, lastSeen: undefined };
    expect(lines(dir([noTrace]), "dev-coi", "coi-sim")).toBe(
      [
        "@coi-sim is offline: its models and MCP servers are unavailable until it is back.",
        "- If you need it, ask the user to wake it or start teacode there.",
      ].join("\n"),
    );
  });

  test("a tailnet device without teacode", () => {
    expect(lines(dir(), "ts-nNAS1", "nas")).toBe(
      [
        "@nas is a tailnet device without teacode: Linux, online (tailnet nas.tail1234.ts.net).",
        "- Shell: `ssh nas`.",
        "- teacode isn't installed there; the user can install it from Devices.",
      ].join("\n"),
    );
  });

  test("a teacode on the tailnet that isn't linked, or can't be", () => {
    expect(lines(dir(), "dev-box", "box")).toBe(
      [
        "@box runs teacode 0.2.0 but isn't linked: Linux, online (tailnet box.tail1234.ts.net).",
        "- Shell: `ssh box.tail1234.ts.net`.",
        "- The user can link it from Devices, to use its models and MCP servers here.",
      ].join("\n"),
    );
    expect(lines(dir(), "dev-old", "old")).toContain("@old runs a teacode 0.0.9 too old or new to link");
    expect(lines(dir(), "dev-old", "old")).toContain("- The user can update it from Devices.");
  });

  test("an unknown or stale id", () => {
    expect(lines(dir(), "dev-gone", "dev-gone")).toBe(
      "@dev-gone: unknown device (not this machine, a linked device or a tailnet device teacode knows).",
    );
  });

  test("several devices make one body", () => {
    const body = deviceNoteBody(
      dir(),
      [
        { deviceId: "dev-self", label: "cayd-pc" },
        { deviceId: "ts-nNAS1", label: "nas" },
      ],
      NOW,
    )!;
    expect(body.split("\n")[0]).toStartWith("@cayd-pc is this machine");
    expect(body).toContain("@nas is a tailnet device without teacode");
    expect(deviceNoteBody(dir(), [], NOW)).toBeNull();
  });

  test("helpers", () => {
    expect(osName("win32", "10.0.19045")).toBe("Windows 10");
    expect(osName("windows")).toBe("Windows");
    expect(osName("darwin")).toBe("macOS");
    expect(osName("plan9")).toBe("plan9");
    expect(osName(undefined)).toBeUndefined();
    expect(relativeTime(new Date(NOW - 20_000).toISOString(), NOW)).toBe("just now");
    expect(relativeTime(new Date(NOW - 60_000).toISOString(), NOW)).toBe("1 minute ago");
    expect(relativeTime(hoursAgo(50), NOW)).toBe("2 days ago");
    expect(relativeTime(undefined, NOW)).toBeNull();
    expect(sshCommand(NAS)).toEqual({ command: "ssh nas", known: true });
    expect(sshCommand(MAC_NO_SSH)).toEqual({ command: "ssh studio-mac.tail1234.ts.net", known: false });
    expect(sshCommand({ ssh: null, tailscale: null })).toBeNull();
  });
});

describe("device handles in the engine's text", () => {
  const find = () => undefined;
  const label = (id: string) => (id === "dev-coi" ? "coi-sim" : id);

  test("read as their label; routing never sees an @alias; listed once", () => {
    const text = `${formatDeviceHandle("dev-coi")} disk full on ${formatDeviceHandle("dev-coi")}?`;
    const out = expandModelHandles(text, find, undefined, label);
    expect(out.labelText).toBe("@coi-sim disk full on @coi-sim?");
    expect(out.agentText).toBe("@coi-sim disk full on @coi-sim?");
    expect(out.routing).toBe("coi-sim disk full on coi-sim?");
    expect(out.devices).toEqual([{ deviceId: "dev-coi", label: "coi-sim" }]);
    expect(out.mentions).toEqual([]);
  });

  test("a model after a leading device isn't leading: the agent reads the whole text", () => {
    const m: ModelInfo = {
      id: "sonnet",
      provider: "claude-code",
      displayName: "Sonnet",
      agentAlias: "ClaudeCode",
      transport: "pi-ai",
      contextWindow: 1000,
      supportsPromptCache: false,
      supportsReasoning: false,
      defaultReasoning: "none",
    };
    const text = `${formatDeviceHandle("dev-coi")} ${formatModelHandle({ provider: m.provider, model: m.id })} check it`;
    const out = expandModelHandles(text, () => m, undefined, label);
    expect(out.agentText).toBe("@coi-sim @Sonnet check it");
    expect(out.routing).toBe("coi-sim @ClaudeCode check it");
  });

  test("session titles keep a leading device", () => {
    expect(sessionTitleFrom(`${formatDeviceHandle("dev-coi")} disk is full`, find, 60, label)).toBe("@coi-sim disk is full");
  });
});

describe("devices in the context window", () => {
  let n = 0;
  const e = (over: Record<string, unknown>): SessionLogEntry =>
    ({ id: `e${++n}`, parentId: null, timestamp: new Date(NOW).toISOString(), ...over }) as SessionLogEntry;
  const user = (text: string, over: Record<string, unknown> = {}) => e({ type: "user", text, mentions: [], ...over });

  test("named since the start, reset by a compaction that cuts the context", () => {
    const a = user(`on ${formatDeviceHandle("dev-coi")}`);
    const b = user("hi");
    const log: SessionLogEntry[] = [a, b];
    expect([...devicesInContext(log)]).toEqual(["dev-coi"]);
    log.push(e({ type: "compaction", summary: "S", compactedUpToId: b.id, compactedCount: 2 }));
    expect(devicesInContext(log).size).toBe(0);
    // A vendor compaction without a summary keeps the context.
    const log2: SessionLogEntry[] = [a, b, e({ type: "compaction", summary: "", compactedUpToId: b.id, compactedCount: 2, source: "vendor" })];
    expect([...devicesInContext(log2)]).toEqual(["dev-coi"]);
  });

  test("unread messages don't count until read", () => {
    const u = user(`on ${formatDeviceHandle("dev-coi")}`, { delivery: "unread" });
    const log: SessionLogEntry[] = [u];
    expect(devicesInContext(log).size).toBe(0);
    log.push(e({ type: "message_state", messageId: u.id, change: "read", agentText: "x" }));
    expect([...devicesInContext(log)]).toEqual(["dev-coi"]);
  });
});

/** Answers at once and records what it read. */
class RecordingAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

const base = { transport: "pi-ai" as const, contextWindow: 200_000, supportsPromptCache: false };
const COPILOT: ModelInfo = {
  ...base,
  id: "default",
  provider: "copilot",
  displayName: "Copilot Default",
  agentAlias: "Copilot",
  supportsReasoning: false,
  defaultReasoning: "none",
};
const CLAUDE_CODE: ModelInfo = {
  ...base,
  id: "sonnet",
  provider: "claude-code",
  displayName: "Sonnet",
  agentAlias: "ClaudeCode",
  supportsReasoning: true,
  defaultReasoning: "medium",
};

describe("device mentions through the engine", () => {
  let root: string;
  let engine: SessionEngine;
  let adapter: RecordingAdapter;
  let sessionId: string;
  let events: DaemonEvent[];

  const lastUser = (req: StreamRequest | undefined): string => {
    const msgs = req?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]!.role === "user") return msgs[i]!.content;
    return "";
  };
  async function send(text: string, needle: string): Promise<StreamRequest> {
    const from = adapter.calls.length;
    await engine.sendMessage({ sessionId, text });
    const deadline = Date.now() + 5_000;
    for (;;) {
      const hit = adapter.calls.slice(from).find((c) => lastUser(c).includes(needle));
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`no call with ${needle}`);
      await sleep(5);
    }
  }
  async function idle(): Promise<void> {
    const deadline = Date.now() + 5_000;
    while ((engine as unknown as { isBusy(key: string): boolean }).isBusy(sessionId)) {
      if (Date.now() > deadline) throw new Error("still busy");
      await sleep(5);
    }
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-devices-"));
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    adapter = new RecordingAdapter();
    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([COPILOT, CLAUDE_CODE].map((m) => [m.provider, adapter] as const)),
    });
    registry.registerModels([COPILOT, CLAUDE_CODE]);
    engine = new SessionEngine({ store, registry });
    engine.setDeviceDirectory(dir());
    events = [];
    engine.onEvent((ev) => events.push(ev));
    sessionId = (await engine.createSession({ cwd: root })).id;
    await send("@Copilot hi", "hi");
    await idle();
  });

  afterEach(async () => {
    await engine.shutdown();
    await sleep(20);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  test("the first mention in a context window gets the note; later ones don't; a compaction resets it", async () => {
    const first = lastUser(await send(`is ${formatDeviceHandle("dev-coi")} up? one`, "up? one"));
    expect(first).toContain("is @coi-sim up? one");
    expect(first).toContain("<note>\n@coi-sim is a linked teacode device");
    await idle();

    const again = lastUser(await send(`and ${formatDeviceHandle("dev-coi")} now? two`, "now? two"));
    expect(again).toContain("and @coi-sim now? two");
    expect(again).not.toContain("linked teacode device");
    await idle();

    // Another device in the same window still gets its own note.
    const nas = lastUser(await send(`copy to ${formatDeviceHandle("ts-nNAS1")} three`, "three"));
    expect(nas).toContain("@nas is a tailnet device without teacode");
    expect(nas).not.toContain("@coi-sim is");
    await idle();

    const log = await engine.store.readLog(sessionId);
    await engine.store.appendLog(sessionId, {
      type: "compaction",
      summary: "The user asked about coi-sim.",
      compactedUpToId: log[log.length - 1]!.id,
      compactedCount: log.length,
    });
    const after = lastUser(await send(`${formatDeviceHandle("dev-coi")} once more four`, "once more four"));
    expect(after).toContain("<note>\n@coi-sim is a linked teacode device");
  });

  test("mention metadata records the devices", async () => {
    await send(`on ${formatDeviceHandle("dev-coi")} and ${formatDeviceHandle("dev-self")} meta`, "meta");
    await idle();
    const entry = (await engine.store.readLog(sessionId)).find((x) => x.type === "user" && x.text.includes("meta"));
    expect(entry && entry.type === "user" ? entry.devices : null).toEqual(["dev-coi", "dev-self"]);
    const ev = events.find(
      (x): x is Extract<DaemonEvent, { type: "user.message" }> => x.type === "user.message" && x.message.text.includes("meta"),
    );
    expect(ev?.message.devices).toEqual(["dev-coi", "dev-self"]);
  });

  test("a device mention never switches, even leading, and a model after it is only named", async () => {
    const call = await send(`${formatDeviceHandle("dev-coi")} restart the build five`, "five");
    expect(`${call.model.provider}/${call.model.id}`).toBe("copilot/default");
    await idle();
    const model = formatModelHandle({ provider: CLAUDE_CODE.provider, model: CLAUDE_CODE.id });
    const named = await send(`${formatDeviceHandle("dev-self")} ${model} look at the logs six`, "logs six");
    expect(`${named.model.provider}/${named.model.id}`).toBe("copilot/default");
    const seen = lastUser(named);
    expect(seen).toContain("@cayd-pc @Sonnet look at the logs six");
    expect(seen).toMatch(/- Sonnet \(Claude Code\): ticket [a-z0-9]+/);
    expect(seen).toContain("@cayd-pc is this machine");
    const meta = await engine.store.loadMeta(sessionId);
    expect(meta?.activeAgents[0]?.agent).toBe("Copilot");
  });
});
