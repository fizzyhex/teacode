import type { APIMessageTopLevelComponent } from "discord-api-types/v10";

export interface RenderedMessage {
  components: APIMessageTopLevelComponent[];
  /** Local files to upload, referenced as `attachment://<name>`. */
  attachments: { name: string; path: string }[];
  /** The adapter rasterizes `source` to `<name>` (a .webp) or re-renders the message using `fallback`. */
  rasterJobs: { name: string; kind: "svg" | "mermaid"; source: string; fallback: string; fallbackFile?: { name: string; path: string } }[];
}
