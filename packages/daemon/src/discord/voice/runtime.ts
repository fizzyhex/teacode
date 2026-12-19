// Discord voice's opt-in downloads: the native runtime (DAVE encryption and
// sherpa-onnx, from npm) and the speech models (from sherpa-onnx's releases),
// all under `<home>/voice/`. Nothing here runs unless the owner presses
// Install in Settings; Remove takes it all away again.
//
// The runtime is installed by Bun itself (the compiled daemon is Bun:
// BUN_BE_BUN=1 makes it act as the `bun` CLI), so the platform's native
// packages are picked as npm would. The versions are pinned: the daemon
// bundles @discordjs/voice, whose DAVE calls match davey 0.1.x.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import { isCompiled } from "../../runtime.ts";
import { DEFAULT_VOICE_MODELS, modelDir, voiceModel, type VoiceModelSpec } from "./models.ts";
import type { VoiceModelFiles, VoiceRuntimePaths } from "./protocol.ts";

// opusscript lives here too, not in the daemon: compiled in, it looks for its .wasm on the build machine.
export const VOICE_RUNTIME_PACKAGES = { "@snazzah/davey": "0.1.12", "sherpa-onnx-node": "2.0.4", opusscript: "0.1.1" } as const;

export function voiceHome(home: string): string {
  return join(home, "voice");
}

export function runtimeDir(home: string): string {
  return join(voiceHome(home), "runtime");
}

function daveyPlatform(): string {
  const arch = process.arch;
  if (process.platform === "win32") return `davey-win32-${arch}-msvc`;
  if (process.platform === "darwin") return `davey-darwin-${arch}`;
  return `davey-linux-${arch}-gnu`;
}

/** The installed runtime's native parts, or null when it isn't (fully) there. */
export function runtimePaths(home: string): VoiceRuntimePaths | null {
  const nm = join(runtimeDir(home), "node_modules");
  const pkg = join(nm, "@snazzah", daveyPlatform());
  const node = existsSync(pkg) ? readdirSync(pkg).find((f) => f.endsWith(".node")) : undefined;
  const sherpaJs = join(nm, "sherpa-onnx-node", "sherpa-onnx.js");
  const opusJs = join(nm, "opusscript", "index.js");
  if (!node || !existsSync(sherpaJs) || !existsSync(opusJs)) return null;
  return { daveyNode: join(pkg, node), sherpaJs, opusJs };
}

/** A model is installed when its folder holds something (downloads land in a .part folder first). */
export function modelInstalled(home: string, id: string): boolean {
  const dir = modelDir(home, id);
  try {
    return statSync(dir).isDirectory() && readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

export function modelFiles(home: string, id: string | undefined): VoiceModelFiles | undefined {
  if (!id) return undefined;
  const spec = voiceModel(id);
  if (!spec || !modelInstalled(home, id)) return undefined;
  const dir = modelDir(home, id);
  const path = spec.archive ? dir : join(dir, readdirSync(dir)[0]!);
  return { id, kind: spec.kind, path };
}

export interface InstallProgress {
  step: string;
  /** 0..1 over everything being fetched. */
  fraction: number;
}

/** Download and unpack what voice needs that isn't there yet. */
export async function installVoice(
  home: string,
  pick: { asr?: string; tts?: string },
  onProgress: (p: InstallProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const ids = [DEFAULT_VOICE_MODELS.vad, pick.asr ?? DEFAULT_VOICE_MODELS.asr, pick.tts ?? DEFAULT_VOICE_MODELS.tts];
  const specs = ids.map((id) => voiceModel(id)).filter((s): s is VoiceModelSpec => Boolean(s) && !modelInstalled(home, s!.id));
  const runtimeMb = 30;
  const total = specs.reduce((n, s) => n + s.mb, 0) + (runtimePaths(home) ? 0 : runtimeMb);
  let done = 0;
  const report = (step: string, extraMb = 0) => onProgress({ step, fraction: total ? Math.min(1, (done + extraMb) / total) : 1 });

  if (!runtimePaths(home)) {
    report("Installing the voice runtime");
    await installRuntime(home, signal);
    done += runtimeMb;
  }
  for (const spec of specs) {
    report(`Downloading ${spec.label}`);
    await downloadModel(home, spec, (mb) => report(`Downloading ${spec.label}`, mb), signal);
    done += spec.mb;
  }
  onProgress({ step: "Ready", fraction: 1 });
}

/** Remove every voice download (the runtime and all models). */
export function removeVoice(home: string): void {
  rmSync(voiceHome(home), { recursive: true, force: true });
}

async function installRuntime(home: string, signal?: AbortSignal): Promise<void> {
  const dir = runtimeDir(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "teacode-voice-runtime", private: true, dependencies: VOICE_RUNTIME_PACKAGES }, null, 2)}\n`,
  );
  // From source, process.execPath is bun; compiled, the daemon acts as bun.
  const proc = Bun.spawn([process.execPath, "install", "--production", "--linker", "hoisted", "--no-progress"], {
    cwd: dir,
    env: { ...process.env, ...(isCompiled() ? { BUN_BE_BUN: "1" } : {}) },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const kill = () => proc.kill();
  signal?.addEventListener("abort", kill);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  signal?.removeEventListener("abort", kill);
  if (code !== 0 || !runtimePaths(home)) {
    throw new Error(`installing the voice runtime failed: ${(err || out).trim().split(/\r?\n/).slice(-3).join(" ")}`);
  }
}

async function downloadModel(home: string, spec: VoiceModelSpec, progressMb: (mb: number) => void, signal?: AbortSignal): Promise<void> {
  const dir = modelDir(home, spec.id);
  const part = `${dir}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  const res = await fetch(spec.url, { signal, headers: { "user-agent": "teacode" } });
  if (!res.ok || !res.body) throw new Error(`downloading ${spec.label} failed: ${res.status}`);
  const file = join(part, spec.archive ? "model.tar.bz2" : (spec.url.split("/").pop() ?? "model.onnx"));
  const out = createWriteStream(file);
  let bytes = 0;
  let lastMb = 0;
  for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
    if (!out.write(piece)) await new Promise((r) => out.once("drain", r));
    bytes += piece.length;
    const mb = bytes / 1_000_000;
    if (mb - lastMb >= 2) {
      lastMb = mb;
      progressMb(Math.min(mb, spec.mb));
    }
  }
  await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  if (spec.archive) {
    // tar ships with Windows 10+ (bsdtar, which reads bzip2), macOS and Linux.
    // On Windows, System32's: Git's GNU tar reads `C:` as a remote host.
    const systemTar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : null;
    const tarBin = systemTar && existsSync(systemTar) ? systemTar : "tar";
    const tar = Bun.spawn([tarBin, "-xjf", file, "-C", part], { stdout: "ignore", stderr: "pipe", windowsHide: true });
    const err = await new Response(tar.stderr).text();
    if ((await tar.exited) !== 0) throw new Error(`unpacking ${spec.label} failed: ${err.trim().slice(-300)}`);
    rmSync(file, { force: true });
  }
  rmSync(dir, { recursive: true, force: true });
  renameSync(part, dir);
}
