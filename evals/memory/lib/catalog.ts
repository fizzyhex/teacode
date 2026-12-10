import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TASKS_DIR } from "./paths.ts";

export interface Task {
  id: string;
  phase: "A" | "B";
  family: "F1" | "F2" | "F3" | "F4" | "F5";
  ticket: string;
  title: string;
  overlays: string[];
  /** B04/B05: the task changes the environment under the agent (a Phase B drift task). */
  drift?: string;
  prompt: string;
  params: Record<string, unknown>;
}

export function loadCatalog(): Task[] {
  const raw = JSON.parse(readFileSync(join(TASKS_DIR, "catalog.json"), "utf8")) as { tasks: Task[] };
  return raw.tasks;
}

export function taskById(id: string): Task {
  const t = loadCatalog().find((x) => x.id === id);
  if (!t) throw new Error(`Unknown task ${id}. Known: ${loadCatalog().map((x) => x.id).join(", ")}`);
  return t;
}
