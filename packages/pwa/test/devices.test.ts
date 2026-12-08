import { describe, expect, test } from "bun:test";
import { toCanonical } from "@teacode/protocol/mentions";
import { pillMenu } from "../src/lib/context-menus.ts";
import { deviceHits, deviceLookup, deviceMenuFacts, devicePill, deviceTip, sshCommand, thisDeviceOf } from "../src/lib/devices.ts";
import { displayOf, leadingMentions, pillRanges, splitPills } from "../src/lib/pills.ts";
import type { ModelInfo, PeerInfo } from "../src/lib/protocol.ts";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const SELF = { id: "dev-self", name: "cayd-pc", os: "win32" };
const peer = (over: Partial<PeerInfo>): PeerInfo => ({
  deviceId: "dev-x",
  name: "x",
  tailscale: null,
  teacode: null,
  ssh: null,
  state: "installable",
  sameUser: true,
  ...over,
});
const COI = peer({
  deviceId: "dev-coi",
  name: "coi-sim",
  hostName: "XRSimPC",
  os: "win32",
  state: "offline",
  lastSeen: new Date(NOW - 3 * 3_600_000).toISOString(),
  tailscale: { dnsName: "coi-sim.tail1234.ts.net", ips: [], online: false },
  ssh: { alias: "coi-sim", host: "coi-sim", installable: false },
});
const MAC = peer({
  deviceId: "dev-mac",
  name: "studio-mac",
  os: "darwin",
  state: "linked",
  rttMs: 41.6,
  tailscale: { dnsName: "studio-mac.tail1234.ts.net", ips: [], online: true },
});
const NAS = peer({
  deviceId: "ts-nNAS",
  name: "nas",
  os: "linux",
  state: "installable",
  tailscale: { dnsName: "nas.tail1234.ts.net", ips: [], online: true },
  ssh: { host: "nas.tail1234.ts.net", installable: true },
});
const PEERS = [NAS, COI, MAC];

const OPUS: ModelInfo = {
  id: "opus",
  provider: "claude-code",
  transport: "claude-code",
  displayName: "Opus 5.5",
  agentAlias: "ClaudeCode",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "medium",
  supportsPromptCache: false,
};

describe("device picker rows", () => {
  test("this device first, then linked, offline, then tailnet devices; each with its state", () => {
    const hits = deviceHits(SELF, PEERS, "", NOW);
    expect(hits.map((h) => [h.name, h.online, h.detail])).toEqual([
      ["cayd-pc", true, "This device"],
      ["studio-mac", true, "Linked · 42 ms"],
      ["coi-sim", false, "Offline · 3h ago"],
      ["nas", true, "Tailnet · SSH"],
    ]);
  });

  test("typing filters by name or host name", () => {
    expect(deviceHits(SELF, PEERS, "coi", NOW).map((h) => h.id)).toEqual(["dev-coi"]);
    expect(deviceHits(SELF, PEERS, "xrsim", NOW).map((h) => h.id)).toEqual(["dev-coi"]);
    expect(deviceHits(SELF, PEERS, "zzz", NOW)).toEqual([]);
    // No identity yet: peers only.
    expect(deviceHits(null, PEERS, "", NOW).map((h) => h.id)).toEqual(["dev-mac", "dev-coi", "ts-nNAS"]);
  });

  test("this device from the daemon's identity", () => {
    expect(thisDeviceOf(null, "h")).toBeNull();
    expect(
      thisDeviceOf({ teacode: true, version: "1", protocol: 2, deviceId: "dev-self", deviceName: "", os: "win32", capabilities: [] }, "host"),
    ).toEqual({ id: "dev-self", name: "host", os: "win32" });
  });
});

describe("device pills", () => {
  const labels = deviceLookup(SELF, PEERS);

  test("insert, display and send as a handle", () => {
    expect(devicePill({ id: "dev-coi", name: "coi-sim" })).toEqual({ handle: '@device:"dev-coi"', label: "coi-sim" });
    const canonical = '@device:"dev-coi" disk full? @device:"dev-gone"';
    const d = displayOf(canonical, [], [], labels);
    expect(d.text).toBe("@coi-sim disk full? @dev-gone");
    expect(toCanonical(d.text, d.pills)).toBe(canonical);
    expect(pillRanges(d.text, d.pills, [])).toEqual([
      { start: 0, end: 8, kind: "device" },
      { start: 20, end: 29, kind: "device" },
    ]);
    expect(splitPills('on @device:"dev-self"', [], [])[1]).toMatchObject({ kind: "pill", deviceId: "dev-self", handle: null });
  });

  test("a device pill never picks who answers, even leading; a model after it is only named", () => {
    const d = displayOf('@device:"dev-coi" @model:"claude-code/opus" check it', [OPUS], [], labels);
    expect(leadingMentions(d, [OPUS], {}, () => null)).toEqual([]);
    const after = displayOf('@model:"claude-code/opus" @device:"dev-coi" check it', [OPUS], [], labels);
    expect(leadingMentions(after, [OPUS], {}, () => null).map((m) => m.model)).toEqual(["opus"]);
  });

  test("tooltip, ssh command and menu", () => {
    expect(deviceTip(SELF, PEERS, "dev-self")).toBe("cayd-pc · This device");
    expect(deviceTip(SELF, PEERS, "dev-mac")).toBe("studio-mac · Linked · 42 ms");
    expect(deviceTip(SELF, PEERS, "nope")).toBe("Unknown device");
    expect(sshCommand(COI)).toBe("ssh coi-sim");
    expect(sshCommand(NAS)).toBe("ssh nas.tail1234.ts.net");
    expect(sshCommand(MAC)).toBe("ssh studio-mac.tail1234.ts.net");
    expect(sshCommand(peer({}))).toBeNull();

    const labelsOf = (id: string) =>
      pillMenu({ kind: "device", ...deviceMenuFacts(SELF, PEERS, id) }).flatMap((e) => (e.kind === "item" ? [e.label] : ["—"]));
    expect(labelsOf("dev-coi")).toEqual(["Mention", "Open Devices", "—", "Copy name", "Copy ssh command"]);
    // This device: no ssh command.
    expect(labelsOf("dev-self")).toEqual(["Mention", "Open Devices", "—", "Copy name"]);
    const items = pillMenu({ kind: "device", ...deviceMenuFacts(SELF, PEERS, "dev-coi") });
    expect(items.find((e) => e.kind === "item" && e.label === "Copy ssh command")).toMatchObject({
      action: { type: "copy", text: "ssh coi-sim" },
    });
    expect(items.find((e) => e.kind === "item" && e.label === "Open Devices")).toMatchObject({
      action: { type: "openDevices", deviceId: "dev-coi" },
    });
  });
});
