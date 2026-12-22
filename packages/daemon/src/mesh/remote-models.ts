/**
 * Models on linked devices.
 *
 *  - API models (pi-ai, OpenAI-compatible servers) are "remote-stream": the
 *    peer runs one model call per `model.stream` and streams the chunks back;
 *    tools still run here, in the local agent loop.
 *  - Vendor agents (Claude Code, Codex, ACP, Antigravity) are "remote-session":
 *    they work on the peer's files, so choosing one opens a session there
 *    (`session.create { device }`) instead of streaming.
 *
 * Remote rows use `provider = "remote:<deviceId>:<peerProvider>"`.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  DaemonEvent,
  DeviceRef,
  ModelInfo,
  WireMedia,
  WireMessage,
  WireStreamChunk,
  WireStreamRequest,
} from "@teacode/protocol";
import type {
  CanonicalMessage,
  ModelProviderAdapter,
  StreamChunk,
  StreamRequest,
  ToolResultMedia,
} from "../models/types.ts";
import type { PeerLink } from "./peer-link.ts";

export const REMOTE_PROVIDER_PREFIX = "remote:";

export function remoteProviderId(deviceId: string, provider: string): string {
  return `${REMOTE_PROVIDER_PREFIX}${deviceId}:${provider}`;
}

/** `remote:<deviceId>:<provider>` → its parts (the provider may itself contain ':'). */
export function parseRemoteProvider(provider: string): { deviceId: string; provider: string } | null {
  if (!provider.startsWith(REMOTE_PROVIDER_PREFIX)) return null;
  const rest = provider.slice(REMOTE_PROVIDER_PREFIX.length);
  const i = rest.indexOf(":");
  if (i <= 0 || i === rest.length - 1) return null;
  return { deviceId: rest.slice(0, i), provider: rest.slice(i + 1) };
}

const SESSION_TRANSPORTS = new Set(["acp", "claude-code", "codex-app-server", "agy-acp"]);

/**
 * A peer's `models.list` as rows here: only its own usable models (not its
 * remote rows, setup placeholders or synthetic helper roles).
 */
export function toRemoteRows(models: readonly ModelInfo[], device: DeviceRef): ModelInfo[] {
  return models
    .filter(
      (m) =>
        m.transport !== "remote" &&
        !m.device &&
        !m.placeholder &&
        m.role !== "researcher" &&
        m.role !== "licensing",
    )
    .map(({ nickname: _peerNickname, ...m }) => ({
      // The peer's own nicknames stay there: this daemon's store names its rows.
      ...m,
      provider: remoteProviderId(device.id, m.provider),
      transport: "remote" as const,
      device: { id: device.id, name: device.name },
      runsOn: SESSION_TRANSPORTS.has(m.transport) ? ("remote-session" as const) : ("remote-stream" as const),
    }));
}

// ---------------------------------------------------------------------------
// Wire <-> native requests
// ---------------------------------------------------------------------------

async function mediaToWire(media: ToolResultMedia[] | undefined): Promise<WireMedia[] | undefined> {
  if (!media?.length) return undefined;
  const out: WireMedia[] = [];
  for (const m of media) {
    try {
      const bytes = await readFile(m.path);
      out.push({ kind: m.kind, mimeType: m.mimeType, base64: bytes.toString("base64"), name: m.path.split(/[\\/]/).pop() });
    } catch {
      // A file that's gone is left out; the text still says it was attached.
    }
  }
  return out;
}

/** A local StreamRequest for a remote row, as the peer will run it (media inlined). */
export async function toWireRequest(req: StreamRequest, peerProvider: string): Promise<WireStreamRequest> {
  const messages: WireMessage[] = [];
  for (const m of req.messages) {
    if (m.role === "user") {
      messages.push({ role: "user", content: m.content, media: await mediaToWire(m.media) });
    } else if (m.role === "assistant") {
      // A measurement of this very model travels under the name the peer knows it by.
      const usage = m.usage?.model === `${req.model.provider}/${req.model.id}` ? { ...m.usage, model: `${peerProvider}/${req.model.id}` } : undefined;
      // So does signed thinking: the peer sends it back only to the model's own provider.
      const own = m.model === `${req.model.provider}/${req.model.id}`;
      messages.push({
        role: "assistant",
        content: m.content,
        thinking: m.thinking,
        ...(own && m.thinkingBlocks?.length ? { thinkingBlocks: m.thinkingBlocks, model: `${peerProvider}/${req.model.id}` } : {}),
        toolCalls: m.toolCalls,
        ...(usage ? { usage } : {}),
      });
    } else {
      messages.push({
        role: "toolResult",
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        content: m.content,
        isError: m.isError,
        media: await mediaToWire(m.media),
      });
    }
  }
  return {
    model: { provider: peerProvider, id: req.model.id },
    systemPrompt: req.systemPrompt,
    messages,
    tools: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    reasoning: req.reasoning,
    sessionKey: req.sessionKey,
    role: req.role,
    ...(req.adapters ? { adapters: req.adapters } : {}),
  };
}

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "video/mp4": "mp4",
  "application/pdf": "pdf",
};

/**
 * The peer side: a WireStreamRequest as messages its adapters can read. Media
 * are written under `mediaDir` (removed by `cleanup`).
 */
export async function fromWireRequest(
  wire: WireStreamRequest,
  mediaDir: string,
): Promise<{ messages: CanonicalMessage[]; cleanup: () => Promise<void> }> {
  let written = false;
  let n = 0;
  const toMedia = async (media: WireMedia[] | undefined): Promise<ToolResultMedia[] | undefined> => {
    if (!media?.length) return undefined;
    if (!written) {
      await mkdir(mediaDir, { recursive: true });
      written = true;
    }
    const out: ToolResultMedia[] = [];
    for (const m of media) {
      const safeName = (m.name ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(-80);
      const path = join(mediaDir, `${n++}-${safeName || `media.${EXT[m.mimeType] ?? "bin"}`}`);
      await writeFile(path, Buffer.from(m.base64, "base64"));
      out.push({ kind: m.kind, mimeType: m.mimeType, path });
    }
    return out;
  };
  const messages: CanonicalMessage[] = [];
  for (const m of wire.messages) {
    if (m.role === "user") messages.push({ role: "user", content: m.content, media: await toMedia(m.media) });
    else if (m.role === "assistant") messages.push(m);
    else messages.push({ ...m, media: await toMedia(m.media) });
  }
  return {
    messages,
    cleanup: async () => {
      if (written) await rm(mediaDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** A chunk as it may cross to another machine: local file paths mean nothing there. */
export function chunkToWire(chunk: StreamChunk): WireStreamChunk {
  if (chunk.type === "external_tool_update" && chunk.imagePath) {
    const { imagePath: _p, ...rest } = chunk;
    return rest;
  }
  return chunk;
}

// ---------------------------------------------------------------------------
// The client-side adapter
// ---------------------------------------------------------------------------

/** Streams remote-stream rows through the peer link (`model.stream`). */
export class RemoteModelAdapter implements ModelProviderAdapter {
  constructor(private readonly linkFor: (deviceId: string) => PeerLink | null) {}

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const parsed = parseRemoteProvider(req.model.provider);
    if (!parsed) {
      yield { type: "error", message: `${req.model.displayName} isn't a model on a linked device.` };
      return;
    }
    const deviceName = req.model.device?.name ?? parsed.deviceId;
    if (req.model.runsOn === "remote-session") {
      yield {
        type: "error",
        message: `${req.model.displayName} runs on ${deviceName}: start a session on ${deviceName} to use it.`,
      };
      return;
    }
    const link = this.linkFor(parsed.deviceId);
    if (!link?.isOpen) {
      yield { type: "error", message: `${deviceName} is offline, so ${req.model.displayName} can't answer.` };
      return;
    }

    const requestId = randomUUID();
    const queue: StreamChunk[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    const push = (c: StreamChunk) => {
      queue.push(c);
      if (c.type === "done" || c.type === "error") finished = true;
      wake?.();
    };
    const offEvent = link.onEvent((ev: DaemonEvent) => {
      if (ev.type === "model.chunk" && ev.requestId === requestId) push(ev.chunk as StreamChunk);
    });
    const offStatus = link.onStatus((s) => {
      if (s !== "open" && !finished) push({ type: "error", message: `Lost the connection to ${deviceName}.` });
    });
    const onAbort = () => {
      void link.call("model.stream.cancel", { requestId }).catch(() => {});
      if (!finished) push({ type: "done", stopReason: "aborted" });
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (req.signal?.aborted) {
        onAbort();
      } else {
        const wire = await toWireRequest(req, parsed.provider);
        await link.call("model.stream", { requestId, request: wire });
      }
      while (true) {
        if (queue.length === 0) {
          if (finished) break;
          await new Promise<void>((r) => (wake = r));
          wake = null;
          continue;
        }
        const chunk = queue.shift()!;
        yield chunk;
        if (chunk.type === "done" || chunk.type === "error") break;
      }
    } catch (err) {
      yield { type: "error", message: err instanceof Error ? err.message : String(err) };
    } finally {
      offEvent();
      offStatus();
      req.signal?.removeEventListener("abort", onAbort);
      if (!finished) void link.call("model.stream.cancel", { requestId }).catch(() => {});
    }
  }
}
