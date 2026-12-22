import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatSection, DaemonEvent, SectionAuthor, ToolRunInfo } from "@teacode/protocol";
import type { StreamChunk } from "../models/types.ts";
import type { SessionStore } from "../storage/session-store.ts";
import { getSessionTmpDir, toDisplayPath } from "../storage/paths.ts";
import type { OpenSections, SectionTarget } from "./open-sections.ts";

type ExternalToolUpdate = Extract<StreamChunk, { type: "external_tool_update" }>;

/** A tool the agent ran itself (a vendor agent's own tools), as its card stands. */
export interface ExternalToolRun {
  info: ToolRunInfo;
  logPath: string;
  emittedOutputLen: number;
  finished: boolean;
}

/** One reply of a step, as written. */
export interface WrittenSegment {
  section: ChatSection;
  text: string;
}

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

/**
 * What one model step says and runs, written as it happens: its text as
 * replies (sections) and the tools the agent ran itself as tool cards, in the
 * order they came. A vendor agent's turn is one step that can say something,
 * run tools, then say more: each stretch of text is its own reply, written
 * (and so timestamped) before the next tool starts, so a transcript shows
 * text, tools and text in the order they happened.
 *
 * Keyed by session and subagent, so anything streaming an agent's output into
 * a transcript (a vendor agent's own subagents too) can feed it through here.
 */
export class StepWriter {
  /** The replies written so far this step, in order. */
  readonly written: WrittenSegment[] = [];
  /** Tools the agent ran itself this step, by id. */
  readonly tools = new Map<string, ExternalToolRun>();
  private open: { target: SectionTarget; text: string; createdAt: string } | null = null;

  constructor(
    private readonly deps: {
      store: SessionStore;
      emit: (event: DaemonEvent) => void;
      /** The turn's replies streamed but not yet written (written however the turn ends). */
      openSections: OpenSections;
      sessionId: string;
      subagentId?: string;
      author: SectionAuthor;
    },
  ) {}

  /** The reply streaming now, if any. */
  get openTarget(): SectionTarget | null {
    return this.open?.target ?? null;
  }

  /** Everything the step said: its replies joined by a blank line (one reply as it was written). */
  get text(): string {
    const parts = this.written.map((w) => w.text);
    if (this.open) parts.push(this.open.text);
    if (parts.length <= 1) return parts[0] ?? "";
    return parts
      .map((p) => p.trim())
      .filter(Boolean)
      .join("\n\n");
  }

  /** The step's last reply (its final answer when no tool calls follow). */
  get last(): WrittenSegment | null {
    return this.written[this.written.length - 1] ?? null;
  }

  get sectionIds(): string[] {
    return this.written.map((w) => w.section.id);
  }

  async textDelta(delta: string): Promise<void> {
    const { store, sessionId, subagentId } = this.deps;
    if (!this.open) {
      const target = await store.allocateNextSectionPath(sessionId, subagentId);
      this.open = { target, text: "", createdAt: new Date().toISOString() };
    }
    this.open.text += delta;
    this.deps.openSections.update({ ...this.open, author: this.deps.author });
    this.deps.emit({
      type: "section.delta",
      sessionId,
      sectionId: this.open.target.id,
      displayPath: this.open.target.displayPath,
      delta,
      author: this.deps.author,
      subagentId,
      createdAt: this.open.createdAt,
    });
  }

  /**
   * The reply streaming now is complete: write it, so what follows (a tool,
   * the next message) comes after it. Nothing open: nothing to do. Only
   * blank space: it is dropped, not written.
   */
  async closeText(): Promise<WrittenSegment | null> {
    const open = this.open;
    if (!open) return null;
    this.open = null;
    const { store, sessionId, subagentId } = this.deps;
    if (!open.text.trim()) {
      this.deps.openSections.settle(open.target.id);
      this.deps.emit({ type: "section.dropped", sessionId, sectionId: open.target.id, subagentId });
      return null;
    }
    const section = await store.writeSection(sessionId, open.text, {
      author: this.deps.author,
      subagentId,
      preallocated: open.target,
    });
    this.deps.openSections.settle(open.target.id);
    this.deps.emit({ type: "section.updated", sessionId, section });
    const seg = { section, text: open.text };
    this.written.push(seg);
    return seg;
  }

  /** The reply streaming now is never written (cut off before saying anything usable). */
  dropOpen(): void {
    const open = this.open;
    if (!open) return;
    this.open = null;
    this.deps.openSections.settle(open.target.id);
    this.deps.emit({ type: "section.dropped", sessionId: this.deps.sessionId, sectionId: open.target.id, subagentId: this.deps.subagentId });
  }

  /** A tool the agent runs itself started or changed: its card, log and output. */
  async externalTool(chunk: ExternalToolUpdate): Promise<void> {
    const { store, sessionId, subagentId } = this.deps;
    let ext = this.tools.get(chunk.id);
    // A new tool: what was said before it is a reply of its own, before it.
    if (!ext) await this.closeText();
    const tmpDir = getSessionTmpDir(store.paths, sessionId, subagentId);
    const safeId = chunk.id.replace(/[^a-zA-Z0-9._-]/g, "_");
    let imagePath = chunk.imagePath;
    if (!imagePath && chunk.imageData && !ext?.info.imagePath) {
      await mkdir(tmpDir, { recursive: true });
      const fileExt = IMAGE_EXT[chunk.imageData.mimeType.toLowerCase()] ?? "png";
      const imgFile = join(tmpDir, `${safeId}.${fileExt}`);
      await writeFile(imgFile, new Uint8Array(Buffer.from(chunk.imageData.base64, "base64"))).catch(() => {});
      imagePath = imgFile;
    }
    // A picture the tool showed is the card's media, as for teacode's own tools.
    const media = imagePath ? { imagePath, mediaPath: imagePath, mediaKind: "image" as const } : {};

    if (!ext) {
      await mkdir(tmpDir, { recursive: true });
      const logPath = join(tmpDir, `${safeId}.log`);
      const info: ToolRunInfo = {
        id: chunk.id,
        sessionId,
        tool: chunk.name,
        title: chunk.title,
        status: chunk.status,
        command: chunk.command,
        logPath: toDisplayPath(store.paths, logPath),
        ...media,
        exitCode: chunk.exitCode,
        path: chunk.path,
        diff: chunk.diff,
        addedLines: chunk.addedLines,
        removedLines: chunk.removedLines,
        detail: chunk.detail,
        startedAt: new Date().toISOString(),
        ...(chunk.review ? { review: chunk.review } : {}),
        ...(chunk.canBackground ? { canBackground: true } : {}),
      };
      ext = { info, logPath, emittedOutputLen: 0, finished: false };
      this.tools.set(chunk.id, ext);
      await store.appendLog(sessionId, { type: "tool_state", tool: info }, subagentId);
      this.deps.emit({ type: "tool.started", sessionId, tool: info, subagentId });
    } else {
      ext.info.title = chunk.title || ext.info.title;
      if (chunk.command) ext.info.command = chunk.command;
      if (imagePath && !ext.info.imagePath) Object.assign(ext.info, media);
      if (chunk.exitCode !== undefined) ext.info.exitCode = chunk.exitCode;
      if (chunk.path) ext.info.path = chunk.path;
      if (chunk.diff) {
        ext.info.diff = chunk.diff;
        ext.info.addedLines = chunk.addedLines;
        ext.info.removedLines = chunk.removedLines;
      }
      if (chunk.detail) ext.info.detail = chunk.detail;
      if (chunk.review) ext.info.review = chunk.review;
      if (chunk.name && chunk.name !== ext.info.tool) ext.info.tool = chunk.name;
      // No longer movable to the background (it was moved, as a subagent's card stays "running"): clients drop the item.
      if (ext.info.canBackground && !chunk.canBackground && chunk.status === "running" && !chunk.backgrounded && !ext.finished) {
        delete ext.info.canBackground;
        await store.appendLog(sessionId, { type: "tool_state", tool: ext.info }, subagentId);
        this.deps.emit({ type: "tool.started", sessionId, tool: ext.info, subagentId });
      }
    }

    if (chunk.output && chunk.output.length > ext.emittedOutputLen) {
      const delta = chunk.output.slice(ext.emittedOutputLen);
      ext.emittedOutputLen = chunk.output.length;
      await writeFile(ext.logPath, chunk.output, "utf8").catch(() => {});
      this.deps.emit({ type: "tool.output", sessionId, toolId: chunk.id, chunk: delta, subagentId });
    }

    // Moved to the background: it runs on after the turn (and shows with the running tasks).
    if (chunk.backgrounded && chunk.status === "running" && !ext.finished && ext.info.status !== "backgrounded") {
      ext.info = { ...ext.info, status: "backgrounded" };
      await store.appendLog(sessionId, { type: "tool_state", tool: ext.info }, subagentId);
      this.deps.emit({ type: "tool.backgrounded", sessionId, toolId: chunk.id, logPath: ext.info.logPath ?? "", subagentId });
    }

    if (chunk.status !== "running" && !ext.finished) {
      ext.finished = true;
      ext.info = {
        ...ext.info,
        status: chunk.status,
        exitCode: chunk.status === "interrupted" ? undefined : (chunk.exitCode ?? (chunk.status === "failed" ? 1 : 0)),
        finishedAt: new Date().toISOString(),
      };
      if (chunk.output) await writeFile(ext.logPath, chunk.output, "utf8").catch(() => {});
      await store.appendLog(sessionId, { type: "tool_state", tool: ext.info }, subagentId);
      this.deps.emit({ type: "tool.finished", sessionId, tool: ext.info, subagentId });
    }
  }
}
