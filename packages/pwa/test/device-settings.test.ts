import { describe, expect, test } from "bun:test";
import { canConfigure, magicKeyLine, meshLayout, searxngSources, usesSearxng, webSearchLine } from "../src/lib/device-settings.ts";
import type { PeerInfo } from "../src/lib/protocol.ts";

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
const COI = peer({ deviceId: "dev-coi", name: "coi-sim", state: "linked", rttMs: 11 });
const MAC = peer({ deviceId: "dev-mac", name: "studio-mac", state: "offline" });
const NAS = peer({ deviceId: "ts-nas", name: "nas", state: "installable" });
const PEERS = [COI, MAC, NAS];

describe("mesh visual", () => {
  test("this device in the centre; only linked devices that answer can be configured", () => {
    const { nodes, edges } = meshLayout(SELF, PEERS, null);
    const centre = nodes.find((n) => n.centre)!;
    expect(centre).toMatchObject({ id: "dev-self", self: true, x: 0.5, y: 0.5 });
    expect(nodes.filter((n) => n.selectable).map((n) => n.id)).toEqual(["dev-self", "dev-coi"]);
    expect(canConfigure(MAC)).toBe(false);
    // Lines are this device's links (live or gone offline); the tailnet floats.
    expect(edges.map((e) => [e.from, e.to])).toEqual([
      ["dev-self", "dev-coi"],
      ["dev-self", "dev-mac"],
    ]);
  });

  test("choosing a linked device pans it to the centre; this device joins the orbit and keeps its lines", () => {
    const before = meshLayout(SELF, PEERS, null);
    const after = meshLayout(SELF, PEERS, "dev-coi");
    expect(after.nodes.find((n) => n.centre)?.id).toBe("dev-coi");
    const self = after.nodes.find((n) => n.self)!;
    expect(self.centre).toBe(false);
    expect(Math.hypot(self.x - 0.5, self.y - 0.5)).toBeGreaterThan(0.2);
    // Same nodes, same lines: only where they sit changed.
    expect(after.nodes.map((n) => n.id).sort()).toEqual(before.nodes.map((n) => n.id).sort());
    expect(after.edges.map((e) => e.to)).toEqual(before.edges.map((e) => e.to));
  });

  test("a chosen device past the sixth still makes it into the visual", () => {
    const many = Array.from({ length: 8 }, (_, i) => peer({ deviceId: `dev-${i}`, name: `p${i}`, state: "linked" }));
    const { nodes } = meshLayout(SELF, many, "dev-7");
    expect(nodes).toHaveLength(7);
    expect(nodes.find((n) => n.centre)?.id).toBe("dev-7");
  });
});

describe("rows", () => {
  test("SearXNG details only for the backends that use it", () => {
    expect([undefined, "auto", "searxng", "donsetch", "none"].map(usesSearxng)).toEqual([true, true, true, false, false]);
    expect(webSearchLine("none")).toBe("Agents can't search the web.");
  });

  test("SearXNG sources: here, any linked device's; over the mesh, its own or this device's", () => {
    const here = searxngSources({ id: SELF.id, name: SELF.name, self: true }, SELF, PEERS, undefined);
    expect(here).toEqual([
      { value: "", label: "This device's URL" },
      { value: "dev-coi", label: "coi-sim's SearXNG" },
    ]);
    const there = searxngSources({ id: "dev-coi", name: "coi-sim", self: false }, SELF, PEERS, "dev-mac");
    expect(there).toEqual([
      { value: "", label: "coi-sim's own URL" },
      { value: "dev-self", label: "cayd-pc's SearXNG" },
      // What it uses now stays listed, even when it isn't a link known from here.
      { value: "dev-mac", label: "studio-mac's SearXNG" },
    ]);
  });

  test("the Openverse key in a line, never the key", () => {
    expect(magicKeyLine(undefined)).toBe("No key: 10 searches a day.");
    expect(magicKeyLine({ enabled: true, hasKey: true, verified: true, licence: "any", hideSensitive: true })).toBe(
      "Openverse key active.",
    );
  });
});
