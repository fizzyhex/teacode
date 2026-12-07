import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const PWA_DIR = import.meta.dir;
const REPO_ROOT = path.resolve(PWA_DIR, "..", "..");
const DIST_DIR = path.resolve(PWA_DIR, "dist");
const ICON_SRC_DIR = path.resolve(REPO_ROOT, "assets", "icon");
const PROVIDER_LOGO_SRC_DIR = path.resolve(REPO_ROOT, "crates", "teacode-ui", "assets", "providers");
/** Matches `--text-primary` in styles.css so monochrome vendor SVGs render crisply on dark surfaces. */
const MONOCHROME_LOGO_FG = "#f4f4f5";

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

  const appBuild = await Bun.build({
    entrypoints: [path.join(PWA_DIR, "src", "main.tsx")],
    outdir: DIST_DIR,
    target: "browser",
    format: "esm",
    minify: true,
    splitting: false,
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

  const providerLogoFiles = (await readdir(PROVIDER_LOGO_SRC_DIR))
    .filter((f) => f.endsWith(".svg"))
    .sort();
  for (const file of providerLogoFiles) {
    const raw = await readFile(path.join(PROVIDER_LOGO_SRC_DIR, file), "utf8");
    const themed = raw.replaceAll("currentColor", MONOCHROME_LOGO_FG);
    await writeFile(path.join(DIST_DIR, "providers", file), themed, "utf8");
  }

  const precacheAssets = [
    "/",
    "/index.html",
    jsAsset,
    ...(cssAsset ? [cssAsset] : []),
    ...ICON_FILES.map((i) => `/icons/${i.dest}`),
    ...providerLogoFiles.map((f) => `/providers/${f}`),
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
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#050505",
    theme_color: "#0a0a0a",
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

  const cssLink = cssAsset ? `\n    <link rel="stylesheet" href="${cssAsset}" />` : "";
  const indexHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#0a0a0a" />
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
