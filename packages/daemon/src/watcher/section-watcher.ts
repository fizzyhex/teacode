import chokidar, { type FSWatcher } from "chokidar";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, relative, sep } from "node:path";
import type { ChatSection } from "@teacode/protocol";
import { getSessionChatDir, isAskFileName, toDisplayPath, type StoragePaths } from "../storage/paths.ts";

export type SectionChangeCallback = (sessionId: string, section: ChatSection) => void;

/**
 * Watches `~/.chat/<sessionId>` (including `sub-*` folders) for live markdown edits—whether
 * made by the agent via `shell`, the user toggling a checkbox, or an external editor.
 */
export class SectionWatcher {
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly paths: StoragePaths,
    private readonly isPinned: (sessionId: string, filePath: string, displayPath: string) => boolean,
    private readonly onSectionChanged: SectionChangeCallback,
  ) {}

  watchSession(sessionId: string): void {
    if (this.watchers.has(sessionId)) return;

    const dir = getSessionChatDir(this.paths, sessionId);
    const watcher = chokidar.watch(dir, {
      ignoreInitial: true,
      depth: 2,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 25,
      },
    });

    const handleFile = (filePath: string) => {
      if (!filePath.endsWith(".md") || isAskFileName(basename(filePath))) return;
      // Sections live at the top level or in a `sub-*` folder; anything else
      // (the user's `notes/`, say) is not a response.
      const parent = relative(dir, dirname(filePath));
      if (parent && !(parent.startsWith("sub-") && !parent.includes(sep))) return;

      const existing = this.timers.get(filePath);
      if (existing) clearTimeout(existing);

      const timer = setTimeout(async () => {
        this.timers.delete(filePath);
        try {
          const content = await readFile(filePath, "utf8");
          const info = await stat(filePath);
          const displayPath = toDisplayPath(this.paths, filePath);
          const relDir = relative(dir, dirname(filePath));
          const subagentId =
            relDir && relDir.startsWith("sub-") ? relDir.split(sep)[0]!.slice(4) : undefined;

          const section: ChatSection = {
            id: basename(filePath, ".md"),
            path: filePath,
            displayPath,
            content,
            pinned: this.isPinned(sessionId, filePath, displayPath),
            subagentId,
            createdAt: info.birthtime.toISOString(),
            updatedAt: info.mtime.toISOString(),
          };
          this.onSectionChanged(sessionId, section);
        } catch {
          // File may have been deleted mid-debounce
        }
      }, 40);

      this.timers.set(filePath, timer);
    };

    watcher.on("add", handleFile);
    watcher.on("change", handleFile);

    this.watchers.set(sessionId, watcher);
  }

  async unwatchSession(sessionId: string): Promise<void> {
    const watcher = this.watchers.get(sessionId);
    if (!watcher) return;
    this.watchers.delete(sessionId);
    await watcher.close();
  }

  async closeAll(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(Array.from(this.watchers.values()).map((w) => w.close()));
    this.watchers.clear();
  }
}
