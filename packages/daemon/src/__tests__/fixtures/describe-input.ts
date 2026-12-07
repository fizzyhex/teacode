// Shared by the mock vendor agents: summarises the prompt content they were sent
// (text, inline images, local image paths) so tests can check what reached the "model".
import { readFileSync } from "node:fs";

export interface InputSummary {
  type: string;
  text?: string;
  mimeType?: string;
  bytes?: number;
  width?: number;
  height?: number;
  path?: string;
}

async function imageInfo(bytes: Uint8Array): Promise<{ width: number; height: number; format: string }> {
  return new Bun.Image(bytes).metadata();
}

export async function describeInput(blocks: Array<Record<string, any>>): Promise<InputSummary[]> {
  const out: InputSummary[] = [];
  for (const b of blocks) {
    if (b.type === "text") {
      out.push({ type: "text", text: String(b.text) });
    } else if (b.type === "image" && typeof b.data === "string") {
      // ACP image block
      const bytes = new Uint8Array(Buffer.from(b.data, "base64"));
      const md = await imageInfo(bytes);
      out.push({ type: "image", mimeType: b.mimeType, bytes: bytes.length, width: md.width, height: md.height });
    } else if (b.type === "image" && b.source?.type === "base64") {
      // Anthropic image block
      const bytes = new Uint8Array(Buffer.from(b.source.data, "base64"));
      const md = await imageInfo(bytes);
      out.push({ type: "image", mimeType: b.source.media_type, bytes: bytes.length, width: md.width, height: md.height });
    } else if (b.type === "localImage") {
      const bytes = new Uint8Array(readFileSync(b.path));
      const md = await imageInfo(bytes);
      out.push({ type: "localImage", path: b.path, mimeType: `image/${md.format}`, bytes: bytes.length, width: md.width, height: md.height });
    } else {
      out.push({ type: String(b.type) });
    }
  }
  return out;
}
