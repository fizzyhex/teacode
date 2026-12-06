import type { MediaKind, MediaModality, ModelInfo, ModelTransport } from "@teacode/protocol";
import { formatSize } from "../tools/file-tools.ts";

/**
 * Infers supported input modalities for a model based on its transport,
 * provider, model ID, and (for pi-ai) declared input modalities.
 */
export function inferModelModalities(opts: {
  id: string;
  provider: string;
  transport: ModelTransport;
  agentAlias?: string;
  piInput?: readonly string[];
}): MediaModality[] {
  const lower = `${opts.provider}/${opts.id} ${opts.agentAlias ?? ""}`.toLowerCase();

  // Vendor agents open attached files with their own tools; images are the safe common ground.
  if (opts.transport === "acp" || opts.transport === "claude-code" || opts.transport === "codex-app-server") {
    return ["text", "image"];
  }

  if (opts.transport === "agy-acp") {
    if (lower.includes("gemini") || opts.provider.toLowerCase() === "google" || opts.provider.toLowerCase() === "agy") {
      if (lower.includes("claude")) {
        return ["text", "image"];
      }
      if (lower.includes("gpt") || /\bo[134]\b/.test(lower)) {
        return ["text", "image"];
      }
      return ["text", "image", "audio", "video"];
    }
    if (lower.includes("claude")) {
      return ["text", "image"];
    }
    return ["text", "image"];
  }

  // pi-ai transport: ToolResultMessage supports text + image natively.
  const out = new Set<MediaModality>(["text"]);
  if (opts.piInput && opts.piInput.length > 0) {
    if (opts.piInput.includes("image")) {
      out.add("image");
    }
  } else if (
    lower.includes("claude") ||
    lower.includes("gemini") ||
    lower.includes("gpt-4") ||
    lower.includes("gpt-5") ||
    lower.includes("o3") ||
    lower.includes("o4")
  ) {
    out.add("image");
  }
  return Array.from(out);
}

export function mediaKindToModality(kind: MediaKind): MediaModality {
  return kind;
}

export function modelSupportsMedia(
  model: Pick<ModelInfo, "id" | "provider" | "transport" | "agentAlias" | "inputModalities"> | null | undefined,
  kind: MediaKind,
): boolean {
  if (!model) return false;
  const modalities =
    model.inputModalities && model.inputModalities.length > 0
      ? model.inputModalities
      : inferModelModalities(model);
  return modalities.includes(mediaKindToModality(kind));
}

export function findCapableModel(
  models: ModelInfo[],
  kind: MediaKind,
  exclude?: Pick<ModelInfo, "id" | "provider"> | null,
): ModelInfo | undefined {
  const candidates = models.filter((m) => {
    if (m.role === "researcher") return false;
    if (exclude && m.id === exclude.id && m.provider === exclude.provider) return false;
    return modelSupportsMedia(m, kind);
  });
  if (candidates.length === 0) return undefined;
  // Prefer Gemini / AGY models for rich media (video/audio), otherwise first capable model.
  return (
    candidates.find((m) => m.transport === "agy-acp" && m.id.toLowerCase().includes("gemini")) ??
    candidates.find((m) => m.id.toLowerCase().includes("gemini")) ??
    candidates[0]
  );
}

export function formatUnsupportedMediaHint(opts: {
  path: string;
  kind: MediaKind;
  mimeType: string;
  sizeBytes: number;
  currentModel?: Pick<ModelInfo, "displayName" | "agentAlias" | "id"> | null;
  capableModel?: Pick<ModelInfo, "id" | "displayName" | "agentAlias"> | null;
}): string {
  const modelLabel = opts.currentModel?.displayName || opts.currentModel?.agentAlias || opts.currentModel?.id || "Current model";
  const header = `Read ${opts.kind} ${opts.path} (${opts.mimeType}, ${formatSize(opts.sizeBytes)})`;
  const lines = [
    header,
    `[Note: ${modelLabel} does not natively support ${opts.kind} input, so raw ${opts.kind} bytes were not attached.]`,
  ];

  if (opts.capableModel) {
    lines.push(
      `You can delegate inspection to a ${opts.kind}-capable model with:`,
      `  tc delegate --model ${opts.capableModel.id} "Use tc read on ${opts.path} and describe its contents in detail."`,
    );
  } else if (opts.kind === "video") {
    lines.push(
      `No native video-capable model is currently configured. You can extract keyframes with ffmpeg (e.g. \`ffmpeg -i "${opts.path}" -vf fps=1 frame_%02d.png\`) and inspect them with \`tc read\`.`,
    );
  } else if (opts.kind === "audio") {
    lines.push(
      `No native audio-capable model is currently configured. You can inspect metadata with \`ffprobe "${opts.path}"\` or transcribe it with a local speech-to-text tool if installed.`,
    );
  } else {
    lines.push(
      `No native image-capable model is currently configured.`,
    );
  }

  return lines.join("\n");
}
