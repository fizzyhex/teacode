import { describe, expect, test } from "bun:test";
import { bypassesServiceWorker } from "../src/lib/sw-bypass.ts";

describe("service worker bypass", () => {
  test("per-user and live requests are never cached", () => {
    for (const path of ["/ws", "/health", "/media/s1/x.png", "/files/s1/0123456789abcdef0123456789abcdef", "/api/tool-event"]) {
      expect(bypassesServiceWorker(path)).toBe(true);
    }
    expect(bypassesServiceWorker("/manifest.webmanifest", "?t=1")).toBe(true);
  });

  test("the app shell still is", () => {
    for (const path of ["/", "/index.html", "/assets/app.js", "/icons/192.png", "/manifest.webmanifest", "/filesystem"]) {
      expect(bypassesServiceWorker(path)).toBe(false);
    }
  });
});
