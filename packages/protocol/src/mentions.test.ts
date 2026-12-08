import { describe, expect, test } from "bun:test";
import {
  deviceLabel,
  formatDeviceHandle,
  mentionedDevices,
  parseDeviceHandle,
  scanDeviceHandles,
  formatAgentHandle,
  formatModelHandle,
  instanceLabel,
  parseAgentHandle,
  scanAgentHandles,
  scanHandles,
  handleLabel,
  insertPill,
  parseModelHandle,
  pillDeleteRange,
  reconcilePills,
  replaceDisplay,
  scanModelHandles,
  snapOutOfPill,
  toCanonical,
  toDisplay,
  type ModelHandle,
} from "./mentions.ts";

describe("model handles", () => {
  test("format and parse round-trip, odd ids included", () => {
    const cases: ModelHandle[] = [
      { provider: "claude-code", model: "opus" },
      { provider: "claude-code", model: "claude-opus-5-5", reasoning: "high" },
      { provider: "remote:dev-coi-sim:ollama", model: "hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M" },
      { provider: "odd/provider", model: 'has "quotes" #hash 100% and space' },
    ];
    for (const h of cases) {
      const text = formatModelHandle(h);
      expect(text.startsWith('@model:"')).toBe(true);
      expect(text.slice(8, -1)).not.toMatch(/["\s]/);
      expect(parseModelHandle(text)).toEqual(h);
      expect(scanModelHandles(`ask ${text} now`).map((t) => t.handle)).toEqual([h]);
    }
    expect(formatModelHandle({ provider: "claude-code", model: "opus" })).toBe('@model:"claude-code/opus"');
    expect(formatModelHandle({ provider: "ollama", model: "qwen3:9b", reasoning: "low" })).toBe('@model:"ollama/qwen3:9b#low"');
  });

  test("legacy @Name text has no handles; malformed handles are ignored", () => {
    expect(scanModelHandles("@ClaudeCode fix it, then @Gemini #2 review")).toEqual([]);
    expect(scanModelHandles('mail@model:"a/b"')).toEqual([]);
    expect(parseModelHandle('@model:"noslash"')).toBeNull();
    expect(parseModelHandle('@model:"a/b#loud"')).toBeNull();
    expect(scanModelHandles('(@model:"a/b")').length).toBe(1);
  });

  test("labels: nickname, display name, device, fallback", () => {
    const models = [
      { provider: "claude-code", id: "opus", displayName: "Opus 5.5" },
      { provider: "claude-code", id: "sonnet", displayName: "Sonnet 5.5", nickname: "Poet" },
      { provider: "remote:d1:ollama", id: "qwen3:9b", displayName: "Qwen 9B", device: { id: "d1", name: "coi-sim" } },
    ];
    expect(handleLabel(models, { provider: "claude-code", model: "opus" })).toBe("Opus 5.5");
    expect(handleLabel(models, { provider: "claude-code", model: "sonnet" })).toBe("Poet");
    expect(handleLabel(models, { provider: "remote:d1:ollama", model: "qwen3:9b" })).toBe("Qwen 9B · coi-sim");
    expect(handleLabel(models, { provider: "gone", model: "hf.co/org/Tiny" })).toBe("Tiny");
  });
});

describe("pills", () => {
  const opus = formatModelHandle({ provider: "claude-code", model: "opus" });
  const qwen = formatModelHandle({ provider: "remote:d1:ollama", model: "qwen3:9b" });
  const label = (h: ModelHandle) => (h.model === "opus" ? "Opus 5.5" : "Qwen 9B · coi-sim");

  test("display and canonical text round-trip", () => {
    const canonical = `${opus} compare with ${qwen}, please`;
    const d = toDisplay(canonical, label);
    expect(d.text).toBe("@Opus 5.5 compare with @Qwen 9B · coi-sim, please");
    expect(d.pills.map((p) => d.text.slice(p.start, p.end))).toEqual(["@Opus 5.5", "@Qwen 9B · coi-sim"]);
    expect(toCanonical(d.text, d.pills)).toBe(canonical);
    expect(toDisplay("@ClaudeCode legacy", label)).toEqual({ text: "@ClaudeCode legacy", pills: [] });
  });

  test("inserting a pill replaces the query and adds a space", () => {
    const r = insertPill({ text: "hey @op", pills: [] }, 4, 7, opus, "Opus 5.5");
    expect(r.text).toBe("hey @Opus 5.5 ");
    expect(r.cursor).toBe(r.text.length);
    expect(toCanonical(r.text, r.pills)).toBe(`hey ${opus} `);
  });

  test("backspace at a pill's end removes it whole; typing inside lands after it", () => {
    const d = toDisplay(`${opus} hi`, label);
    const range = pillDeleteRange(d.pills, 9, false)!;
    expect(range).toEqual({ start: 0, end: 9 });
    const gone = replaceDisplay(d, range.start, range.end, "");
    expect(gone.text).toBe(" hi");
    expect(gone.pills).toEqual([]);

    const typed = replaceDisplay(d, 3, 3, "x");
    expect(typed.text).toBe("@Opus 5.5x hi");
    expect(typed.pills).toHaveLength(1);
    expect(snapOutOfPill(d.pills, 2)).toBe(0);
    expect(snapOutOfPill(d.pills, 7)).toBe(9);
  });

  test("a selection that cuts a pill takes it whole; later pills shift", () => {
    const d = toDisplay(`a ${opus} b ${qwen}`, label);
    const r = replaceDisplay(d, 1, 5, "");
    expect(r.text).toBe("a b @Qwen 9B · coi-sim");
    expect(toCanonical(r.text, r.pills)).toBe(`a b ${qwen}`);
  });

  test("textarea edits are reconciled from the new value", () => {
    const d = toDisplay(`${opus} hi`, label);
    // The browser deleted one character at the pill's end.
    const r = reconcilePills(d, "@Opus 5. hi", 8);
    expect(r.text).toBe(" hi");
    expect(r.pills).toEqual([]);
    // Typing after the pill keeps it.
    const t = reconcilePills(d, "@Opus 5.5 hix", 13);
    expect(t.pills).toHaveLength(1);
    expect(toCanonical(t.text, t.pills)).toBe(`${opus} hix`);
    // Pasting before it shifts it.
    const p = reconcilePills(d, "so @Opus 5.5 hi", 3);
    expect(toCanonical(p.text, p.pills)).toBe(`so ${opus} hi`);
  });
});

describe("instance handles", () => {
  const subs = [
    { id: "bbb", createdAt: "2026-01-02" },
    { id: "aaa", createdAt: "2026-01-01" },
  ];

  test("format, parse and scan", () => {
    expect(formatAgentHandle("a1b2c3")).toBe('@agent:"sub-a1b2c3"');
    expect(parseAgentHandle('@agent:"sub-a1b2c3"')).toBe("a1b2c3");
    expect(parseAgentHandle('@agent:"main"')).toBeNull();
    const text = 'ask @agent:"sub-aaa" and x@agent:"sub-bbb" then (@agent:"sub-bbb")';
    expect(scanAgentHandles(text).map((t) => t.subagentId)).toEqual(["aaa", "bbb"]);
  });

  test("labels number instances by spawn order; display and canonical round-trip with model pills", () => {
    expect(instanceLabel(subs, "aaa")).toBe("Subagent #1");
    expect(instanceLabel(subs, "bbb")).toBe("Subagent #2");
    expect(instanceLabel(subs, "zzz")).toBe("Subagent");
    const canonical = `@agent:"sub-bbb" ask ${formatModelHandle({ provider: "p", model: "m" })}`;
    const d = toDisplay(canonical, () => "M", (id) => instanceLabel(subs, id));
    expect(d.text).toBe("@Subagent #2 ask @M");
    expect(d.pills.map((p) => p.handle)).toEqual(['@agent:"sub-bbb"', '@model:"p/m"']);
    expect(toCanonical(d.text, d.pills)).toBe(canonical);
    expect(scanHandles(canonical).map((t) => t.kind)).toEqual(["agent", "model"]);
  });
});

describe("device handles", () => {
  test("format, parse and scan", () => {
    expect(formatDeviceHandle("dev-a1b2")).toBe('@device:"dev-a1b2"');
    expect(parseDeviceHandle('@device:"dev-a1b2"')).toBe("dev-a1b2");
    expect(parseDeviceHandle('@device:"ts-nAbC123CNTRL"')).toBe("ts-nAbC123CNTRL");
    expect(parseDeviceHandle('@device:"bad id"')).toBeNull();
    expect(parseDeviceHandle('@device:""')).toBeNull();
    expect(parseDeviceHandle('@device:"a/b"')).toBeNull();
    const text = 'on @device:"dev-1" and x@device:"dev-2" then (@device:"dev-3") @device:"dev-1"';
    expect(scanDeviceHandles(text).map((t) => t.deviceId)).toEqual(["dev-1", "dev-3", "dev-1"]);
    expect(mentionedDevices(text)).toEqual(["dev-1", "dev-3"]);
  });

  test("labels and display", () => {
    const devices = [
      { deviceId: "dev-self", name: "cayd-pc" },
      { deviceId: "dev-coi", name: "coi-sim" },
    ];
    expect(deviceLabel(devices, "dev-coi")).toBe("coi-sim");
    expect(deviceLabel(devices, "dev-gone")).toBe("dev-gone");
    const canonical = `@device:"dev-coi" ask ${formatModelHandle({ provider: "p", model: "m" })} about @device:"dev-self"`;
    const d = toDisplay(canonical, () => "M", undefined, (id) => deviceLabel(devices, id));
    expect(d.text).toBe("@coi-sim ask @M about @cayd-pc");
    expect(d.pills.map((p) => p.handle)).toEqual(['@device:"dev-coi"', '@model:"p/m"', '@device:"dev-self"']);
    expect(toCanonical(d.text, d.pills)).toBe(canonical);
    expect(scanHandles(canonical).map((t) => t.kind)).toEqual(["device", "model", "device"]);
    // Without a lookup a device reads as its id.
    expect(toDisplay('@device:"dev-x" hi', () => "M").text).toBe("@dev-x hi");
  });
});
