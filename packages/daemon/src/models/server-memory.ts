import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../storage/atomic-write.ts";
import type { DiscoveredModel, RememberedModels } from "./openai-compat.ts";

/**
 * `<home>/model-servers.json`: the models of the servers teacode starts itself, as they last
 * listed them, so they can be picked while the server is down (also right after the daemon starts).
 */
export function serverMemoryIn(home: string): RememberedModels {
  const path = join(home, "model-servers.json");
  let writing: Promise<void> = Promise.resolve();
  return {
    load() {
      try {
        const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        const out: Record<string, DiscoveredModel[]> = {};
        for (const [id, rows] of Object.entries(raw && typeof raw === "object" ? raw : {})) {
          if (Array.isArray(rows) && rows.length > 0 && rows.every(isModel)) out[id] = rows;
        }
        return out;
      } catch {
        // Missing or unreadable: learned again when each server next runs.
        return {};
      }
    },
    save(models) {
      const text = `${JSON.stringify(models, null, 2)}\n`;
      writing = writing.then(() => writeFileAtomic(path, text)).catch(() => {});
    },
  };
}

function isModel(row: unknown): row is DiscoveredModel {
  const r = row as Partial<DiscoveredModel> | null;
  return Boolean(
    r &&
      typeof r === "object" &&
      typeof r.id === "string" &&
      typeof r.name === "string" &&
      typeof r.contextWindow === "number" &&
      typeof r.maxTokens === "number" &&
      Array.isArray(r.input),
  );
}
