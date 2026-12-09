import { describe, expect, test } from "bun:test";
import {
  BROWSER_HANDOFF_TTL_MS,
  HANDOFF_MAX_FAILURES,
  HANDOFF_TTL_MS,
  HandoffManager,
} from "../auth/handoff.ts";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("HandoffManager", () => {
  test("a browser handoff lasts 5 minutes, an install handoff 10", () => {
    const c = clock();
    const m = new HandoffManager(c.now);
    const browser = m.create({ deviceId: "dev-1", purpose: "browser" });
    const install = m.create({ deviceId: "dev-1" });
    expect(browser.expiresAt - c.now()).toBe(BROWSER_HANDOFF_TTL_MS);
    expect(install.expiresAt - c.now()).toBe(HANDOFF_TTL_MS);

    c.advance(BROWSER_HANDOFF_TTL_MS);
    expect(m.redeem(browser.token, "r").status).toBe("invalid");
    const ok = m.redeem(install.token, "r");
    expect(ok).toEqual({ status: "ok", purpose: "install", deviceId: "dev-1", deviceName: undefined });
  });

  test("single use, and says which purpose it was minted for", () => {
    const m = new HandoffManager();
    const { token } = m.create({ deviceId: "dev-1", deviceName: "iPhone", purpose: "browser" });
    expect(m.redeem(token, "r")).toEqual({ status: "ok", purpose: "browser", deviceId: "dev-1", deviceName: "iPhone" });
    expect(m.redeem(token, "r").status).toBe("invalid");
  });

  test("a new token replaces the device's pending one of the same purpose only", () => {
    const m = new HandoffManager();
    const install = m.create({ deviceId: "dev-1" });
    const first = m.create({ deviceId: "dev-1", purpose: "browser" });
    const second = m.create({ deviceId: "dev-1", purpose: "browser" });
    expect(m.redeem(first.token, "r").status).toBe("invalid");
    expect(m.redeem(second.token, "r").status).toBe("ok");
    expect(m.redeem(install.token, "r").status).toBe("ok");
  });

  test("only install tokens are reflected into pages", () => {
    const m = new HandoffManager();
    const browser = m.create({ deviceId: "dev-1", purpose: "browser" });
    const install = m.create({ deviceId: "dev-1" });
    expect(m.isActive(browser.token)).toBe(false);
    expect(m.isActive(install.token)).toBe(true);
  });

  test("revoking a device drops both kinds", () => {
    const m = new HandoffManager();
    const browser = m.create({ deviceId: "dev-1", purpose: "browser" });
    const install = m.create({ deviceId: "dev-1" });
    m.revokeForDevice("dev-1");
    expect(m.redeem(browser.token, "r").status).toBe("invalid");
    expect(m.redeem(install.token, "r").status).toBe("invalid");
  });

  test("wrong guesses are rate-limited per address", () => {
    const m = new HandoffManager();
    const { token } = m.create({ deviceId: "dev-1", purpose: "browser" });
    for (let i = 0; i < HANDOFF_MAX_FAILURES; i++) {
      expect(m.redeem(`wrong-guess-number-${i}-xxxxxxxx`, "evil").status).toBe("invalid");
    }
    expect(m.redeem(token, "evil").status).toBe("rateLimited");
    // Someone else may still redeem it.
    expect(m.redeem(token, "phone").status).toBe("ok");
  });
});
