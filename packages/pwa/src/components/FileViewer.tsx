// The read-only file viewer: a code or text file a path chip names, with
// line numbers and Tree-sitter colours, opened at the chip's `:line` or
// `:start-end` range (scrolled to and highlighted). Big files show their
// first lines and say so; a binary file goes to the device's own app
// instead. Read through /files, so guests keep their stricter rules.

import { clampLineRange, formatLineRange, viewerLangHint } from "@teacode/protocol/file-viewer";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { viewerMenu } from "../lib/context-menus.ts";
import { canUpgrade, upgradeHighlight } from "../lib/highlight.ts";
import { closeFileView, fileView, highlightLines, loadFileText, type ViewerLoad } from "../lib/viewer.ts";
import { storedAuth } from "../state/store.ts";
import { useContextMenu } from "./ContextMenu.tsx";
import { Icon } from "./Icon.tsx";
import { copyText, explainUnavailable, openSessionFile } from "./MessageBody.tsx";
import { useEscape } from "./useDismiss.ts";

export function FileViewer() {
  const view = fileView.value;
  useEscape(view !== null, closeFileView);
  const [load, setLoad] = useState<ViewerLoad | null>(null);
  const [colours, setColours] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLoad(null);
    if (!view) return;
    let live = true;
    void loadFileText(view.sessionId, view.path, storedAuth.value?.token ?? "").then((r) => {
      if (!live) return;
      if (r.kind === "binary") {
        // Not text: the device's own app, as before.
        closeFileView();
        void openSessionFile(view.sessionId, view.path);
        return;
      }
      if (r.kind === "unavailable") {
        closeFileView();
        explainUnavailable(r.reason);
        return;
      }
      setLoad(r);
    });
    return () => {
      live = false;
    };
  }, [view]);

  const lang = view ? viewerLangHint(view.path) : "";
  const lines = load?.kind === "text" ? load.lines : null;
  // Tree-sitter colours replace the quick ones once its grammar has loaded.
  useEffect(() => {
    if (!lines || !lang) return;
    const code = lines.join("\n");
    if (!canUpgrade(lang, code)) return;
    let live = true;
    void upgradeHighlight(lang, code).then((ok) => {
      if (ok && live) setColours((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [lines, lang]);

  const range = view && lines ? clampLineRange(view.range, lines.length) : null;
  const html = useMemo(() => {
    if (!lines) return "";
    const coloured = highlightLines(lang, lines);
    return coloured
      .map((code, i) => {
        const n = i + 1;
        const inRange = range !== null && n >= range[0] && n <= range[1];
        // No inline styles (the page's CSP refuses them): the gutter width is a variable on .fv-lines.
        return (
          `<div class="fv-row${inRange ? " is-range" : ""}" data-n="${n}">` +
          `<span class="fv-num">${n}</span>` +
          `<span class="fv-code">${code || " "}</span></div>`
        );
      })
      .join("");
  }, [lines, lang, range?.[0], range?.[1], colours]);

  // Open at the range: its first line a little below the top (or centred when it fits).
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !lines) return;
    if (!range) {
      body.scrollTop = 0;
      return;
    }
    const first = body.querySelector<HTMLElement>(`.fv-row[data-n="${range[0]}"]`);
    const last = body.querySelector<HTMLElement>(`.fv-row[data-n="${range[1]}"]`);
    if (!first || !last) return;
    const span = last.offsetTop + last.offsetHeight - first.offsetTop;
    const room = body.clientHeight;
    body.scrollTop = span < room ? first.offsetTop - (room - span) / 2 : first.offsetTop - 24;
  }, [lines, range?.[0], range?.[1]]);

  // Desktop: the viewer tab's menu, on its header.
  const headRef = useRef<HTMLDivElement>(null);
  useContextMenu(
    headRef,
    () => {
      const v = fileView.value;
      return v ? { label: "File", title: v.full, sessionId: v.sessionId, entries: viewerMenu({ path: v.path, full: v.full }) } : null;
    },
    { longPress: ".file-viewer-head" },
  );

  if (!view) return null;
  const title = view.display + (view.range ? formatLineRange(view.range) : "");

  return (
    <div class="modal-backdrop file-viewer-backdrop" onClick={closeFileView}>
      <div
        class="modal-sheet file-viewer"
        role="dialog"
        aria-label={`File ${view.display}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div ref={headRef} class="modal-header file-viewer-head">
          <Icon name="file" class="icon-sm file-viewer-ico" />
          <span class="file-viewer-path" title={view.full}>
            {title}
          </span>
          <button
            type="button"
            class="icon-btn"
            aria-label="Copy path"
            title="Copy path"
            onClick={() => void copyText(view.full, "Path copied.")}
          >
            <Icon name="copy" class="icon-sm" />
          </button>
          <button type="button" class="icon-btn" aria-label="Close" onClick={closeFileView}>
            <Icon name="x" />
          </button>
        </div>
        {load?.kind === "text" && load.truncated && (
          <div class="file-viewer-notice" role="note">
            Showing the first {load.lines.length.toLocaleString()} lines. Open it on the computer for the rest.
          </div>
        )}
        <div ref={bodyRef} class="file-viewer-body tc-code">
          {lines ? (
            <div
              class="fv-lines"
              style={{ "--fv-num-w": `${String(lines.length).length}ch` }}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : (
            <div class="file-viewer-loading shimmer-text">Opening…</div>
          )}
        </div>
      </div>
    </div>
  );
}
