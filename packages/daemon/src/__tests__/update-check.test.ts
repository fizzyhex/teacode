import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECK_EVERY_MS,
  expectedSha256,
  installedRelease,
  parseRelease,
  runUpdate,
  updateDetector,
} from "../tips/update-check.ts";

const release = (version: string, extra: object = {}) => ({
  tag_name: `v${version}`,
  html_url: `https://github.com/fizzyhex/teacode/releases/tag/v${version}`,
  assets: [
    { name: `teacode-setup-${version}-x64.exe`, browser_download_url: `https://example.test/teacode-setup-${version}-x64.exe` },
    { name: "SHA256SUMS.txt", browser_download_url: "https://example.test/SHA256SUMS.txt" },
  ],
  ...extra,
});

describe("update check", () => {
  test("a release needs its Windows setup and is never a draft or prerelease", () => {
    expect(parseRelease(release("0.0.2"))?.setupName).toBe("teacode-setup-0.0.2-x64.exe");
    expect(parseRelease({ ...release("0.0.2"), assets: [] })).toBeNull();
    expect(parseRelease(release("0.0.2", { draft: true }))).toBeNull();
    expect(parseRelease(release("0.0.2", { prerelease: true }))).toBeNull();
  });

  test("only an installed release asks: install.json beside a compiled daemon", () => {
    const dir = mkdtempSync(join(tmpdir(), "teacode-update-"));
    const exe = join(dir, "teacode-daemon.exe");
    expect(installedRelease(exe, true)).toBeNull();
    writeFileSync(join(dir, "install.json"), JSON.stringify({ channel: "release", version: "0.0.1" }));
    expect(installedRelease(exe, true)).toEqual({ version: "0.0.1" });
    expect(installedRelease(exe, false)).toBeNull();
    writeFileSync(join(dir, "install.json"), JSON.stringify({ channel: "dev", version: "0.0.1" }));
    expect(installedRelease(exe, true)).toBeNull();
  });

  test("the tip shows for a newer version only, and GitHub is asked twice a day at most", async () => {
    let now = 1_000;
    let calls = 0;
    let latest = "0.0.2";
    const detector = updateDetector({
      platform: "win32",
      installed: () => ({ version: "0.0.1" }),
      latest: async () => {
        calls++;
        return parseRelease(release(latest));
      },
      now: () => now,
    });
    const tips = await detector.detect();
    expect(tips.map((t) => t.key)).toEqual(["update:0.0.2"]);
    expect(tips[0]!.action?.label).toBe("Update");
    expect(tips[0]!.run).toMatchObject({ argv: [process.execPath, "update", "0.0.2"] });
    await detector.detect();
    expect(calls).toBe(1);
    latest = "0.0.1";
    now += CHECK_EVERY_MS;
    expect(await detector.detect()).toEqual([]);
    expect(calls).toBe(2);
  });

  test("no tip off Windows or for a dev build", async () => {
    const latest = async () => parseRelease(release("9.9.9"));
    expect(await updateDetector({ platform: "linux", installed: () => ({ version: "0.0.1" }), latest }).detect()).toEqual([]);
    expect(await updateDetector({ platform: "win32", installed: () => null, latest }).detect()).toEqual([]);
  });

  test("checksums are read from SHA256SUMS.txt", () => {
    const sums = `${"a".repeat(64)}  teacode-setup-0.0.2-x64.exe\n${"b".repeat(64)} *install.ps1\n`;
    expect(expectedSha256(sums, "teacode-setup-0.0.2-x64.exe")).toBe("a".repeat(64));
    expect(expectedSha256(sums, "install.ps1")).toBe("b".repeat(64));
    expect(expectedSha256(sums, "other.exe")).toBeNull();
  });

  test("update downloads, verifies and opens the setup under its update name", async () => {
    const body = new TextEncoder().encode("setup bytes");
    const hash = createHash("sha256").update(body).digest("hex");
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("api.github.com")) return Response.json(release("0.0.2"));
      if (u.endsWith(".exe")) return new Response(body);
      if (u.endsWith("SHA256SUMS.txt")) return new Response(`${hash}  teacode-setup-0.0.2-x64.exe\n`);
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const dir = mkdtempSync(join(tmpdir(), "teacode-update-run-"));
    const opened: string[] = [];
    const code = await runUpdate("0.0.2", { fetchImpl, dir, open: (f) => opened.push(f), log: () => {} });
    expect(code).toBe(0);
    expect(opened).toEqual([join(dir, "teacode-update-0.0.2.exe")]);
    expect(readFileSync(opened[0]!, "utf8")).toBe("setup bytes");

    const bad = (async (url: string | URL | Request) =>
      String(url).endsWith("SHA256SUMS.txt") ? new Response(`${"0".repeat(64)}  teacode-setup-0.0.2-x64.exe\n`) : fetchImpl(url)) as typeof fetch;
    const opened2: string[] = [];
    expect(await runUpdate("0.0.2", { fetchImpl: bad, dir, open: (f) => opened2.push(f), log: () => {} })).toBe(1);
    expect(opened2).toEqual([]);
  });
});

