import { describe, expect, test } from "bun:test";
import { renderDiscordMarkdown } from "../src/lib/discord-markdown.ts";
import { basisOf, historyBefore, isStale, parseTurns, proseTag, serializeTurns, type LabTurn, type LabVariant } from "../src/lib/prose-lab.ts";
import { parseHashRoute } from "../src/lib/routing.ts";

function variant(text: string, basis: string, status: LabVariant["status"] = "done"): LabVariant {
  return {
    id: text,
    sessionId: "00000000",
    model: { provider: "mock", id: "m", label: "Mock" },
    prose: { tag: "abcdef", saved: true },
    createdAt: "2026-12-11T10:00:00Z",
    status,
    text,
    tools: [],
    basis,
  };
}

/** A conversation whose answers each fit the one before them. */
function conversation(): LabTurn[] {
  const turns: LabTurn[] = [
    { id: "1", user: "hi", variants: [], selected: 0 },
    { id: "2", user: "how are you", variants: [], selected: 0 },
  ];
  turns[0]!.variants.push(variant("hey!", basisOf(turns, 0)));
  turns[1]!.variants.push(variant("good, you?", basisOf(turns, 1)));
  return turns;
}

describe("the lab conversation", () => {
  test("history: each earlier turn's selected answer; none while one isn't done", () => {
    const turns = conversation();
    expect(historyBefore(turns, 1)).toEqual([{ user: "hi", assistant: "hey!" }]);
    turns[0]!.variants.push(variant("running", "x", "running"));
    turns[0]!.selected = 1;
    expect(historyBefore(turns, 1)).toBeNull();
  });

  test("editing a message makes its answer and the later ones stale; picking the old answer back makes them fit again", () => {
    const turns = conversation();
    expect([isStale(turns, 0), isStale(turns, 1)]).toEqual([false, false]);
    turns[0]!.user = "hello";
    expect([isStale(turns, 0), isStale(turns, 1)]).toEqual([true, true]);
    turns[0]!.user = "hi";
    // A regenerated first answer: the second was written after the old one.
    turns[0]!.variants.push(variant("yo", basisOf(turns, 0)));
    turns[0]!.selected = 1;
    expect([isStale(turns, 0), isStale(turns, 1)]).toEqual([false, true]);
    turns[0]!.selected = 0;
    expect(isStale(turns, 1)).toBe(false);
  });

  test("kept between visits without live state; a run cut off shows as interrupted", () => {
    const turns = conversation();
    turns[1]!.variants.push({ ...variant("half", "x", "running"), tools: [{ id: "t", title: "ls", status: "running" }] });
    const back = parseTurns(serializeTurns(turns));
    expect(back[1]!.variants[1]!.status).toBe("error");
    expect(back[1]!.variants[1]!.tools).toEqual([]);
    expect(back[0]!.variants[0]!.text).toBe("hey!");
    expect(parseTurns("not json")).toEqual([]);
  });

  test("prose tags are short and follow the text", () => {
    expect(proseTag("a")).toMatch(/^[0-9a-f]{6}$/);
    expect(proseTag("a")).toBe(proseTag("a"));
    expect(proseTag("a")).not.toBe(proseTag("b"));
  });

  test("#prose-lab is a route", () => {
    expect(parseHashRoute("#prose-lab")).toEqual({ kind: "prose-lab" });
    expect(parseHashRoute("#/prose-lab")).toEqual({ kind: "prose-lab" });
  });
});

describe("Discord markdown", () => {
  test("-# lines are subtext, not list items", () => {
    const html = renderDiscordMarkdown("hello\n-# small print");
    expect(html).toContain('<div class="dc-subtext">small print</div>');
    expect(html).not.toContain("<li>");
  });

  test("newlines break lines; raw html and unsafe links stay text", () => {
    expect(renderDiscordMarkdown("a\nb")).toContain("a<br>\nb");
    expect(renderDiscordMarkdown("<b>x</b>")).toContain("&lt;b&gt;");
    expect(renderDiscordMarkdown("[x](javascript:alert(1))")).not.toContain("<a");
    expect(renderDiscordMarkdown("[x](https://example.com)")).toContain('href="https://example.com" target="_blank"');
  });

  test("custom emoji show as their name", () => {
    expect(renderDiscordMarkdown("hi <:wave:123456>")).toContain("hi :wave:");
  });
});
