import { describe, expect, test } from "bun:test";
import {
  APP_BADGE,
  APP_ICON,
  notificationFor,
  notificationUrl,
  parsePushData,
  sessionOfUrl,
  sessionOnScreen,
  type PushPayload,
} from "../src/lib/push-notification.ts";
import { presenceSnapshot } from "../src/lib/presence.ts";

const payload: PushPayload = {
  title: "Atlas (Research)",
  body: "I've finished the market analysis and generated the following files:",
  fileLines: ["📄 report.pdf", "📊 findings.xlsx"],
  url: "/#session=s1",
  tag: "teacode:s1",
  kind: "handoff",
  sessionId: "s1",
  timestamp: 1_700_000_000_000,
  actions: [
    { id: "open", title: "Open" },
    { id: "reply", title: "Reply" },
  ],
};

describe("notificationFor", () => {
  test("title, body with file lines under it, icons, per-session tag that re-alerts, timestamp", () => {
    const { title, options } = notificationFor(payload, { maxActions: 2 });
    expect(title).toBe("Atlas (Research)");
    expect(options.body).toBe(
      "I've finished the market analysis and generated the following files:\n📄 report.pdf\n📊 findings.xlsx",
    );
    expect(options.icon).toBe(APP_ICON);
    expect(options.badge).toBe(APP_BADGE);
    expect(options.tag).toBe("teacode:s1");
    expect(options.renotify).toBe(true);
    expect(options.timestamp).toBe(1_700_000_000_000);
    expect(options.data).toEqual({ url: "/#session=s1", sessionId: "s1" });
  });

  test("Open where actions are supported; never Reply (no inline reply on the web)", () => {
    expect(notificationFor(payload, { maxActions: 2 }).options.actions).toEqual([{ action: "open", title: "Open" }]);
    expect(notificationFor(payload, { maxActions: 0 }).options.actions).toBeUndefined();
    expect(notificationFor({ ...payload, actions: undefined }, { maxActions: 2 }).options.actions).toBeUndefined();
  });

  test("an older daemon's payload still shows", () => {
    const { title, options } = notificationFor({ title: "Fix", body: "Finished", url: "/#session=a", tag: "finished:a" }, { maxActions: 2 });
    expect(title).toBe("Fix");
    expect(options.body).toBe("Finished");
    expect(options.timestamp).toBeUndefined();
    expect(notificationFor({}, { maxActions: 0 })).toMatchObject({ title: "teacode", options: { body: "Update from teacode" } });
  });

  test("only same-origin paths open; a session id is enough", () => {
    expect(notificationUrl({ url: "https://evil.example/" })).toBe("/");
    expect(notificationUrl({ url: "//evil.example/" })).toBe("/");
    expect(notificationUrl({ sessionId: "@peer/s 1" })).toBe("/#session=%40peer%2Fs%201");
  });

  test("parsePushData: JSON, else text", () => {
    expect(parsePushData({ json: () => ({ title: "x" }), text: () => "" })).toEqual({ title: "x" });
    expect(
      parsePushData({
        json: () => {
          throw new Error("not json");
        },
        text: () => "hello",
      }),
    ).toEqual({ body: "hello" });
    expect(parsePushData(null)).toEqual({});
  });
});

describe("sessionOnScreen", () => {
  test("only a visible window on that very session holds the notification", () => {
    const on = { url: "https://h/#session=s1", visibilityState: "visible" as const };
    expect(sessionOnScreen(payload, [on])).toBe(true);
    expect(sessionOnScreen(payload, [{ ...on, visibilityState: "hidden" }])).toBe(false);
    expect(sessionOnScreen(payload, [{ ...on, url: "https://h/#session=s2" }])).toBe(false);
    expect(sessionOnScreen(payload, [{ ...on, url: "https://h/" }])).toBe(false);
    expect(sessionOnScreen({ ...payload, sessionId: undefined }, [on])).toBe(false);
    expect(sessionOfUrl("https://h/#session=%40peer%2Fs1")).toBe("@peer/s1");
  });
});

describe("presenceSnapshot", () => {
  test("a hidden window shows no session and has no focus", () => {
    expect(presenceSnapshot({ visibilityState: "visible", hasFocus: () => true }, "s1")).toEqual({
      focused: true,
      visible: true,
      sessionId: "s1",
    });
    expect(presenceSnapshot({ visibilityState: "hidden", hasFocus: () => true }, "s1")).toEqual({
      focused: false,
      visible: false,
      sessionId: null,
    });
  });
});
