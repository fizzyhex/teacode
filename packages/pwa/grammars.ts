// The Tree-sitter grammars the phone app highlights code with, as WebAssembly.
//
// Each is pinned to the same grammar release as the desktop's Rust crate (see
// crates/teacode-ui/Cargo.toml), so the shared highlight queries in
// assets/highlight/queries/ fit both. `bun run packages/pwa/grammars.ts`
// downloads them into packages/pwa/grammars/ (git-ignored; checked against the
// sha256 below). build.ts fetches any that are missing, then serves each as a
// hashed /assets/ file the app fetches the first time a code block in its
// language appears.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export interface GrammarSource {
  /** The grammar's file name (languages.json `wasm`). */
  file: string;
  /** An npm tarball (and the path of the wasm inside it) or a direct download. */
  url: string;
  member?: string;
  sha256: string;
}

const npm = (pkg: string, version: string, wasm: string, sha256: string): GrammarSource => {
  const base = pkg.split("/").pop()!;
  return {
    file: wasm,
    url: `https://registry.npmjs.org/${pkg}/-/${base}-${version}.tgz`,
    member: `package/${wasm}`,
    sha256,
  };
};

const release = (repo: string, tag: string, wasm: string, sha256: string): GrammarSource => ({
  file: wasm,
  url: `https://github.com/${repo}/releases/download/${tag}/${wasm}`,
  sha256,
});

export const GRAMMARS: GrammarSource[] = [
  npm("tree-sitter-bash", "0.25.1", "tree-sitter-bash.wasm", "8292919c88a0f7d3fb31d0cd0253ca5a9531bc1ede82b0537f2c63dd8abe6a7a"),
  npm("tree-sitter-c", "0.24.1", "tree-sitter-c.wasm", "c852c2a85ebf2beb636aa3b0ef7f7e70458684d74f6741b20dcb296885bed9f9"),
  npm("tree-sitter-c-sharp", "0.24.0", "tree-sitter-c_sharp.wasm", "e137386fcdfc2562a058f8048c76ab77b0663a318cb62d8026cd4d2e94944231"),
  npm("tree-sitter-cpp", "0.23.4", "tree-sitter-cpp.wasm", "174eb0deb75b2ec7881bcacda9f995648d8e683956e5c2267e69ab6dc503fcbf"),
  npm("tree-sitter-css", "0.25.0", "tree-sitter-css.wasm", "8a23977fe271357cce6f254ef88c9bebf3854602d8046605aef6a45c02135c59"),
  npm("tree-sitter-go", "0.25.0", "tree-sitter-go.wasm", "9504573f352b20be7f2f1911754d710622aedc15afff16d5ed8fb5645681aee7"),
  npm("tree-sitter-html", "0.23.2", "tree-sitter-html.wasm", "c48fcd82c7ea8bf943180088ba7f28c48b2bb5287874179168bf9d31e394cf85"),
  npm("tree-sitter-java", "0.23.5", "tree-sitter-java.wasm", "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4"),
  npm("tree-sitter-javascript", "0.25.0", "tree-sitter-javascript.wasm", "5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240"),
  npm("tree-sitter-json", "0.24.8", "tree-sitter-json.wasm", "d2119fb98d5912719b13f9458574f8608d2d29dfbe45f6be1f860ea1fe2a2405"),
  npm("tree-sitter-powershell", "0.26.6", "tree-sitter-powershell.wasm", "9b95cfc95825e2c0a8f764bfeb030318c8a258165f41c413585e29ee3b6c1e19"),
  npm("tree-sitter-python", "0.25.0", "tree-sitter-python.wasm", "16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47"),
  npm("tree-sitter-rust", "0.24.0", "tree-sitter-rust.wasm", "f65f354215611fd94ad34134b3427eb3d58cbb745df7b6509ba722184db73d57"),
  npm("tree-sitter-typescript", "0.23.2", "tree-sitter-typescript.wasm", "778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d"),
  npm("tree-sitter-typescript", "0.23.2", "tree-sitter-tsx.wasm", "79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8"),
  npm("@tree-sitter-grammars/tree-sitter-lua", "0.4.1", "tree-sitter-lua.wasm", "6d95607fc7d78964cfdf065ccb1ba76be5ed217c5ec0d0a3cace13c59fa1ae43"),
  npm("@tree-sitter-grammars/tree-sitter-toml", "0.7.0", "tree-sitter-toml.wasm", "1ac6a83826c35a68857f8325e00c78f6bcbef4eb6db3931a6cf3041f76e5e09f"),
  npm("@tree-sitter-grammars/tree-sitter-yaml", "0.7.1", "tree-sitter-yaml.wasm", "e752dc21c3591df9b45692fe417d101f45d1828c28c44d79005f4066dc7e4e91"),
  release("tree-sitter-grammars/tree-sitter-diff", "v0.1.0", "tree-sitter-diff.wasm", "60409c8a17dd5a804e5119887c5b1322f0e780f1976e27d81a1e251dc92e2761"),
  release("tree-sitter-grammars/tree-sitter-luau", "v1.2.0", "tree-sitter-luau.wasm", "f1647052518f2bdfae8e8c0b033ffdeca1193d69d11c78ba20f84c8374fd0fe3"),
  release("tree-sitter-grammars/tree-sitter-markdown", "v0.5.4", "tree-sitter-markdown.wasm", "16180dbb66f40dcb540fc76075f35f528b6686b7c8db0aaacb3b55d1a1098f26"),
];

export const GRAMMAR_DIR = path.resolve(import.meta.dir, "grammars");

async function download(src: GrammarSource): Promise<Uint8Array> {
  const res = await fetch(src.url);
  if (!res.ok) throw new Error(`${src.url}: HTTP ${res.status}`);
  const body = new Uint8Array(await res.arrayBuffer());
  if (!src.member) return body;
  const file = untar(Bun.gunzipSync(body), src.member);
  if (!file) throw new Error(`${src.url}: no ${src.member}`);
  return file;
}

/** One member of a (ustar) tar archive. */
function untar(tar: Uint8Array, member: string): Uint8Array | null {
  const text = new TextDecoder();
  const field = (at: number, len: number) => text.decode(tar.subarray(at, at + len)).replace(/\0.*$/s, "").trim();
  for (let at = 0; at + 512 <= tar.length; ) {
    const name = field(at, 100);
    if (!name) break;
    const prefix = field(at + 345, 155);
    const size = parseInt(field(at + 124, 12) || "0", 8);
    const full = prefix ? `${prefix}/${name}` : name;
    if (full === member) return tar.slice(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Downloads the grammars missing from GRAMMAR_DIR (or whose bytes differ from
 * their pin), refusing any whose hash moved. With `lenient`, a grammar that
 * can't be fetched (offline) is skipped with a warning: its blocks show plain.
 */
export async function fetchGrammars(lenient = false): Promise<void> {
  await mkdir(GRAMMAR_DIR, { recursive: true });
  for (const src of GRAMMARS) {
    const have = Bun.file(path.join(GRAMMAR_DIR, src.file));
    if ((await have.exists()) && sha256(new Uint8Array(await have.arrayBuffer())) === src.sha256) continue;
    let bytes: Uint8Array;
    try {
      bytes = await download(src);
    } catch (err) {
      if (!lenient) throw err;
      console.warn(`[grammars] ${src.file}: ${err instanceof Error ? err.message : err}; its code shows plain`);
      continue;
    }
    const got = sha256(bytes);
    if (src.sha256 && got !== src.sha256) throw new Error(`${src.file}: sha256 ${got}, expected ${src.sha256}`);
    await writeFile(path.join(GRAMMAR_DIR, src.file), bytes);
    console.log(`${src.file.padEnd(32)} ${String(bytes.length).padStart(9)}  ${got}`);
  }
}

if (import.meta.main) await fetchGrammars();
