import { describe, expect, test } from "bun:test";
import {
  INSTALL_COOKIE,
  MOVED_NOTE_MS,
  browserLaunchUrl,
  installCookie,
  launchIconParam,
  movedRecently,
  parseReinstallFragment,
  readCookie,
  reinstallPageUrl,
  reinstallPlatform,
  shouldOfferReinstall,
} from "../src/lib/reinstall.ts";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const PIXEL = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
const SAMSUNG = "Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36";

describe("reinstall platform", () => {
  test("iPhone, iPad (desktop UA), Android, desktop", () => {
    expect(reinstallPlatform(IPHONE)).toBe("ios");
    expect(reinstallPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5, "MacIntel")).toBe("ios");
    expect(reinstallPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0, "MacIntel")).toBe("other");
    expect(reinstallPlatform(PIXEL)).toBe("android");
    expect(reinstallPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0")).toBe("other");
  });
});

describe("when to offer the reinstall", () => {
  const base = { standalone: true, iconAtOpen: "enamel-black-nickel", current: "riso-teal", installed: "enamel-black-nickel", offeredFor: null };

  test("an installed app whose icon changed this visit away from the installed one", () => {
    expect(shouldOfferReinstall(base)).toBe(true);
  });

  test("never in a browser tab", () => {
    expect(shouldOfferReinstall({ ...base, standalone: false })).toBe(false);
  });

  test("not without a change this visit", () => {
    expect(shouldOfferReinstall({ ...base, iconAtOpen: "riso-teal" })).toBe(false);
    expect(shouldOfferReinstall({ ...base, iconAtOpen: null })).toBe(false);
  });

  test("not when changed back to the installed icon, or when the installed icon is unknown", () => {
    expect(shouldOfferReinstall({ ...base, current: "enamel-black-nickel", iconAtOpen: "riso-teal" })).toBe(false);
    expect(shouldOfferReinstall({ ...base, installed: null })).toBe(false);
  });

  test("once per chosen icon", () => {
    expect(shouldOfferReinstall({ ...base, offeredFor: "riso-teal" })).toBe(false);
    expect(shouldOfferReinstall({ ...base, offeredFor: "glaze-shino" })).toBe(true);
  });
});

describe("the browser page's URL", () => {
  test("the token rides in the fragment, never the query", () => {
    const page = reinstallPageUrl("https://pc.tail1.ts.net/", TOKEN);
    expect(page).toBe(`https://pc.tail1.ts.net/#reinstall=${TOKEN}`);
    expect(new URL(page).search).toBe("");
    expect(parseReinstallFragment(new URL(page).hash)).toBe(TOKEN);
  });

  test("other fragments and malformed tokens are not handoffs", () => {
    expect(parseReinstallFragment("#session=abc")).toBeNull();
    expect(parseReinstallFragment("#reinstall=short")).toBeNull();
    expect(parseReinstallFragment("#reinstall=<script>alert(1)</script>xxxxxxxx")).toBeNull();
    expect(parseReinstallFragment("#reinstall=%E0%A4%A")).toBeNull();
    expect(parseReinstallFragment("")).toBeNull();
  });

  test("iOS opens Safari proper with x-safari-https", () => {
    const page = reinstallPageUrl("https://pc.tail1.ts.net", TOKEN);
    expect(browserLaunchUrl("ios", page)).toBe(`x-safari-https://pc.tail1.ts.net/#reinstall=${TOKEN}`);
    expect(browserLaunchUrl("ios", reinstallPageUrl("http://127.0.0.1:4799", TOKEN))).toBe(
      `x-safari-http://127.0.0.1:4799/#reinstall=${TOKEN}`,
    );
  });

  test("Android aims an intent at the browser that installed the app, fragment before #Intent", () => {
    const page = reinstallPageUrl("https://pc.tail1.ts.net", TOKEN);
    expect(browserLaunchUrl("android", page, PIXEL)).toBe(
      `intent://pc.tail1.ts.net/#reinstall=${TOKEN}#Intent;scheme=https;package=com.android.chrome;end`,
    );
    expect(browserLaunchUrl("android", page, SAMSUNG)).toContain("package=com.sec.android.app.sbrowser;");
  });

  test("anything else gets the plain URL", () => {
    const page = reinstallPageUrl("https://pc.tail1.ts.net", TOKEN);
    expect(browserLaunchUrl("other", page)).toBe(page);
  });
});

describe("the icon an app was installed with", () => {
  test("read from the start URL's ?icon=", () => {
    expect(launchIconParam("?icon=riso-teal")).toBe("riso-teal");
    expect(launchIconParam("?handoff=x&icon=enamel-black-nickel-shape")).toBe("enamel-black-nickel-shape");
    expect(launchIconParam("")).toBeNull();
    expect(launchIconParam("?icon=../../evil")).toBeNull();
  });
});

describe("the install cookie (iOS 17.2+ copies cookies into a new Home Screen app)", () => {
  test("set, read and deleted", () => {
    expect(installCookie(TOKEN, 599.7, true)).toBe(`${INSTALL_COOKIE}=${TOKEN}; Max-Age=599; Path=/; SameSite=Strict; Secure`);
    expect(installCookie(TOKEN, 60, false)).not.toContain("Secure");
    expect(installCookie("", 0, true)).toBe(`${INSTALL_COOKIE}=; Max-Age=0; Path=/; SameSite=Strict; Secure`);
    expect(readCookie(`a=1; ${INSTALL_COOKIE}=${TOKEN}; b=2`, INSTALL_COOKIE)).toBe(TOKEN);
    expect(readCookie("a=1; teacode_installx=nope", INSTALL_COOKIE)).toBeNull();
    expect(readCookie(`${INSTALL_COOKIE}=`, INSTALL_COOKIE)).toBeNull();
  });
});

describe("the old app's note after the move", () => {
  test("only for a couple of days after it opened the browser", () => {
    const now = 10_000_000_000;
    expect(movedRecently(JSON.stringify({ at: now - 60_000, icon: "x" }), now)).toBe(true);
    expect(movedRecently(JSON.stringify({ at: now - MOVED_NOTE_MS, icon: "x" }), now)).toBe(false);
    expect(movedRecently(null, now)).toBe(false);
    expect(movedRecently("not json", now)).toBe(false);
  });
});
