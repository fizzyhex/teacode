// Share-link guests and /files: secrets must stay refused under every other
// name Windows gives a file (NTFS streams, trailing dots and spaces, 8.3
// short names, device names, junctions and hard links), and what is served
// must be the file that was checked.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileLinkPath, fileRefId } from "@teacode/protocol/file-links";
import { looksLikeMedia, serveSessionFile, type SessionFileTranscript } from "../server/web.ts";

let root: string;
let ws: string;
let outside: string;
let daemonHome: string;

const guest = { id: "inv1", kind: "guest" as const, name: "g", level: "view" as const, sessionId: "s1" };
const owner = { id: "owner", kind: "owner" as const, name: "me" };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "teacode-guest-files-")));
  ws = join(root, "ws", "proj");
  outside = join(root, "outside");
  daemonHome = join(root, "home", ".teacode");
  for (const d of [ws, outside, daemonHome, join(ws, ".git")]) mkdirSync(d, { recursive: true });
  const secrets: Record<string, string> = {
    ".env": "SECRET=1",
    id_rsa: "-----BEGIN KEY-----",
    "credentials.json": '{"token":"x"}',
    "server.pem": "PEM",
    ".git-credentials": "https://u:t@host",
    ".envrc": "export T=1",
    "prod.tfstate": "{}",
    "prod.tfstate.backup": "{}",
    ".dev.vars": "T=1",
    "secrets.json": "{}",
    "secrets.yaml": "t: 1",
    ".npmrc": "//r/:_authToken=x",
    ".pypirc": "[pypi]",
    ".netrc": "machine h",
  };
  for (const [name, body] of Object.entries(secrets)) writeFileSync(join(ws, name), body);
  writeFileSync(join(ws, ".git", "config"), "[remote]\nurl = https://u:t@host/r");
  writeFileSync(join(ws, "notes.txt"), "plain notes");
  writeFileSync(join(daemonHome, "tokens.json"), '{"owner":"t"}');
  writeFileSync(join(outside, "secret.txt"), "outside secret");
  writeFileSync(join(ws, "inside-a.txt"), "inside twice");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Ask for `path` (as an agent would link it) as `who`. */
async function get(path: string, who: typeof guest | typeof owner = guest, method = "GET") {
  const link = `file:///${path.replaceAll("\\", "/").split("/").map((s) => encodeURIComponent(s)).join("/").replace(/^([A-Za-z])%3A/, "$1:")}`;
  const named = fileLinkPath(link)!;
  const transcript: SessionFileTranscript = { cwd: ws, sections: [{ content: `[x](${link})` }], messages: [] };
  const res = await serveSessionFile(new Request(`http://x/files/s1/${fileRefId(named)}`, { method }), `/files/s1/${fileRefId(named)}`, {
    source: { transcript: async () => transcript },
    principal: who,
    denyRoots: [daemonHome],
  });
  const body = res.ok ? await res.text() : res.headers.get("X-Teacode-File-Refusal");
  return { status: res.status, body };
}

describe("guests never get a secret under another name", () => {
  const SECRET_BODIES = ["SECRET=1", "BEGIN KEY", "token", "PEM"];

  for (const name of [
    ".env",
    ".env::$DATA",
    ".env:x",
    "ENV~1",
    ".env.",
    ".env ",
    "id_rsa",
    "id_rsa.",
    "id_rsa::$DATA",
    "id_rsa ",
    "id_rsa. . ",
    "credentials.json",
    "credentials.json.",
    "CREDEN~1.JSO",
    "server.pem",
    "server.pem.",
    "server.pem::$DATA",
    "SERVER~1.PEM",
  ]) {
    test(JSON.stringify(name), async () => {
      const r = await get(join(ws, name));
      expect(r.status).toBe(403);
      expect(r.body).toBe("denied-name");
      for (const s of SECRET_BODIES) expect(String(r.body)).not.toContain(s);
    });
  }

  test("the wider list of secret files", async () => {
    for (const name of [
      ".git-credentials",
      ".envrc",
      "prod.tfstate",
      "prod.tfstate.backup",
      ".dev.vars",
      "secrets.json",
      "secrets.yaml",
      ".npmrc",
      ".pypirc",
      ".netrc",
      join(".git", "config"),
      join(".GIT", "CONFIG."),
    ]) {
      const r = await get(join(ws, name));
      expect({ name, status: r.status, body: r.body }).toEqual({ name, status: 403, body: "denied-name" });
    }
  });

  test("device names are refused, never opened", async () => {
    for (const name of ["nul", "CON", "con.txt", "aux.png", "COM1", "LPT1.log"]) {
      const r = await get(join(ws, name));
      expect({ name, status: r.status }).toEqual({ name, status: 403 });
    }
  });

  test("the owner still opens them", async () => {
    const r = await get(join(ws, ".env"), owner);
    expect(r).toEqual({ status: 200, body: "SECRET=1" });
  });

  test("plain files inside the folder are still served, from the file that was checked", async () => {
    expect(await get(join(ws, "notes.txt"))).toEqual({ status: 200, body: "plain notes" });
    const head = await get(join(ws, "notes.txt"), guest, "HEAD");
    expect(head.status).toBe(200);
  });
});

describe("links and junctions", () => {
  test("a junction to the daemon's home or outside is refused", async () => {
    let made = true;
    try {
      symlinkSync(daemonHome, join(ws, "jn"), "junction");
      symlinkSync(outside, join(ws, "jn2"), "junction");
    } catch {
      made = false;
    }
    if (!made) return;
    for (const p of [join(ws, "jn", "tokens.json"), join(ws, "JN", "tokens.json"), join(ws, "jn2", "secret.txt")]) {
      const r = await get(p);
      expect(r.status).toBe(403);
      expect(String(r.body)).not.toContain("owner");
      expect(String(r.body)).not.toContain("outside secret");
    }
  });

  test("a hard link in the folder to a file outside it is refused; one with every name inside is fine", async () => {
    try {
      linkSync(join(outside, "secret.txt"), join(ws, "looks-harmless.txt"));
      linkSync(join(ws, "inside-a.txt"), join(ws, "inside-b.txt"));
    } catch {
      return; // No hard links on this filesystem.
    }
    expect(await get(join(ws, "looks-harmless.txt"))).toEqual({ status: 403, body: "denied-link" });
    // The owner may still open it.
    expect(await get(join(ws, "looks-harmless.txt"), owner)).toEqual({ status: 200, body: "outside secret" });
    const both = await get(join(ws, "inside-b.txt"));
    if (process.platform === "win32") expect(both).toEqual({ status: 200, body: "inside twice" });
    // Elsewhere a file's other names can't be listed, so any hard link is refused.
    else expect(both).toEqual({ status: 403, body: "denied-link" });
  });
});

describe("media from outside the folder is checked by its bytes", () => {
  test("an .mp3 must be MPEG Layer III audio: UTF-16 text doesn't pass", async () => {
    const mp3 = (...bytes: number[]) => looksLikeMedia(".mp3", new Uint8Array(bytes));
    expect(mp3(0x49, 0x44, 0x33, 0x04)).toBe(true); // ID3 tag
    expect(mp3(0xff, 0xfb, 0x90, 0x64)).toBe(true); // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz
    expect(mp3(0xff, 0xf3, 0x48, 0xc4)).toBe(true); // MPEG-2 Layer III
    expect(mp3(0xff, 0xfe, 0x61, 0x00)).toBe(false); // UTF-16LE BOM, then "a"
    expect(mp3(0xff, 0xfe)).toBe(false);
    expect(mp3(0xff, 0xfb, 0xf0, 0x00)).toBe(false); // bad bitrate
    expect(mp3(0xff, 0xfb, 0x9c, 0x00)).toBe(false); // reserved sample rate
    expect(mp3(0xff, 0xeb, 0x90, 0x00)).toBe(false); // reserved version

    const text = join(outside, "secret.mp3");
    writeFileSync(text, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("API_KEY=hunter2", "utf16le")]));
    expect(await get(text)).toEqual({ status: 403, body: "not-media" });
  });
});

describe("only what agents and the owner linked counts", () => {
  async function ask(path: string, messages: SessionFileTranscript["messages"], who: typeof guest | typeof owner = guest) {
    const named = fileLinkPath(path)!;
    const transcript: SessionFileTranscript = { cwd: ws, sections: [{ content: "nothing linked here" }], messages };
    const res = await serveSessionFile(new Request(`http://x/files/s1/${fileRefId(named)}`), `/files/s1/${fileRefId(named)}`, {
      source: { transcript: async () => transcript },
      principal: who,
      denyRoots: [daemonHome],
    });
    return { status: res.status, reason: res.headers.get("X-Teacode-File-Refusal"), body: res.ok ? await res.text() : null };
  }
  const mention = (path: string, kind: "owner" | "guest") => ({ files: [{ path }], author: { kind } });

  test("a guest's own mention doesn't make a path fetchable, and says nothing about it", async () => {
    // Inside the folder or not, there or not: the same answer.
    for (const path of [join(ws, "notes.txt"), join(outside, "secret.txt"), join(ws, "no-such-file.txt"), join(outside, "no-such.txt")]) {
      expect(await ask(path, [mention(path, "guest")])).toEqual({ status: 404, reason: "missing", body: null });
    }
  });

  test("the owner's mentions (and ones from before authors were kept) count", async () => {
    const inside = join(ws, "notes.txt");
    const served = { status: 200, reason: null, body: "plain notes" };
    expect(await ask(inside, [mention(inside, "owner")])).toEqual(served);
    expect(await ask(inside, [{ files: [{ path: inside }] }])).toEqual(served);
    // The owner may open what a guest mentioned.
    expect(await ask(inside, [mention(inside, "guest")], owner)).toEqual(served);
  });
});
