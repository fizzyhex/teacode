import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import {
  APP_ICON_GROUPS,
  APP_ICON_VARIANTS,
  RpcErrorCodes,
  appIconHasForm,
  appIconId,
  appIconIsTransparent,
  type ModelInfo,
} from "@teacode/protocol";
import { fileLinkPath, fileRefId } from "@teacode/protocol/file-links";
import { SessionStore } from "../storage/session-store.ts";
import { getSessionChatDir, getSessionTmpDir } from "../storage/paths.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { CONTENT_SECURITY_POLICY, safeSegments, transcriptFilePaths } from "../server/web.ts";
import { TestClient, rpcErrorCode } from "./support/rpc-client.ts";

const MODEL: ModelInfo = {
  id: "claude-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Claude Test",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

const instantAdapter: ModelProviderAdapter = {
  async *stream(): AsyncIterable<StreamChunk> {
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  },
};

let root: string;
let pwaDir: string;
let store: SessionStore;
let engine: SessionEngine;
let server: DaemonRpcServer;
let base: string;
let url: string;

function startServer(pwa: string | null) {
  server = new DaemonRpcServer(engine, {
    home: join(root, "home"),
    port: 0,
    hostname: "127.0.0.1",
    sweepIntervalMs: 60_000,
    tailscale: null,
    pwa,
  });
  const started = server.start();
  base = `http://127.0.0.1:${started.port}`;
  url = started.url;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-web-"));
  pwaDir = join(root, "pwa-dist");
  await mkdir(join(pwaDir, "assets"), { recursive: true });
  await writeFile(
    join(pwaDir, "index.html"),
    '<!doctype html><title>teacode</title><link rel="manifest" href="/manifest.webmanifest" />',
  );
  await writeFile(
    join(pwaDir, "manifest.webmanifest"),
    JSON.stringify({ name: "teacode", start_url: "/", scope: "/", display: "standalone" }),
  );
  await writeFile(join(pwaDir, "sw.js"), "self.addEventListener('push', () => {});");
  await writeFile(join(pwaDir, "assets", "index-a1b2c3d4e5.js"), "console.log(1)");
  await writeFile(join(root, "secret.txt"), "top secret");
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", instantAdapter]]) });
  registry.registerModels([MODEL]);
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  engine = new SessionEngine({ store, registry });
  startServer(pwaDir);
});

afterEach(async () => {
  await server.stop();
  await engine.shutdown();
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

function expectSecurityHeaders(res: Response) {
  expect(res.headers.get("content-security-policy")).toStartWith(CONTENT_SECURITY_POLICY);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
}

describe("security headers", () => {
  test("on every response: app, health, forbidden, api, media, not found", async () => {
    const responses = [
      await fetch(`${base}/`),
      await fetch(`${base}/health`),
      await fetch(`${base}/`, { headers: { Origin: "https://evil.example" } }),
      await fetch(`${base}/api/notify`, { method: "POST", body: "{}" }),
      await fetch(`${base}/media/s1/x.png`),
      await fetch(`${base}/nope`),
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 200, 403, 401, 401, 404]);
    for (const r of responses) expectSecurityHeaders(r);
    const csp = responses[0]!.headers.get("content-security-policy")!;
    expect(csp).toBe(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
  });
});

describe("phone app", () => {
  test("serves the built PWA at / with sensible caching", async () => {
    const index = await fetch(`${base}/`);
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(await index.text()).toContain("<title>teacode</title>");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    const sw = await fetch(`${base}/sw.js`);
    expect(sw.status).toBe(200);
    expect(sw.headers.get("content-type")).toContain("javascript");
    const hashed = await fetch(`${base}/assets/index-a1b2c3d4e5.js`);
    expect(hashed.headers.get("cache-control")).toContain("immutable");
  });

  test("nothing outside the dist dir", async () => {
    for (const path of ["/..%2Fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%5C..%5Csecret.txt", "/C:%5Cwindows"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(404);
    }
    expect((await fetch(`${base}/`, { method: "POST", body: "x" })).status).toBe(404);
  });

  test("when nothing is built, / says how to build it", async () => {
    await server.stop();
    startServer(null);
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("bun run build:pwa");
    expectSecurityHeaders(res);
    expect((await fetch(`${base}/sw.js`)).status).toBe(404);
  });

  test("WebSocket on /ws and on /", async () => {
    for (const path of ["/ws", "/"]) {
      const c = await TestClient.connect(`${url}${path}`, server.access.getOwnerToken());
      expect(Array.isArray(await c.call("session.list"))).toBe(true);
      c.close();
    }
  });
});

describe("authenticated media", () => {
  async function setup() {
    const a = await engine.createSession({ title: "A" });
    const b = await engine.createSession({ title: "B" });
    const chatDir = getSessionChatDir(store.paths, a.id);
    await mkdir(join(chatDir, "media"), { recursive: true });
    await writeFile(join(chatDir, "media", "pic one.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(chatDir, "page.html"), "<script>alert(1)</script>");
    await writeFile(join(chatDir, "media", "x.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const tmpDir = getSessionTmpDir(store.paths, a.id);
    await mkdir(tmpDir, { recursive: true });
    await writeFile(join(tmpDir, "shot.jpg"), "jpg");
    await mkdir(getSessionChatDir(store.paths, b.id), { recursive: true });
    await writeFile(join(getSessionChatDir(store.paths, b.id), "b.png"), "b");
    const { token: guestA } = server.access.addInvite({ sessionId: a.id, level: "view" });
    return { a, b, chatDir, guestA };
  }

  const get = (path: string, token?: string) =>
    fetch(`${base}${path}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});

  test("owner reads files from the session's chat and tmp dirs, privately, with the right type", async () => {
    const { a } = await setup();
    const owner = server.access.getOwnerToken();
    const res = await get(`/media/${a.id}/media/pic%20one.png`, owner);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private");
    expectSecurityHeaders(res);
    expect(res.headers.get("content-security-policy")).toEndWith("; sandbox");
    expect((await get(`/media/${a.id}/shot.jpg`, owner)).headers.get("content-type")).toBe("image/jpeg");
    // Pages are never served at all; SVG (which can run script) only as text.
    expect((await get(`/media/${a.id}/page.html`, owner)).status).toBe(404);
    const svg = await get(`/media/${a.id}/media/x.svg`, owner);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toStartWith("text/plain");
  });

  test("only media: never the session's own records, logs, or files outside the media folders", async () => {
    const { a, chatDir } = await setup();
    const owner = server.access.getOwnerToken();
    const tmpDir = getSessionTmpDir(store.paths, a.id);
    await writeFile(join(chatDir, "meta.json"), "{}");
    await writeFile(join(chatDir, "session.jsonl"), "{}");
    await writeFile(join(chatDir, "schedule.json"), "{}");
    await writeFile(join(chatDir, "pic.png"), "png outside media/");
    await writeFile(join(tmpDir, "tc-1.log"), "tool output");
    await writeFile(join(chatDir, "media", "notes.txt"), "not media");
    await mkdir(join(chatDir, "sub-abc", "media"), { recursive: true });
    await writeFile(join(chatDir, "sub-abc", "media", "s.png"), "png");
    await mkdir(join(tmpDir, "sub-abc"), { recursive: true });
    await writeFile(join(tmpDir, "sub-abc", "cap.png"), "png");
    for (const path of ["meta.json", "session.jsonl", "schedule.json", "pic.png", "tc-1.log", "media/notes.txt"]) {
      expect((await get(`/media/${a.id}/${path}`, owner)).status).toBe(404);
    }
    // Subagents' uploads and captures still work.
    expect((await get(`/media/${a.id}/sub-abc/media/s.png`, owner)).status).toBe(200);
    expect((await get(`/media/${a.id}/sub-abc/cap.png`, owner)).status).toBe(200);
  });

  test("requires a valid token; agents' callback token is not one", async () => {
    const { a } = await setup();
    expect((await get(`/media/${a.id}/media/pic%20one.png`)).status).toBe(401);
    expect((await get(`/media/${a.id}/media/pic%20one.png`, "nope")).status).toBe(401);
    expect((await get(`/media/${a.id}/media/pic%20one.png`, server.agentToken)).status).toBe(401);
  });

  test("guests only see their own session", async () => {
    const { a, b, guestA } = await setup();
    expect((await get(`/media/${a.id}/media/pic%20one.png`, guestA)).status).toBe(200);
    expect((await get(`/media/${b.id}/b.png`, guestA)).status).toBe(403);
    server.access.removeInvite(server.access.listInvites()[0]!.id);
    expect((await get(`/media/${a.id}/media/pic%20one.png`, guestA)).status).toBe(401);
  });

  test("path containment", async () => {
    const { a, b } = await setup();
    const owner = server.access.getOwnerToken();
    for (const path of [
      `/media/${a.id}/..%2F..%2F..%2Fsecret.txt`,
      `/media/${a.id}/%2e%2e/%2e%2e/%2e%2e/secret.txt`,
      `/media/${a.id}/..%5C..%5C..%5Csecret.txt`,
      `/media/${a.id}/..%2F${b.id}%2Fb.png`,
      `/media/${a.id}/media`,
      `/media/${a.id}/`,
      `/media/..%2F/secret.txt`,
      `/media/${a.id}/C:%5Cwindows%5Cwin.ini`,
      `/media/${a.id}/media/pic%00.png`,
    ]) {
      const res = await get(path, owner);
      expect(res.status).toBe(404);
    }
  });

  test("a symlink out of the session is refused", async () => {
    const { a, chatDir } = await setup();
    try {
      symlinkSync(join(root, "secret.txt"), join(chatDir, "media", "link.png"));
    } catch {
      return; // No symlink rights on this machine.
    }
    expect((await get(`/media/${a.id}/media/link.png`, server.access.getOwnerToken())).status).toBe(404);
  });

  test("segment parser", () => {
    expect(safeSegments("a/b%20c.png")).toEqual(["a", "b c.png"]);
    expect(safeSegments("a//b")).toBeNull();
    expect(safeSegments("a/%2e%2e/b")).toBeNull();
    expect(safeSegments("%E0%A4%A")).toBeNull();
  });
});

describe("files a transcript links to", () => {
  async function setup() {
    const work = join(realpathSync(root), "work");
    await mkdir(join(work, ".ssh"), { recursive: true });
    await mkdir(join(work, "folder.png"), { recursive: true });
    const art = join(work, "art one.png");
    const notes = join(work, "notes.txt");
    const rel = join(work, "rel.png");
    const bPic = join(work, "b.png");
    await writeFile(art, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(notes, "hello notes");
    await writeFile(rel, "rel");
    await writeFile(bPic, "b");
    await writeFile(join(work, "unlinked.png"), "nope");
    await writeFile(join(work, ".ssh", "id_rsa"), "PRIVATE KEY");
    await writeFile(join(work, "x.svg"), "<svg><script>alert(1)</script></svg>");
    const a = await engine.createSession({ title: "A", cwd: work });
    const b = await engine.createSession({ title: "B", cwd: work });
    const link = (p: string) => pathToFileURL(p).href;
    await store.writeSection(
      a.id,
      [
        `Saved at [art one.png](${link(art)}).`,
        "![relative](rel.png)",
        `[key](${link(join(work, ".ssh", "id_rsa"))}) [dir](${link(join(work, "folder.png"))})`,
        `[svg](${link(join(work, "x.svg"))}) [secret](${link(join(root, "secret.txt"))})`,
      ].join("\n\n"),
    );
    await store.appendLog(a.id, { type: "user", text: "Read @notes.txt", mentions: [], files: [{ label: "notes.txt", path: notes }], sender: "user" } as never);
    await store.writeSection(b.id, `[b](${link(bPic)})`);
    const { token: guestA } = server.access.addInvite({ sessionId: a.id, level: "view" });
    const ref = (p: string) => fileRefId(fileLinkPath(p)!);
    return { a, b, work, art, notes, rel, bPic, guestA, ref };
  }

  const get = (path: string, token?: string) =>
    fetch(`${base}${path}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});

  test("serves linked pictures in place and other linked files as downloads, never cached", async () => {
    const { a, art, notes, ref } = await setup();
    const owner = server.access.getOwnerToken();
    const pic = await get(`/files/${a.id}/${ref(art)}`, owner);
    expect(pic.status).toBe(200);
    expect(pic.headers.get("content-type")).toBe("image/png");
    expect(pic.headers.get("cache-control")).toBe("no-store");
    expect(pic.headers.get("content-disposition")).toBeNull();
    expect(pic.headers.get("content-security-policy")).toEndWith("; sandbox");
    expectSecurityHeaders(pic);

    const txt = await get(`/files/${a.id}/${ref(notes)}`, owner);
    expect(txt.status).toBe(200);
    expect(txt.headers.get("content-type")).toBe("application/octet-stream");
    expect(txt.headers.get("content-disposition")).toStartWith("attachment;");
    expect(await txt.text()).toBe("hello notes");

    // Relative links resolve against the session's folder.
    expect((await get(`/files/${a.id}/${fileRefId("rel.png")}`, owner)).status).toBe(200);
  });

  test("SVG only ever as text", async () => {
    const { a, work, ref } = await setup();
    const svg = await get(`/files/${a.id}/${ref(join(work, "x.svg"))}`, server.access.getOwnerToken());
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toStartWith("text/plain");
  });

  test("only files the session's own transcript names", async () => {
    const { a, b, work, bPic, ref } = await setup();
    const owner = server.access.getOwnerToken();
    // Exists, but nothing in the transcript links to it.
    expect((await get(`/files/${a.id}/${ref(join(work, "unlinked.png"))}`, owner)).status).toBe(404);
    // Another session's file, asked for under this session.
    expect((await get(`/files/${a.id}/${ref(bPic)}`, owner)).status).toBe(404);
    expect((await get(`/files/${b.id}/${ref(bPic)}`, owner)).status).toBe(200);
    // Malformed refs and ids.
    for (const path of [
      `/files/${a.id}/${ref(bPic).toUpperCase()}`,
      `/files/${a.id}/..%2F..%2Fsecret.txt`,
      `/files/..%2F/${ref(bPic)}`,
      `/files/${a.id}/`,
      `/files/nope/${ref(bPic)}`,
    ]) {
      expect((await get(path, owner)).status).toBe(404);
    }
  });

  test("the owner opens their own linked sensitive-named, daemon-folder and symlinked files; guests are refused each", async () => {
    const { a, work, guestA, ref } = await setup();
    const owner = server.access.getOwnerToken();
    const why = async (res: Response) => ((await res.json()) as { reason: string }).reason;
    expect((await get(`/files/${a.id}/${ref(join(work, "folder.png"))}`, owner)).status).toBe(404);

    // Sensitive name.
    const keyRef = ref(join(work, ".ssh", "id_rsa"));
    const key = await get(`/files/${a.id}/${keyRef}`, owner);
    expect(key.status).toBe(200);
    expect(await key.text()).toBe("PRIVATE KEY");
    const guestKey = await get(`/files/${a.id}/${keyRef}`, guestA);
    expect(guestKey.status).toBe(403);
    expect(await why(guestKey)).toBe("denied-name");

    // The daemon's own folder, and a symlink.
    const daemonHome = join(root, "home");
    await mkdir(daemonHome, { recursive: true });
    await writeFile(join(daemonHome, "token.png"), "png");
    const link = join(work, "link.png");
    let linked = true;
    try {
      symlinkSync(join(root, "secret.txt"), link);
    } catch {
      linked = false; // No symlink rights on this machine.
    }
    const s = await store.writeSection(
      a.id,
      `[home](${pathToFileURL(join(daemonHome, "token.png")).href}) [link](${pathToFileURL(link).href})`,
    );
    expect(s.content).toContain("token.png");
    const homeRef = ref(join(daemonHome, "token.png"));
    const home = await get(`/files/${a.id}/${homeRef}`, owner);
    expect(home.status).toBe(200);
    expect(await home.text()).toBe("png");
    const guestHome = await get(`/files/${a.id}/${homeRef}`, guestA);
    expect(guestHome.status).toBe(403);
    expect(await why(guestHome)).toBe("denied-path");
    if (linked) {
      const owned = await get(`/files/${a.id}/${ref(link)}`, owner);
      expect(owned.status).toBe(200);
      expect(await owned.text()).toBe("top secret");
      const guestLink = await get(`/files/${a.id}/${ref(link)}`, guestA);
      expect(guestLink.status).toBe(403);
      expect(await why(guestLink)).toBe("denied-link");
    }
  });

  test("a guest reaches only their own session's files; no token, no file", async () => {
    const { a, b, art, bPic, guestA, ref } = await setup();
    expect((await get(`/files/${a.id}/${ref(art)}`, guestA)).status).toBe(200);
    expect((await get(`/files/${b.id}/${ref(bPic)}`, guestA)).status).toBe(403);
    expect((await get(`/files/${a.id}/${ref(art)}`)).status).toBe(401);
    expect((await get(`/files/${a.id}/${ref(art)}`, "nope")).status).toBe(401);
    expect((await get(`/files/${a.id}/${ref(art)}`, server.agentToken)).status).toBe(401);
    // A foreign page can't use a token it somehow holds.
    const cross = await fetch(`${base}/files/${a.id}/${ref(art)}`, {
      headers: { Authorization: `Bearer ${guestA}`, Origin: "https://evil.example" },
    });
    expect(cross.status).toBe(403);
    expect((await get(`/files/${a.id}/${ref(art)}`, guestA).then((r) => r.status))).toBe(200);
    expect((await fetch(`${base}/files/${a.id}/${ref(art)}`, { method: "POST", headers: { Authorization: `Bearer ${guestA}` } })).status).toBe(405);
  });

  describe("share-link guests", () => {
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

    async function guestSetup() {
      const s = await setup();
      const realRoot = realpathSync(root);
      const outside = join(realRoot, "elsewhere");
      const evil = join(realRoot, "work-evil"); // Shares the folder's name as a prefix.
      await mkdir(outside, { recursive: true });
      await mkdir(evil, { recursive: true });
      const files = {
        outPic: join(outside, "pic.png"),
        outFake: join(outside, "secret.png"), // Text, renamed.
        outNotes: join(outside, "notes.txt"),
        outGone: join(outside, "gone.txt"),
        outGonePic: join(outside, "gone.png"),
        outSvg: join(outside, "chart.svg"),
        evilNotes: join(evil, "notes.txt"),
        inPlan: join(s.work, "plan.md"),
        dirLink: join(s.work, "linked"),
        fileLink: join(s.work, "out-link.txt"),
      };
      await writeFile(files.outPic, PNG);
      await writeFile(files.outFake, "API_KEY=hunter2");
      await writeFile(files.outNotes, "outside notes");
      await writeFile(files.outSvg, '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      await writeFile(files.evilNotes, "evil notes");
      await writeFile(files.inPlan, "the plan");
      let dirLinked = true;
      let fileLinked = true;
      try {
        // A junction on Windows (no special rights needed), a symlink elsewhere.
        symlinkSync(outside, files.dirLink, "junction");
      } catch {
        dirLinked = false;
      }
      try {
        symlinkSync(files.outNotes, files.fileLink);
      } catch {
        fileLinked = false;
      }
      const link = (p: string) => `[${p}](${pathToFileURL(p).href})`;
      await store.writeSection(
        s.a.id,
        [
          ...Object.values(files).map(link),
          link(join(files.dirLink, "notes.txt")),
          link(join(files.dirLink, "pic.png")),
          "[rel](../elsewhere/notes.txt)",
        ].join("\n\n"),
      );
      return { ...s, ...files, outside, dirLinked, fileLinked };
    }

    const reason = async (res: Response) => ((await res.json()) as { reason: string }).reason;

    test("media from anywhere, checked by its bytes", async () => {
      const { a, outPic, outFake, outSvg, outGonePic, guestA, ref } = await guestSetup();
      const pic = await get(`/files/${a.id}/${ref(outPic)}`, guestA);
      expect(pic.status).toBe(200);
      expect(pic.headers.get("content-type")).toBe("image/png");
      const svg = await get(`/files/${a.id}/${ref(outSvg)}`, guestA);
      expect(svg.status).toBe(200);
      expect(svg.headers.get("content-type")).toStartWith("text/plain");
      // Named like a picture, but text: not media.
      const fake = await get(`/files/${a.id}/${ref(outFake)}`, guestA);
      expect(fake.status).toBe(403);
      expect(await reason(fake)).toBe("not-media");
      const gone = await get(`/files/${a.id}/${ref(outGonePic)}`, guestA);
      expect(gone.status).toBe(404);
      expect(await reason(gone)).toBe("missing");
    });

    test("other files only from inside the session's folder", async () => {
      const { a, notes, inPlan, outNotes, outGone, evilNotes, guestA, ref } = await guestSetup();
      expect((await get(`/files/${a.id}/${ref(notes)}`, guestA)).status).toBe(200);
      const plan = await get(`/files/${a.id}/${ref(inPlan)}`, guestA);
      expect(plan.status).toBe(200);
      expect(await plan.text()).toBe("the plan");

      for (const path of [outNotes, evilNotes, outGone]) {
        const res = await get(`/files/${a.id}/${ref(path)}`, guestA);
        expect(res.status).toBe(403);
        expect(res.headers.get("content-type")).toStartWith("application/json");
        // Same answer whether or not the file exists; never the path.
        const body = await res.text();
        expect(JSON.parse(body)).toEqual({ reason: "outside-workspace" });
        expect(body).not.toContain("elsewhere");
      }
      // A HEAD (how the app checks a chip before it's tapped) gets the reason as a header.
      const head = await fetch(`${base}/files/${a.id}/${ref(outNotes)}`, {
        method: "HEAD",
        headers: { Authorization: `Bearer ${guestA}` },
      });
      expect(head.status).toBe(403);
      expect(head.headers.get("x-teacode-file-refusal")).toBe("outside-workspace");
      // A relative link that climbs out of the folder.
      const rel = await get(`/files/${a.id}/${fileRefId("../elsewhere/notes.txt")}`, guestA);
      expect(await reason(rel)).toBe("outside-workspace");
      // Sensitive names stay refused for guests (the owner may open them).
      const key = await get(`/files/${a.id}/${ref(join(realpathSync(root), "work", ".ssh", "id_rsa"))}`, guestA);
      expect(key.status).toBe(403);
      expect(await reason(key)).toBe("denied-name");
    });

    test("a link inside the folder that points out is refused", async () => {
      const { a, dirLink, fileLink, dirLinked, fileLinked, guestA, ref } = await guestSetup();
      const owner = server.access.getOwnerToken();
      if (dirLinked) {
        const res = await get(`/files/${a.id}/${ref(join(dirLink, "notes.txt"))}`, guestA);
        expect(res.status).toBe(403);
        expect(await reason(res)).toBe("denied-link");
        // The owner reaches through the link.
        expect((await get(`/files/${a.id}/${ref(join(dirLink, "notes.txt"))}`, owner)).status).toBe(200);
        expect((await get(`/files/${a.id}/${ref(join(dirLink, "pic.png"))}`, guestA)).status).toBe(403);
      }
      if (fileLinked) {
        const res = await get(`/files/${a.id}/${ref(fileLink)}`, guestA);
        expect(res.status).toBe(403);
        expect(await reason(res)).toBe("denied-link");
      }
    });

    test("a folder as broad as a drive root or the home folder counts as none: media only", async () => {
      const owner = server.access.getOwnerToken();
      const home = homedir();
      // Never written: a guest's refusal for a non-media file outside a real
      // folder comes before the disk is touched, so these must be 403, not 404.
      for (const cwd of [parse(home).root, home, dirname(home)]) {
        const s = await engine.createSession({ title: `broad ${cwd}`, cwd });
        const plain = join(cwd, `teacode-test-${Date.now()}-absent.txt`);
        const pic = join(realpathSync(root), "pic.png");
        await writeFile(pic, PNG);
        await store.writeSection(s.id, `[t](${pathToFileURL(plain).href}) [p](${pathToFileURL(pic).href})`);
        const { token: guest } = server.access.addInvite({ sessionId: s.id, level: "view" });
        const ref = (p: string) => fileRefId(fileLinkPath(p)!);
        const res = await get(`/files/${s.id}/${ref(plain)}`, guest);
        expect(res.status).toBe(403);
        expect(await reason(res)).toBe("outside-workspace");
        // The owner is looked up as before: the file simply isn't there.
        expect((await get(`/files/${s.id}/${ref(plain)}`, owner)).status).toBe(404);
        // Media still works for the guest.
        expect((await get(`/files/${s.id}/${ref(pic)}`, guest)).status).toBe(200);
      }
    });

    test("owners are unaffected", async () => {
      const { a, outNotes, outFake, evilNotes, outGone, ref } = await guestSetup();
      const owner = server.access.getOwnerToken();
      const out = await get(`/files/${a.id}/${ref(outNotes)}`, owner);
      expect(out.status).toBe(200);
      expect(await out.text()).toBe("outside notes");
      expect((await get(`/files/${a.id}/${ref(outFake)}`, owner)).status).toBe(200);
      expect((await get(`/files/${a.id}/${ref(evilNotes)}`, owner)).status).toBe(200);
      const gone = await get(`/files/${a.id}/${ref(outGone)}`, owner);
      expect(gone.status).toBe(404);
      expect(await reason(gone)).toBe("missing");
    });
  });

  test("the transcript's file list", () => {
    expect(
      transcriptFilePaths({
        sections: [{ content: "[a](file:///C:/x/a%20b.png) [w](https://e.com) ![i](./i.png) [j](javascript:alert(1))" }],
        messages: [{ files: [{ path: "C:\\x\\notes.md" }] }],
      }),
    ).toEqual(["C:/x/a b.png", "./i.png", "C:/x/notes.md"]);
  });
});

describe("PWA install handoff and dynamic manifest", () => {
  test("mints a one-time handoff, embeds it in dynamic manifest, and transfers device without duplicating", async () => {
    const { device, token: browserToken } = server.access.addDevice("iPhone", "phone");
    const browserClient = await TestClient.connect(url, browserToken);

    const { token: handoffToken, expiresAt } = (await browserClient.call("auth.handoff.create")) as {
      token: string;
      expiresAt: number;
    };
    expect(handoffToken.length).toBeGreaterThanOrEqual(16);
    expect(expiresAt).toBeGreaterThan(Date.now());

    // Valid active handoff token produces a server-rendered manifest link in index.html (for iOS Safari)
    const htmlRes = await fetch(`${base}/?handoff=${encodeURIComponent(handoffToken)}`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("cache-control")).toBe("no-store");
    expect(await htmlRes.text()).toContain(`href="/manifest.webmanifest?handoff=${handoffToken}"`);

    // Unknown handoff param in index.html is ignored
    const bogusHtml = await fetch(`${base}/?handoff=not-a-real-token-at-all`);
    expect(await bogusHtml.text()).toContain('href="/manifest.webmanifest"');

    // Valid active handoff token produces a dynamic manifest with start_url pointing to /?handoff=...
    const dynRes = await fetch(`${base}/manifest.webmanifest?handoff=${encodeURIComponent(handoffToken)}`);
    expect(dynRes.status).toBe(200);
    expect(dynRes.headers.get("cache-control")).toBe("no-store");
    expect(dynRes.headers.get("content-type")).toContain("application/manifest+json");
    const dynManifest = (await dynRes.json()) as { start_url: string; id: string };
    // The start URL also names the icon the app is installed with; the identity stays "/".
    expect(dynManifest.start_url).toBe(`/?handoff=${handoffToken}&icon=riso-green-orange`);
    expect(dynManifest.id).toBe("/");

    // Unknown/untrusted handoff param is ignored (never reflected into manifest).
    const bogusRes = await fetch(`${base}/manifest.webmanifest?handoff=not-a-real-token-at-all`);
    expect(bogusRes.status).toBe(200);
    const bogusManifest = (await bogusRes.json()) as { start_url: string; id: string };
    expect(bogusManifest.start_url).toBe("/?icon=riso-green-orange");
    expect(bogusManifest.id).toBe("/");

    // Installed PWA redeems the handoff token before auth.hello and inherits the same deviceId.
    const raw = await TestClient.open(url);
    const redeemed = (await raw.call("auth.handoff.redeem", {
      token: handoffToken,
      device: { name: "iPhone", kind: "phone" },
    })) as { token: string; deviceId: string; name: string };
    expect(redeemed.deviceId).toBe(device.id);
    expect(redeemed.name).toBe("iPhone");
    expect(redeemed.token).not.toBe(browserToken);
    expect(server.access.listDevices().length).toBe(1);
    raw.close();

    // Reusing the same handoff token fails (single-use).
    const replay = await TestClient.open(url);
    await expect(
      replay.call("auth.handoff.redeem", {
        token: handoffToken,
        device: { name: "iPhone", kind: "phone" },
      }),
    ).rejects.toThrow(/expired|already used/i);
    replay.close();

    // New PWA token authenticates cleanly.
    const pwaClient = await TestClient.connect(url, redeemed.token);
    expect(Array.isArray(await pwaClient.call("session.list"))).toBe(true);

    pwaClient.close();
    browserClient.close();
  });

  test("revoking a device invalidates its pending handoff token", async () => {
    const owner = await TestClient.connect(url, server.access.getOwnerToken());
    const { device, token: devToken } = server.access.addDevice("iPad", "phone");
    const devClient = await TestClient.connect(url, devToken);

    const { token: handoffToken } = (await devClient.call("auth.handoff.create")) as {
      token: string;
    };
    await owner.call("devices.revoke", { id: device.id });

    // Manifest no longer reflects revoked device's handoff token.
    const res = await fetch(`${base}/manifest.webmanifest?handoff=${encodeURIComponent(handoffToken)}`);
    const manifest = (await res.json()) as { start_url: string };
    expect(manifest.start_url).toBe("/?icon=riso-green-orange");

    // Redemption is refused.
    const raw = await TestClient.open(url);
    await expect(
      raw.call("auth.handoff.redeem", {
        token: handoffToken,
        device: { name: "iPad", kind: "phone" },
      }),
    ).rejects.toThrow();

    raw.close();
    devClient.close();
    owner.close();
  });
});

describe("browser handoff (an installed app opens itself in the browser to be reinstalled)", () => {
  const phone = { name: "Safari", kind: "phone" as const };

  test("signs the browser in as the same device with its own token, and the app keeps working", async () => {
    const { device, token: appToken } = server.access.addDevice("iPhone", "phone");
    const app = await TestClient.connect(url, appToken);

    const { token, expiresAt } = (await app.call("auth.handoff.browser")) as { token: string; expiresAt: number };
    expect(token.length).toBeGreaterThanOrEqual(16);
    // Five minutes, not the install handoff's ten.
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    expect(expiresAt - Date.now()).toBeGreaterThan(4 * 60_000);

    // Never reflected into the page or the manifest (it travels in a fragment only).
    const html = await (await fetch(`${base}/?handoff=${encodeURIComponent(token)}`)).text();
    expect(html).not.toContain(token);
    const manifest = (await (await fetch(`${base}/manifest.webmanifest?handoff=${encodeURIComponent(token)}`)).json()) as {
      start_url: string;
    };
    expect(manifest.start_url).not.toContain(token);

    const raw = await TestClient.open(url);
    const redeemed = (await raw.call("auth.handoff.redeem", { token, device: phone })) as {
      token: string;
      deviceId: string;
      name: string;
    };
    raw.close();
    expect(redeemed.deviceId).toBe(device.id);
    // The device keeps its name (not the browser's guess).
    expect(redeemed.name).toBe("iPhone");
    expect(redeemed.token).not.toBe(appToken);
    expect(server.access.listDevices().length).toBe(1);

    // Both tokens work, as the same device.
    const browser = await TestClient.connect(url, redeemed.token);
    expect(Array.isArray(await browser.call("session.list"))).toBe(true);
    const appAgain = await TestClient.connect(url, appToken);
    expect(Array.isArray(await appAgain.call("devices.list"))).toBe(true);

    // Single use.
    const replay = await TestClient.open(url);
    await expect(replay.call("auth.handoff.redeem", { token, device: phone })).rejects.toThrow(/expired|already used/i);
    replay.close();

    browser.close();
    appAgain.close();
    app.close();
  });

  test("a browser already signed in as that device keeps its token", async () => {
    const { token: appToken } = server.access.addDevice("Pixel", "phone");
    const app = await TestClient.connect(url, appToken);
    const { token } = (await app.call("auth.handoff.browser")) as { token: string };
    const raw = await TestClient.open(url);
    // Android: the installed app and Chrome share storage, so the tab already holds the app's token.
    const redeemed = (await raw.call("auth.handoff.redeem", { token, device: phone, current: appToken })) as { token: string };
    raw.close();
    expect(redeemed.token).toBe(appToken);
    expect(server.access.listDevices()[0]!.extraTokenHashes).toBeUndefined();
    app.close();
  });

  test("a browser holding another device's or a stale token gets a new one", async () => {
    const { device, token: appToken } = server.access.addDevice("iPhone", "phone");
    const { token: otherToken } = server.access.addDevice("iPad", "phone");
    const app = await TestClient.connect(url, appToken);
    for (const current of [otherToken, "stale-token-that-matches-nothing"]) {
      const { token } = (await app.call("auth.handoff.browser")) as { token: string };
      const raw = await TestClient.open(url);
      const redeemed = (await raw.call("auth.handoff.redeem", { token, device: phone, current })) as {
        token: string;
        deviceId: string;
      };
      raw.close();
      expect(redeemed.deviceId).toBe(device.id);
      expect(redeemed.token).not.toBe(current);
      expect(server.access.match(redeemed.token)).toEqual({ kind: "owner", deviceId: device.id });
    }
    app.close();
  });

  test("the new install's handoff signs out the old app and the browser tab", async () => {
    const { device, token: appToken } = server.access.addDevice("iPhone", "phone");
    const app = await TestClient.connect(url, appToken);
    const { token } = (await app.call("auth.handoff.browser")) as { token: string };
    const raw = await TestClient.open(url);
    const browserAuth = (await raw.call("auth.handoff.redeem", { token, device: phone })) as { token: string };
    raw.close();

    // The browser tab hands its session to the newly installed app (lib/install.ts).
    const browser = await TestClient.connect(url, browserAuth.token);
    const { token: install } = (await browser.call("auth.handoff.create")) as { token: string };
    const raw2 = await TestClient.open(url);
    const newApp = (await raw2.call("auth.handoff.redeem", { token: install, device: { name: "iPhone", kind: "phone" } })) as {
      token: string;
      deviceId: string;
    };
    raw2.close();
    expect(newApp.deviceId).toBe(device.id);
    expect(server.access.match(newApp.token)).toEqual({ kind: "owner", deviceId: device.id });
    expect(server.access.match(appToken)).toBeNull();
    expect(server.access.match(browserAuth.token)).toBeNull();
    expect(server.access.listDevices().length).toBe(1);
    browser.close();
    app.close();
  });

  test("only a paired device may mint one; guests never", async () => {
    // The daemon's own owner token has no device to sign a browser in as.
    const owner = await TestClient.connect(url, server.access.getOwnerToken());
    expect(await rpcErrorCode(owner.call("auth.handoff.browser"))).toBe(RpcErrorCodes.forbidden);
    owner.close();

    const s = await engine.createSession({ title: "Shared" });
    const { token: guestToken } = server.access.addInvite({ sessionId: s.id, level: "drive" });
    const guest = await TestClient.connect(url, guestToken, { name: "Guest" });
    expect(await rpcErrorCode(guest.call("auth.handoff.browser"))).toBe(RpcErrorCodes.forbidden);
    guest.close();
  });

  test("revoking the device drops its pending browser handoff and every token", async () => {
    const owner = await TestClient.connect(url, server.access.getOwnerToken());
    const { device, token: appToken } = server.access.addDevice("iPhone", "phone");
    const app = await TestClient.connect(url, appToken);
    const { token: first } = (await app.call("auth.handoff.browser")) as { token: string };
    const raw = await TestClient.open(url);
    const browserAuth = (await raw.call("auth.handoff.redeem", { token: first, device: phone })) as { token: string };
    raw.close();
    const { token: pending } = (await app.call("auth.handoff.browser")) as { token: string };

    await owner.call("devices.revoke", { id: device.id });
    expect(server.access.match(browserAuth.token)).toBeNull();
    const raw2 = await TestClient.open(url);
    await expect(raw2.call("auth.handoff.redeem", { token: pending, device: phone })).rejects.toThrow();
    raw2.close();
    owner.close();
  });
});

describe("app icon", () => {
  async function withIcons() {
    await writeFile(
      join(pwaDir, "index.html"),
      '<!doctype html><link rel="icon" href="/icons/icon-32.png" /><link rel="apple-touch-icon" href="/icons/icon-256.png" /><link rel="manifest" href="/manifest.webmanifest" />',
    );
    await writeFile(
      join(pwaDir, "manifest.webmanifest"),
      JSON.stringify({
        name: "teacode",
        start_url: "/",
        icons: [
          { src: "/icons/icon-256.png", sizes: "256x256", type: "image/png", purpose: "any maskable" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
        ],
      }),
    );
  }

  test("is saved per device and defaults to the riso green + orange", async () => {
    const owner = await TestClient.connect(url, server.access.getOwnerToken());
    const before = (await owner.call("settings.get")) as { appIcon: unknown };
    expect(before.appIcon).toEqual({ variant: "riso-green-orange", form: "detailed" });

    const saved = (await owner.call("settings.set", { appIcon: { variant: "glaze-shino", form: "simple" } })) as {
      appIcon: unknown;
    };
    expect(saved.appIcon).toEqual({ variant: "glaze-shino", form: "simple" });
    // A form the variant doesn't come in reads as detailed.
    const shape = (await owner.call("settings.set", { appIcon: { variant: "riso-teal-pink", form: "shape" } })) as {
      appIcon: unknown;
    };
    expect(shape.appIcon).toEqual({ variant: "riso-teal-pink", form: "detailed" });
    // The oil paintings come as a shape, but not simple.
    const oil = (await owner.call("settings.set", { appIcon: { variant: "oil-green-orange", form: "shape" } })) as {
      appIcon: unknown;
    };
    expect(oil.appIcon).toEqual({ variant: "oil-green-orange", form: "shape" });
    const oilSimple = (await owner.call("settings.set", {
      appIcon: { variant: "oil-prussian-ochre", form: "simple" },
    })) as { appIcon: unknown };
    expect(oilSimple.appIcon).toEqual({ variant: "oil-prussian-ochre", form: "detailed" });
    await owner.call("settings.set", { appIcon: { variant: "riso-teal-pink", form: "detailed" } });
    await expect(owner.call("settings.set", { appIcon: { variant: "nope", form: "detailed" } })).rejects.toThrow();
    owner.close();

    // Kept across a restart.
    await server.stop();
    startServer(pwaDir);
    const again = await TestClient.connect(url, server.access.getOwnerToken());
    expect(((await again.call("settings.get")) as { appIcon: unknown }).appIcon).toEqual({
      variant: "riso-teal-pink",
      form: "detailed",
    });
    again.close();
  });

  test("the page and the install manifest use this device's icon", async () => {
    await withIcons();
    // The default leaves the shipped files alone.
    expect(await (await fetch(`${base}/`)).text()).toContain('href="/icons/icon-32.png"');

    const owner = await TestClient.connect(url, server.access.getOwnerToken());
    await owner.call("settings.set", { appIcon: { variant: "oil-green-orange", form: "shape" } });
    const html = await (await fetch(`${base}/`)).text();
    // The tab keeps the transparent art; the iOS touch icon (transparency turns black) stands on its backing.
    expect(html).toContain('rel="icon" href="/icons/app/oil-green-orange-shape-32.png"');
    expect(html).toContain('rel="apple-touch-icon" href="/icons/app/oil-green-orange-shape-backed-256.png"');
    const res = await fetch(`${base}/manifest.webmanifest`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const manifest = (await res.json()) as { icons: Array<{ src: string; purpose: string }> };
    // A free-standing shape can't be cropped to a launcher's mask: its own PNGs are
    // "any" (desktop installs), and its backed PNGs are the maskable ones (Android).
    expect(manifest.icons.map((i) => [i.src, i.purpose])).toEqual([
      ["/icons/app/oil-green-orange-shape-256.png", "any"],
      ["/icons/app/oil-green-orange-shape-512.png", "any"],
      ["/icons/app/oil-green-orange-shape-backed-256.png", "maskable"],
      ["/icons/app/oil-green-orange-shape-backed-512.png", "maskable"],
    ]);

    // A tile keeps its own PNGs everywhere, touch icon included.
    await owner.call("settings.set", { appIcon: { variant: "oil-green-orange", form: "detailed" } });
    expect(await (await fetch(`${base}/`)).text()).toContain('rel="apple-touch-icon" href="/icons/app/oil-green-orange-256.png"');
    const tile = (await (await fetch(`${base}/manifest.webmanifest`)).json()) as { icons: Array<{ src: string; purpose: string }> };
    expect(tile.icons.map((i) => [i.src, i.purpose])).toEqual([
      ["/icons/app/oil-green-orange-256.png", "any maskable"],
      ["/icons/app/oil-green-orange-512.png", "any maskable"],
    ]);
    owner.close();
  });

  test("an explicit pick of the old default (enamel black nickel) is kept, not moved to the new default", async () => {
    await withIcons();
    const owner = await TestClient.connect(url, server.access.getOwnerToken());
    await owner.call("settings.set", { appIcon: { variant: "enamel-black-nickel", form: "detailed" } });
    expect(((await owner.call("settings.get")) as { appIcon: unknown }).appIcon).toEqual({
      variant: "enamel-black-nickel",
      form: "detailed",
    });
    // No longer the default, so the page points at the option's own files.
    expect(await (await fetch(`${base}/`)).text()).toContain('rel="icon" href="/icons/app/enamel-black-nickel-32.png"');
    owner.close();
  });

  test("every option's files are in the repo", () => {
    const dir = join(import.meta.dir, "..", "..", "..", "..", "assets", "icon", "app");
    for (const variant of APP_ICON_VARIANTS) {
      for (const form of ["detailed", "simple", "shape"] as const) {
        if (!appIconHasForm(variant, form)) continue;
        const id = appIconId({ variant, form });
        const files = [`${id}.ico`, ...[32, 128, 256, 512].map((s) => `${id}-${s}.png`)];
        // A shape's home-screen PNGs, on their backing (appIconHomeScreenUrl).
        if (appIconIsTransparent(id)) files.push(...[256, 512].map((s) => `${id}-backed-${s}.png`));
        for (const file of files) {
          expect(existsSync(join(dir, file)), file).toBe(true);
        }
      }
    }
  });

  test("the picker's groups list every option once, and each group has a form in common", () => {
    const listed = APP_ICON_GROUPS.flatMap((g) => g.variants.map((v) => v.id));
    expect([...listed].sort()).toEqual([...APP_ICON_VARIANTS].sort());
    // Detailed is the form every option has (the fallback for a form it lacks).
    for (const variant of APP_ICON_VARIANTS) expect(appIconHasForm(variant, "detailed")).toBe(true);
    const oil = APP_ICON_GROUPS.find((g) => g.direction === "oil");
    expect(oil?.variants.map((v) => v.id)).toEqual(["oil-green-orange", "oil-prussian-ochre"]);
  });
});
