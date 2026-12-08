// Code that outgrows plain text: Tree-sitter colours (lib/highlight.ts) and
// mermaid diagrams (lib/mermaid.ts), both loaded on first use.

import { useEffect, useState } from "preact/hooks";
import { canUpgrade, escapeHtml, highlightToHtml, sniffOutputLang, upgradeHighlight } from "../lib/highlight.ts";
import { renderMermaid } from "../lib/mermaid.ts";
import { Icon } from "./Icon.tsx";

/** Recolours rendered code blocks (`<code data-hl>`) once their Tree-sitter grammar loads. */
export function upgradeCodeBlocks(root: Element, isLive: () => boolean): void {
  for (const el of root.querySelectorAll<HTMLElement>("code[data-hl]")) {
    const lang = el.dataset.hl!;
    const code = el.textContent ?? "";
    if (!canUpgrade(lang, code)) continue;
    void upgradeHighlight(lang, code).then((ok) => {
      if (ok && isLive() && el.isConnected && el.textContent === code) el.innerHTML = highlightToHtml(lang, code);
    });
  }
}

/** Colours `code` as `lang` (plain while its grammar loads, or when there is none). */
function useHighlightedHtml(lang: string | null, code: string): string {
  const [, setReady] = useState(0);
  useEffect(() => {
    if (!lang || !canUpgrade(lang, code)) return;
    let live = true;
    void upgradeHighlight(lang, code).then((ok) => {
      if (ok && live) setReady((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [lang, code]);
  return lang ? highlightToHtml(lang, code) : escapeHtml(code);
}

/** A shell command, coloured as bash, after a `$` prompt. */
export function CommandText({ command }: { command: string }) {
  const html = useHighlightedHtml("bash", command);
  return (
    <pre class="tool-pre tc-code">
      <span class="hl-comment">$ </span>
      <span dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

/** A command's output, coloured when it looks like JSON or a diff. */
export function OutputText({ command, output }: { command?: string; output: string }) {
  const html = useHighlightedHtml(sniffOutputLang(command, output), output);
  return <pre class="tool-pre tc-code" dangerouslySetInnerHTML={{ __html: html }} />;
}

type Drawn = { url: string; width: number } | "failed" | null;

/** A ```mermaid block: the diagram, with its source a tap away (or shown, when it can't be drawn). */
export function MermaidBlock({ code }: { code: string }) {
  const [drawn, setDrawn] = useState<Drawn>(null);
  const [source, setSource] = useState(false);
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    setDrawn(null);
    renderMermaid(code).then(
      (d) => {
        if (!live) return;
        url = URL.createObjectURL(new Blob([d.svg], { type: "image/svg+xml" }));
        setDrawn({ url, width: d.width });
      },
      (err) => {
        if (live) setDrawn("failed");
        console.warn("[mermaid]", err);
      },
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [code]);

  const ok = drawn !== null && drawn !== "failed" ? drawn : null;
  const showDiagram = !!ok && !source;
  return (
    <>
      <div class="md-code-head">
        <span class="md-code-lang">mermaid</span>
        <span class="md-code-actions">
          {ok && (
            <span class="md-code-seg" role="group" aria-label="View">
              <button
                type="button"
                class={!source ? "md-code-seg-btn is-active" : "md-code-seg-btn"}
                aria-pressed={!source}
                onClick={() => setSource(false)}
              >
                Diagram
              </button>
              <button
                type="button"
                class={source ? "md-code-seg-btn is-active" : "md-code-seg-btn"}
                aria-pressed={source}
                onClick={() => setSource(true)}
              >
                Source
              </button>
            </span>
          )}
          <button type="button" class="md-code-copy" data-tc-copy aria-label="Copy code">
            <Icon name="copy" class="icon-xs" />
          </button>
        </span>
      </div>
      {ok && showDiagram && (
        <div class="md-mermaid-view">
          <img src={ok.url} alt="Diagram" style={{ width: `${ok.width}px` }} />
        </div>
      )}
      {/* Kept (hidden) under the diagram so Copy copies the source. */}
      <pre hidden={showDiagram}>
        <code>{code}</code>
      </pre>
      {drawn === "failed" && (
        <div class="md-mermaid-note">
          <Icon name="warning" class="icon-xs" />
          Couldn't draw this diagram
        </div>
      )}
    </>
  );
}
