import { describe, expect, test } from "bun:test";
import { UsageTracker, agyUsage, claudeUsage, codexUsage, type UsageReading } from "../providers/usage.ts";

const window = (usedPercent: number): UsageReading => ({ windows: [{ id: "w", label: "Weekly", usedPercent }], facts: [] });

describe("usage readings", () => {
  test("Claude: plan windows, a model's own week, and nothing for an API key", () => {
    const res = {
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: { utilization: 9, utilization_precise: 8.8, resets_at: "2026-12-27T05:00:00+00:00" },
        model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-12-27T05:00:00+00:00" }],
        seven_day_breakdown: { rows: [{ key: "claude_code", display_name: "Claude Code", percent_of_limit: 9 }, { key: "chat", display_name: "Chats", percent_of_limit: 0 }] },
        extra_usage: { is_enabled: false },
      },
    };
    expect(claudeUsage(res)).toEqual({
      plan: "Max",
      windows: [
        { id: "seven_day", label: "Weekly", usedPercent: 8.8, resetsAt: "2026-12-27T05:00:00.000Z" },
        { id: "model:Fable", label: "Weekly · Fable", usedPercent: 0, resetsAt: "2026-12-27T05:00:00.000Z" },
      ],
      facts: [],
    });
    expect(claudeUsage({ rate_limits_available: false, rate_limits: null })).toBeNull();
  });

  test("Codex: windows, credits, and resets with the soonest to expire first", () => {
    const main = {
      limitId: "codex",
      primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: 1797905371 },
      secondary: { usedPercent: 13, windowDurationMins: 10080, resetsAt: 1798322470 },
      credits: { hasCredits: true, unlimited: false, balance: "12.50" },
      planType: "plus",
    };
    const got = codexUsage({
      rateLimits: main,
      rateLimitsByLimitId: { codex: main, spark: { limitId: "spark", limitName: "Spark", primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: null } } },
      rateLimitResetCredits: {
        availableCount: 3,
        credits: [
          { id: "never", status: "available", expiresAt: null },
          { id: "used", status: "redeemed", expiresAt: 1 },
          { id: "soon", status: "available", expiresAt: 1798000000, title: "Reset" },
        ],
      },
    })!;
    expect(got.windows.map((w) => [w.group, w.label, w.usedPercent])).toEqual([[undefined, "5-hour", 4], [undefined, "Weekly", 13], ["Spark", "5-hour", 50]]);
    expect(got.plan).toBe("Plus");
    expect(got.facts).toEqual([{ label: "Credits", value: "12.50" }]);
    expect(got.resets?.available).toBe(3);
    expect(got.resets?.credits.map((c) => c.id)).toEqual(["soon", "never"]);
  });

  test("Antigravity: used is what isn't left, and the epoch is no reset time", () => {
    const got = agyUsage({
      command: { data: { groups: [
        { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.1258, reset_time: "2026-12-24T01:41:29Z" }] },
        { name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
      ] } },
    });
    expect(got?.windows).toEqual([
      { id: "gemini-weekly", label: "Weekly", group: "Gemini models", usedPercent: 87.4, resetsAt: "2026-12-24T01:41:29.000Z" },
      { id: "3p-5h", label: "5-hour", group: "Claude and GPT models", usedPercent: 0, resetsAt: undefined },
    ]);
    expect(agyUsage({})).toBeNull();
  });
});

describe("usage tracker", () => {
  test("a failed read keeps the last answer; maxAge skips fresh ones", async () => {
    let reads = 0;
    let fail = false;
    const t = new UsageTracker(() => ({ read: async () => { reads++; if (fail) throw new Error("offline"); return window(reads); } }), ["a"], () => {});
    expect((await t.refresh())[0]?.windows[0]?.usedPercent).toBe(1);
    await t.refresh(60_000);
    expect(reads).toBe(1);
    fail = true;
    expect((await t.refresh())[0]?.windows[0]?.usedPercent).toBe(1);
    expect(reads).toBe(2);
  });

  test("turns in a burst share one read", async () => {
    let reads = 0;
    const t = new UsageTracker(() => ({ read: async () => window(++reads) }), ["a"], () => {}, 40);
    for (let i = 0; i < 5; i++) t.touch("a");
    t.touch("unknown");
    await Bun.sleep(15);
    t.touch("a");
    t.touch("a");
    expect(reads).toBe(1);
    await Bun.sleep(80);
    expect(reads).toBe(2);
    t.stop();
  });

  test("using a reset passes the key and credit, then reads fresh numbers", async () => {
    const calls: unknown[] = [];
    let used = 90;
    const t = new UsageTracker(
      () => ({ read: async () => window(used), consumeReset: async (key, credit) => { calls.push([key, credit]); used = 0; return "reset"; } }),
      ["a"],
      () => {},
    );
    await t.refresh();
    const res = await t.consumeReset("a", "key-12345", "credit");
    expect(calls).toEqual([["key-12345", "credit"]]);
    expect(res.outcome).toBe("reset");
    expect(res.usage[0]?.windows[0]?.usedPercent).toBe(0);
    const none = new UsageTracker(() => ({ read: async () => null }), ["a"], () => {});
    expect(none.consumeReset("a", "key-12345")).rejects.toThrow("no usage resets");
  });
});
