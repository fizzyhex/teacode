import { useRef, useState } from "preact/hooks";
import { reconcilePills, toCanonical } from "@teacode/protocol/mentions";
import { displayOf, settleSelection, type DisplayText } from "../lib/pills.ts";
import { activeSession, models } from "../state/store.ts";

interface PillFieldProps {
  /** Canonical text (handles); read once, when the field opens. */
  value: string;
  /** Called with the canonical text after each edit. */
  onChange: (canonical: string) => void;
  multiline?: boolean;
  class?: string;
  rows?: number;
  ariaLabel?: string;
  onKeyDown?: (e: KeyboardEvent) => void;
}

/**
 * A plain text field for editing a sent or scheduled message: model handles
 * read as their labels (`@Opus 5.5`) and stay atomic, and the canonical text
 * goes back out.
 */
export function PillField({ value, onChange, multiline, class: cls, rows, ariaLabel, onKeyDown }: PillFieldProps) {
  const [d, setD] = useState<DisplayText>(() => displayOf(value, models.value, activeSession.value?.subagents));
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null);

  const onInput = (e: Event) => {
    const el = e.currentTarget as HTMLTextAreaElement;
    const r = reconcilePills(d, el.value, el.selectionStart ?? undefined);
    if (r.text !== el.value) {
      el.value = r.text;
      el.setSelectionRange(r.cursor, r.cursor);
    }
    setD({ text: r.text, pills: r.pills });
    onChange(toCanonical(r.text, r.pills));
  };
  const settle = () => {
    const el = ref.current;
    if (!el) return;
    const s = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? s;
    const r = settleSelection(d.pills, s, end);
    if (r.start !== s || r.end !== end) el.setSelectionRange(r.start, r.end);
  };

  const common = {
    ref,
    class: cls,
    value: d.text,
    "aria-label": ariaLabel,
    onInput,
    onKeyDown,
    onKeyUp: settle,
    onClick: settle,
  };
  return multiline ? <textarea {...common} rows={rows} /> : <input type="text" {...common} />;
}
