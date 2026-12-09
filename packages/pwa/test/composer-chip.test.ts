import { describe, expect, test } from "bun:test";
import { composerRowOpen, keyboardWentDown, modelFamily } from "../src/lib/composer-chip.ts";

describe("the settings sheet's title", () => {
  test("names the model's family", () => {
    expect(modelFamily({ id: "claude-opus-5-5", displayName: "Opus 5.5", provider: "anthropic" })).toBe("Claude");
    expect(modelFamily({ id: "gpt-5.5", displayName: "GPT-5.5", provider: "openai" })).toBe("GPT");
    expect(modelFamily({ id: "qwen3.8-27b", displayName: "Qwen 27B", provider: "local" })).toBe("Qwen");
    expect(modelFamily({ id: "gemini-3-pro", displayName: "Gemini 3 Pro", provider: "google" })).toBe("Gemini");
  });

  test("a vendor agent's alias rows keep their agent's family", () => {
    expect(modelFamily({ id: "default", displayName: "Default", provider: "claude-code" })).toBe("Claude");
    expect(modelFamily({ id: "default", displayName: "Default", provider: "codex" })).toBe("GPT");
  });

  test("falls back to the provider's name", () => {
    expect(modelFamily({ id: "default", displayName: "Default", provider: "opencode" })).toBe("OpenCode");
  });
});

describe("the composer row at rest", () => {
  const rest = { focused: false, hasDraft: false, modelPicked: false, menuOpen: false };

  test("folds when unfocused and empty", () => {
    expect(composerRowOpen(rest)).toBe(false);
  });

  test("opens on focus", () => {
    expect(composerRowOpen({ ...rest, focused: true })).toBe(true);
  });

  test("a draft keeps it open after the keyboard goes", () => {
    expect(composerRowOpen({ ...rest, hasDraft: true })).toBe(true);
  });

  test("a model picked for the next message stays in sight", () => {
    expect(composerRowOpen({ ...rest, modelPicked: true })).toBe(true);
  });

  test("an open sheet or menu keeps it open", () => {
    expect(composerRowOpen({ ...rest, menuOpen: true })).toBe(true);
  });
});

describe("keyboard dismissal", () => {
  test("the viewport growing back by a keyboard's height", () => {
    expect(keyboardWentDown({ w: 390, h: 480 }, { w: 390, h: 780 })).toBe(true);
  });

  test("not a small resize or a rotation", () => {
    expect(keyboardWentDown({ w: 390, h: 760 }, { w: 390, h: 790 })).toBe(false);
    expect(keyboardWentDown({ w: 844, h: 300 }, { w: 390, h: 780 })).toBe(false);
  });
});
