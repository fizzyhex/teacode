// "Rename" from a session's menu (desktop: Rename / F2): session.rename,
// owner only. Cleared, the session goes back to its automatic title.

import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { rpc } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useEscape } from "./useDismiss.ts";

export const renamingSession = signal<{ id: string; title: string } | null>(null);

export function RenameSessionDialog() {
  const target = renamingSession.value;
  const close = () => {
    renamingSession.value = null;
  };
  useEscape(target !== null, close);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!target) return;
    setTitle(target.title);
    setError(null);
    setBusy(false);
    // Ready to type over: the whole title selected.
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [target]);

  if (!target) return null;

  const save = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    try {
      await rpc.call("session.rename", { id: target.id, title: title.trim() });
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't rename that session.");
      setBusy(false);
    }
  };

  return (
    <div class="modal-backdrop" onClick={close}>
      <div class="modal-sheet" role="dialog" aria-label="Rename session" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title">Rename session</h2>
          <button type="button" class="icon-btn" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <form class="modal-body" onSubmit={save}>
          <input
            ref={inputRef}
            class="input"
            value={title}
            maxLength={200}
            placeholder="Automatic title"
            aria-label="Session title"
            onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
          />
          {error && (
            <div class="alert alert-red" role="alert">
              <Icon name="warning" />
              <span>{error}</span>
            </div>
          )}
          <div class="modal-actions">
            <button type="submit" class="btn btn-primary" disabled={busy}>
              {busy ? "Saving…" : "Rename"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
