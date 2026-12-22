import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import LANGUAGES from "../../assets/highlight/languages.json";
import { fetchGrammars, GRAMMAR_DIR } from "./grammars.ts";
import { paletteCss } from "./src/lib/highlight.ts";
import { SCENES } from "./src/lib/palette.ts";
import { parseScene } from "./src/lib/scene.ts";

const PWA_DIR = import.meta.dir;
const REPO_ROOT = path.resolve(PWA_DIR, "..", "..");
const DIST_DIR = path.resolve(PWA_DIR, "dist");
const ICON_SRC_DIR = path.resolve(REPO_ROOT, "assets", "icon");
const PROVIDER_LOGO_SRC_DIR = path.resolve(REPO_ROOT, "crates", "teacode-ui", "assets", "providers");
const TERMINAL_SPRITE_SRC_DIR = path.resolve(REPO_ROOT, "crates", "teacode-ui", "assets", "terminal");
/** Matches `--text-primary` in Lamplight (src/lib/palette.ts) so monochrome vendor SVGs render crisply on dark surfaces. */
const MONOCHROME_LOGO_FG = "#f3ebdd";
/** Matches `--accent-green` in styles.css and `ACCENT_GREEN` in crates/teacode-ui/src/theme.rs. */
const TERMINAL_ACCENT_GREEN = "#86ba78";
/** A new session's landscapes: the desktop's art. */
const SCENE_SRC_DIR = path.resolve(REPO_ROOT, "crates", "teacode-ui", "assets", "scenes");
const TERMINAL_FRAME_SIZE = 24;
const HIGHLIGHT_QUERY_DIR = path.resolve(REPO_ROOT, "assets", "highlight", "queries");

const contentHash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex").slice(0, 10);

/** Writes `bytes` as dist/assets/<stem>-<hash>.<ext>; returns its URL. */
async function writeHashed(stem: string, ext: string, bytes: Uint8Array | string): Promise<string> {
  const rel = `assets/${stem}-${contentHash(bytes)}.${ext}`;
  await writeFile(path.join(DIST_DIR, rel), bytes);
  return `/${rel}`;
}

/**
 * Code highlighting's files, as hashed assets the app fetches on first use:
 * the web-tree-sitter runtime, each language's grammar and its query (the
 * desktop's, assets/highlight/queries/). Returns file name → URL.
 */
async function writeHighlightAssets(): Promise<Record<string, string>> {
  await fetchGrammars(true);
  const urls: Record<string, string> = {};
  const runtime = path.join(path.dirname(Bun.resolveSync("web-tree-sitter/package.json", PWA_DIR)), "tree-sitter.wasm");
  urls["tree-sitter.wasm"] = await writeHashed("tree-sitter", "wasm", await readFile(runtime));
  for (const [lang, entry] of Object.entries(LANGUAGES.languages)) {
    const wasm = (entry as { wasm: string | null }).wasm;
    if (!wasm) continue;
    const bin = Bun.file(path.join(GRAMMAR_DIR, wasm));
    if (!(await bin.exists())) continue;
    urls[wasm] = await writeHashed(wasm.replace(/\.wasm$/, ""), "wasm", new Uint8Array(await bin.arrayBuffer()));
    urls[`${lang}.scm`] = await writeHashed(`hl-${lang}`, "scm", await readFile(path.join(HIGHLIGHT_QUERY_DIR, `${lang}.scm`), "utf8"));
  }
  return urls;
}

/** The scenes as hashed assets, sorted into their groups; the app fetches only the hour's. Returns name → URL. */
async function writeScenes(): Promise<Record<string, string>> {
  const urls: Record<string, string> = {};
  for (const name of SCENES) {
    const art = parseScene(await readFile(path.join(SCENE_SRC_DIR, `${name}.svg`), "utf8"));
    urls[name] = await writeHashed(`scene-${name}`, "json", JSON.stringify(art));
  }
  return urls;
}

function extractSvgInner(svg: string): string {
  const openEnd = svg.indexOf(">");
  const closeStart = svg.lastIndexOf("</svg>");
  if (openEnd === -1 || closeStart === -1 || closeStart <= openEnd) {
    throw new Error("Invalid SVG frame: missing <svg> wrapper");
  }
  return svg.slice(openEnd + 1, closeStart).trim();
}

function frameIndex(filename: string): number {
  const match = filename.match(/-(\d+)\.svg$/);
  return match ? Number(match[1]) : 0;
}

async function buildTerminalSpritesheet(prefix: "idle" | "running"): Promise<string> {
  const files = (await readdir(TERMINAL_SPRITE_SRC_DIR))
    .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".svg"))
    .sort((a, b) => frameIndex(a) - frameIndex(b));
  if (files.length === 0) {
    throw new Error(`No ${prefix}-*.svg frames found in ${TERMINAL_SPRITE_SRC_DIR}`);
  }
  const groups: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const raw = await readFile(path.join(TERMINAL_SPRITE_SRC_DIR, files[i]!), "utf8");
    const inner = extractSvgInner(raw).replaceAll("currentColor", TERMINAL_ACCENT_GREEN);
    const x = i * TERMINAL_FRAME_SIZE;
    groups.push(x === 0 ? `<g>${inner}</g>` : `<g transform="translate(${x} 0)">${inner}</g>`);
  }
  const totalWidth = files.length * TERMINAL_FRAME_SIZE;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${TERMINAL_FRAME_SIZE}" width="${totalWidth}" height="${TERMINAL_FRAME_SIZE}" fill="none">${groups.join("")}</svg>\n`;
}

const ICON_FILES: Array<{ src: string; dest: string; size: string }> = [
  { src: "teacode-icon-32.png", dest: "icon-32.png", size: "32x32" },
  { src: "teacode-icon-128.png", dest: "icon-128.png", size: "128x128" },
  { src: "teacode-icon-256.png", dest: "icon-256.png", size: "256x256" },
  { src: "teacode-icon-512.png", dest: "icon-512.png", size: "512x512" },
];

export async function buildPwa(): Promise<string> {
  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(path.join(DIST_DIR, "assets"), { recursive: true });
  await mkdir(path.join(DIST_DIR, "icons"), { recursive: true });
  await mkdir(path.join(DIST_DIR, "providers"), { recursive: true });
  await mkdir(path.join(DIST_DIR, "terminal"), { recursive: true });

  const highlightFiles = await writeHighlightAssets();
  const scenes = await writeScenes();
  const highlightCss = await writeHashed("highlight", "css", paletteCss());

  const appBuild = await Bun.build({
    entrypoints: [path.join(PWA_DIR, "src", "main.tsx")],
    outdir: DIST_DIR,
    target: "browser",
    format: "esm",
    minify: true,
    // Heavy, rarely needed parts (Pele, Tree-sitter) load as their own chunks.
    splitting: true,
    define: {
      __TEACODE_HL__: "true",
      __TEACODE_HL_FILES__: JSON.stringify(highlightFiles),
      __TEACODE_SCENES__: JSON.stringify(scenes),
    },
    plugins: [
      {
        // web-tree-sitter imports these only when it runs under Node.
        name: "no-node-builtins",
        setup(build) {
          build.onResolve({ filter: /^(?:module|fs\/promises)$/ }, (args) => ({ path: args.path, namespace: "node-stub" }));
          build.onLoad({ filter: /.*/, namespace: "node-stub" }, () => ({
            contents: "export default {}; export const createRequire = () => { throw new Error('not in a browser'); };",
            loader: "js",
          }));
        },
      },
    ],
    naming: {
      entry: "assets/[name]-[hash].[ext]",
      chunk: "assets/[name]-[hash].[ext]",
      asset: "assets/[name]-[hash].[ext]",
    },
  });

  if (!appBuild.success) {
    const details = appBuild.logs.map((l) => l.message).join("\n");
    throw new Error(`PWA app build failed:\n${details}`);
  }

  let jsAsset: string | null = null;
  let cssAsset: string | null = null;
  for (const output of appBuild.outputs) {
    const rel = path.relative(DIST_DIR, output.path).replaceAll("\\", "/");
    if (rel.endsWith(".js") && output.kind === "entry-point") {
      jsAsset = `/${rel}`;
    } else if (rel.endsWith(".css")) {
      cssAsset = `/${rel}`;
    }
  }

  if (!jsAsset) {
    throw new Error("PWA build did not emit an entry JS bundle.");
  }

  for (const icon of ICON_FILES) {
    await cp(path.join(ICON_SRC_DIR, icon.src), path.join(DIST_DIR, "icons", icon.dest));
  }
  // The other app icon options (Devices -> App icon). Served on demand, never
  // precached: a page fetches only the thumbnails it shows and the icon chosen.
  await mkdir(path.join(DIST_DIR, "icons", "app"), { recursive: true });
  for (const file of (await readdir(path.join(ICON_SRC_DIR, "app"))).filter((f) => f.endsWith(".png"))) {
    await cp(path.join(ICON_SRC_DIR, "app", file), path.join(DIST_DIR, "icons", "app", file));
  }

  const providerLogoFiles = (await readdir(PROVIDER_LOGO_SRC_DIR))
    .filter((f) => f.endsWith(".svg"))
    .sort();
  for (const file of providerLogoFiles) {
    const raw = await readFile(path.join(PROVIDER_LOGO_SRC_DIR, file), "utf8");
    const themed = raw.replaceAll("currentColor", MONOCHROME_LOGO_FG);
    await writeFile(path.join(DIST_DIR, "providers", file), themed, "utf8");
  }

  const terminalSheetFiles = ["idle-sheet.svg", "running-sheet.svg"] as const;
  await writeFile(
    path.join(DIST_DIR, "terminal", "idle-sheet.svg"),
    await buildTerminalSpritesheet("idle"),
    "utf8",
  );
  await writeFile(
    path.join(DIST_DIR, "terminal", "running-sheet.svg"),
    await buildTerminalSpritesheet("running"),
    "utf8",
  );

  const precacheAssets = [
    "/",
    "/index.html",
    jsAsset,
    ...(cssAsset ? [cssAsset] : []),
    highlightCss,
    ...ICON_FILES.map((i) => `/icons/${i.dest}`),
    ...providerLogoFiles.map((f) => `/providers/${f}`),
    ...terminalSheetFiles.map((f) => `/terminal/${f}`),
    "/manifest.webmanifest",
  ];
  const buildHash = createHash("sha256")
    .update(precacheAssets.join("|"))
    .digest("hex")
    .slice(0, 12);

  const swBuild = await Bun.build({
    entrypoints: [path.join(PWA_DIR, "src", "sw.ts")],
    outdir: DIST_DIR,
    target: "browser",
    format: "esm",
    minify: true,
    define: {
      __TEACODE_SW_CACHE__: JSON.stringify(`teacode-shell-${buildHash}`),
      __TEACODE_SW_ASSETS__: JSON.stringify(precacheAssets),
    },
    naming: {
      entry: "sw.js",
    },
  });

  if (!swBuild.success) {
    const details = swBuild.logs.map((l) => l.message).join("\n");
    throw new Error(`PWA service worker build failed:\n${details}`);
  }

  const manifest = {
    name: "teacode",
    short_name: "teacode",
    description: "teacode remote and guest client",
    // A fixed identity: the daemon adds ?icon= (and ?handoff=) to start_url.
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#050505",
    theme_color: "#050505",
    icons: ICON_FILES.filter((i) => i.size !== "32x32").map((i) => ({
      src: `/icons/${i.dest}`,
      sizes: i.size,
      type: "image/png",
      purpose: "any maskable",
    })),
  };
  await writeFile(
    path.join(DIST_DIR, "manifest.webmanifest"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  const cssLink =
    (cssAsset ? `\n    <link rel="stylesheet" href="${cssAsset}" />` : "") +
    `\n    <link rel="stylesheet" href="${highlightCss}" />`;
  const indexHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#050505" />
    <meta name="color-scheme" content="dark" />
    <meta name="format-detection" content="telephone=no" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="apple-mobile-web-app-title" content="teacode" />
    <title>teacode</title>
    <link rel="icon" type="image/png" sizes="32x32" href="/icons/icon-32.png" />
    <link rel="apple-touch-icon" sizes="256x256" href="/icons/icon-256.png" />
    <link rel="manifest" href="/manifest.webmanifest" />${cssLink}
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="${jsAsset}"></script>
  </body>
</html>
`;
  await writeFile(path.join(DIST_DIR, "index.html"), indexHtml, "utf8");

  return DIST_DIR;
}

if (import.meta.main) {
  const out = await buildPwa();
  console.log(`Built teacode PWA to ${out}`);
}
