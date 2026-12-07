import { describe, expect, test } from "bun:test";
import { shouldShowDeliveryTicks } from "../src/lib/delivery.ts";

describe("shouldShowDeliveryTicks", () => {
  test("hidden for messages that started a turn", () => {
    expect(shouldShowDeliveryTicks({})).toBe(false);
    expect(shouldShowDeliveryTicks({ delivery: "read" })).toBe(false);
  });

  test("shown while a message is unread", () => {
    expect(shouldShowDeliveryTicks({ delivery: "unread" })).toBe(true);
  });

  test("shown once a message that waited has been read", () => {
    expect(shouldShowDeliveryTicks({ delivery: "read", readAt: "2026-01-01T10:20:00Z" })).toBe(true);
  });
});
