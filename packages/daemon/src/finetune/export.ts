// Accepted pairs as Hugging Face TRL's conversational preference format (one
// JSON object a line), what DPOTrainer reads (huggingface.co/docs/trl/dataset_formats,
// "Preference", explicit prompt; "Tool calling"):
//
//   {"prompt":   [{"role":"system","content":…}, {"role":"user","content":…},
//                 {"role":"assistant","tool_calls":[{"type":"function","function":{"name":…,"arguments":{…}}}]},
//                 {"role":"tool","name":…,"content":…}, …],
//    "chosen":   [{"role":"assistant","content":<the rewrite>}],
//    "rejected": [{"role":"assistant","content":<the model's final text>}],
//    "tools":    [{"type":"function","function":{"name":…,"description":…,"parameters":{…}}}]}
//
// Final text only: the pair differs in the answer, not in how it got there.
// `includeThinking` puts the model's reasoning on its assistant messages as
// `thinking` (the key TRL's docs give it): the turn's own on both completions,
// so they still differ only in the answer. `dropToolSteps` leaves tool calls
// and results out of the prompt (and the `tools` column with them).

import type { FineTuneMessage, FineTuneTool } from "@teacode/protocol";
import type { FineTuneRecord, FineTuneStore } from "./store.ts";

export interface ExportOptions {
  /** Only this model's pairs (`provider/id`): a LoRA is trained per base model. */
  model?: string;
  includeThinking?: boolean;
  dropToolSteps?: boolean;
}

export interface TrlPreferenceRow {
  prompt: FineTuneMessage[];
  chosen: FineTuneMessage[];
  rejected: FineTuneMessage[];
  tools?: FineTuneTool[];
}

function promptFor(rec: FineTuneRecord, opts: ExportOptions): FineTuneMessage[] {
  const out: FineTuneMessage[] = [];
  for (const m of rec.prompt) {
    if (m.role === "tool") {
      if (!opts.dropToolSteps) out.push({ role: "tool", name: m.name, content: m.content });
      continue;
    }
    if (m.role !== "assistant") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const calls = opts.dropToolSteps ? undefined : m.tool_calls;
    const thinking = opts.includeThinking && m.thinking ? m.thinking : undefined;
    // A step that only called tools is nothing without them.
    if (!calls?.length && !m.content && !thinking) continue;
    out.push({
      role: "assistant",
      ...(m.content || !calls?.length ? { content: m.content ?? "" } : {}),
      ...(calls?.length ? { tool_calls: calls } : {}),
      ...(thinking ? { thinking } : {}),
    });
  }
  // Without tool steps, two assistant texts can meet: one message, as a chat template expects.
  const merged: FineTuneMessage[] = [];
  for (const m of out) {
    const prev = merged[merged.length - 1];
    if (opts.dropToolSteps && prev?.role === "assistant" && m.role === "assistant") {
      merged[merged.length - 1] = {
        role: "assistant",
        content: [prev.content, m.content].filter(Boolean).join("\n\n"),
        ...(prev.thinking || m.thinking ? { thinking: [prev.thinking, m.thinking].filter(Boolean).join("\n\n") } : {}),
      };
    } else merged.push(m);
  }
  // The turn's own words before its tool calls, without them: the prompt ends where the user's does.
  if (opts.dropToolSteps) while (merged.length > 1 && merged[merged.length - 1]!.role === "assistant") merged.pop();
  return merged;
}

/** One record as a TRL conversational preference row. */
export function trlRow(rec: FineTuneRecord, opts: ExportOptions = {}): TrlPreferenceRow {
  const thinking = opts.includeThinking && rec.thinking ? { thinking: rec.thinking } : {};
  const prompt = promptFor(rec, opts);
  const usesTools = prompt.some((m) => m.role === "tool" || (m.role === "assistant" && m.tool_calls?.length));
  return {
    prompt,
    chosen: [{ role: "assistant", content: rec.chosen, ...thinking }],
    rejected: [{ role: "assistant", content: rec.rejected, ...thinking }],
    // The tools the model was offered: what its chat template lists, and what the prompt's calls name.
    ...(!opts.dropToolSteps && (usesTools || rec.tools.length) ? { tools: rec.tools } : {}),
  };
}

/** The accepted pairs (oldest first) as JSONL. */
export function exportJsonl(store: FineTuneStore, opts: ExportOptions = {}): { jsonl: string; rows: number } {
  const recs = store.list({ status: "accepted", ...(opts.model ? { model: opts.model } : {}) }).reverse();
  const lines = recs.map((r) => JSON.stringify(trlRow(r, opts)));
  return { jsonl: lines.length ? `${lines.join("\n")}\n` : "", rows: lines.length };
}

/** `teacode-dpo-<model>-<date>.jsonl` */
export function exportFileName(model: string | undefined, now = new Date()): string {
  const tag = (model ?? "all-models").replace(/[^\w.-]+/g, "_").slice(0, 80);
  return `teacode-dpo-${tag}-${now.toISOString().slice(0, 10)}.jsonl`;
}
