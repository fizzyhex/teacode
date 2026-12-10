import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MEMORY_EVAL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(MEMORY_EVAL_DIR, "..", "..");
export const FIXTURE_DIR = join(MEMORY_EVAL_DIR, "fixture", "ledgerlite");
export const TASKS_DIR = join(MEMORY_EVAL_DIR, "tasks");
export const CHECKER = join(MEMORY_EVAL_DIR, "checker", "check.py");
export const SOLUTIONS_DIR = join(MEMORY_EVAL_DIR, "solutions");
