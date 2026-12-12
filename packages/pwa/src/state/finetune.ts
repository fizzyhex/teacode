// Fine Tune's review in the Prose lab (owner only): the rewrites people sent
// from Discord ("Apps → Fine Tune"), to keep, edit then keep, or drop, and the
// accepted ones exported as TRL DPO JSONL.
import { signal } from "@preact/signals";
import { downloadText } from "../lib/finetune.ts";
import type { FineTuneExportResult, FineTuneListResult, FineTunePairInfo, FineTuneStatus } from "../lib/protocol.ts";
import { rpc, showToast } from "./store.ts";

export type FineTuneFilter = Exclude<FineTuneStatus, "replaced"> | "all";

export const ftFilter = signal<FineTuneFilter>("pending");
export const ftList = signal<FineTuneListResult | null>(null);
export const ftError = signal<string | null>(null);
export const ftBusy = signal<string | null>(null);
/** The export's model filter (`provider/id`; "" every model) and options. */
export const ftExport = signal<{ model: string; includeThinking: boolean; dropToolSteps: boolean }>({
  model: "",
  includeThinking: false,
  dropToolSteps: false,
});

const statusesFor = (f: FineTuneFilter): FineTuneStatus[] => (f === "all" ? ["pending", "accepted", "dropped", "replaced"] : [f]);

export async function loadFineTune(): Promise<void> {
  try {
    ftList.value = await rpc.call<FineTuneListResult>("finetune.list", { status: statusesFor(ftFilter.value) });
    ftError.value = null;
  } catch (err) {
    ftError.value = err instanceof Error ? err.message : "Could not load the rewrites.";
  }
}

export function setFineTuneFilter(f: FineTuneFilter): void {
  ftFilter.value = f;
  void loadFineTune();
}

/** Keep (with `chosen`: the owner's edit) or drop a pair. */
export async function reviewPair(pair: FineTunePairInfo, action: "keep" | "drop", chosen?: string): Promise<boolean> {
  ftBusy.value = pair.id;
  try {
    await rpc.call<FineTunePairInfo>("finetune.review", { id: pair.id, action, ...(chosen !== undefined ? { chosen } : {}) });
    await loadFineTune();
    return true;
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not save the review.");
    return false;
  } finally {
    ftBusy.value = null;
  }
}

export async function exportForDpo(): Promise<void> {
  const opts = ftExport.value;
  ftBusy.value = "export";
  try {
    const res = await rpc.call<FineTuneExportResult>("finetune.export", {
      ...(opts.model ? { model: opts.model } : {}),
      includeThinking: opts.includeThinking,
      dropToolSteps: opts.dropToolSteps,
    });
    if (res.rows === 0) {
      showToast("No accepted pairs to export.");
      return;
    }
    downloadText(res.fileName, res.jsonl);
    showToast(`Exported ${res.rows} pair${res.rows === 1 ? "" : "s"}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not export.");
  } finally {
    ftBusy.value = null;
  }
}
