// Code that outgrows plain text: Tree-sitter colours (lib/highlight.ts), mermaid
// diagrams (lib/mermaid.ts) and SVG images (lib/svgBlock.ts, lib/svgStream.ts while one is written).

import { useEffect, useLayoutEffect, useMemo, useState } from "preact/hooks";
import { MAX_ZOOM, MIN_ZOOM, percent } from "../lib/diagramZoom.ts";
import { canUpgrade, escapeHtml, highlightToHtml, sniffOutputLang, upgradeHighlight } from "../lib/highlight.ts";
import { peekMermaid, renderMermaid, type MermaidSvg } from "../lib/mermaid.ts";
import { preparePartialSvg, prepareSvg } from "../lib/svgBlock.ts";
import { feedSvgStream, peekSvgStream, watchSvgStream } from "../lib/svgStream.ts";
import { DiagramFrame, useDiagramView, type DiagramView } from "./DiagramFrame.tsx";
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

/**
 * The header of a block drawn from its source (mermaid, SVG): its label, the zoom controls while
 * the picture shows, the picture | source toggle, and copy.
 */
function DiagramHead({
  label,
  viewLabel,
  zoom,
  showPicture,
  canToggle,
  source,
  setSource,
}: {
  label: string;
  /** What the picture tab is called. */
  viewLabel: string;
  zoom: DiagramView;
  showPicture: boolean;
  canToggle: boolean;
  source: boolean;
  setSource(on: boolean): void;
}) {
  const atMin = zoom.view.zoom <= MIN_ZOOM + 1e-6;
  const atMax = zoom.view.zoom >= MAX_ZOOM - 1e-6;
  return (
    <div class="md-code-head md-mermaid-head">
      <span class="md-code-lang">{label}</span>
      <span class="md-code-actions">
        {showPicture && (
          <span class="md-zoom" role="group" aria-label="Zoom">
            <button type="button" class="md-code-copy md-zoom-btn" aria-label="Zoom out" disabled={atMin} onClick={zoom.zoomOut}>
              <Icon name="minus" class="icon-xs" />
            </button>
            <button type="button" class="md-zoom-read" aria-label="Reset zoom to fit" title="Reset to fit" onClick={zoom.fit}>
              {percent(zoom.view.zoom)}%
            </button>
            <button type="button" class="md-code-copy md-zoom-btn" aria-label="Zoom in" disabled={atMax} onClick={zoom.zoomIn}>
              <Icon name="plus" class="icon-xs" />
            </button>
            <button type="button" class="md-code-copy md-zoom-btn" aria-label="Fit to width" title="Fit" onClick={zoom.fit}>
              <Icon name="arrows-in-simple" class="icon-xs" />
            </button>
          </span>
        )}
        {canToggle && (
          <span class="md-code-seg" role="group" aria-label="View">
            <button
              type="button"
              class={!source ? "md-code-seg-btn is-active" : "md-code-seg-btn"}
              aria-pressed={!source}
              onClick={() => setSource(false)}
            >
              {viewLabel}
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
  );
}

type Drawn = MermaidSvg | "failed" | null;

/**
 * A ```mermaid block: the diagram, with its source a tap away (or shown, when it
 * can't be drawn). `slot` names the block for its zoom, which outlives re-mounts.
 */
export function MermaidBlock({ code, slot }: { code: string; slot: string }) {
  // Re-drawing the same source (a streaming reply re-mounts its blocks) shows it at once; a changed
  // source keeps the old drawing up until the new one lands.
  const [drawn, setDrawn] = useState<Drawn>(() => peekMermaid(code) ?? null);
  const [source, setSource] = useState(false);
  useEffect(() => {
    let live = true;
    const done = peekMermaid(code);
    if (done) setDrawn(done);
    else
      renderMermaid(code).then(
        (d) => live && setDrawn(d),
        (err) => {
          if (live) setDrawn("failed");
          console.warn("[mermaid]", err);
        },
      );
    return () => {
      live = false;
    };
  }, [code]);

  const ok = drawn !== null && drawn !== "failed" ? drawn : null;
  const [url, setUrl] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!ok) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(new Blob([ok.svg], { type: "image/svg+xml" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [ok]);

  const showDiagram = !!ok && !source;
  const zoom = useDiagramView(slot, ok, showDiagram && !!url);
  return (
    <>
      <DiagramHead
        label="mermaid"
        viewLabel="Diagram"
        zoom={zoom}
        showPicture={showDiagram}
        canToggle={!!ok}
        source={source}
        setSource={setSource}
      />
      {ok && url && showDiagram && <DiagramFrame state={zoom} url={url} width={ok.width} height={ok.height} />}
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

/**
 * Where an SVG block's fence is: closed; still open while its reply streams; or left open when
 * the reply ended (drawn as far as it came, completed, as its final picture).
 */
export type SvgPhase = "closed" | "streaming" | "cut";

/**
 * An ```svg block (or an `xml` / `html` one holding an `<svg>`): the picture, with its highlighted
 * source a tap away (or shown, when it can't be drawn). While it is still being written it is
 * drawn as far as it has come, each element fading in as it arrives (lib/svgStream.ts). The SVG is
 * only ever an `<img>` of a blob, so nothing in it can run, fetch or restyle the page. `slot`
 * names the block for its zoom and its drawings, which outlive re-mounts.
 */
export function SvgBlock({ code, lang, slot, phase = "closed" }: { code: string; lang: string; slot: string; phase?: SvgPhase }) {
  const prepared = useMemo(() => (phase === "closed" ? prepareSvg(code) : preparePartialSvg(code)), [code, phase]);
  const [source, setSource] = useState(false);
  // The browser has the last word: an image it can't decode is source too.
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [code]);

  // Drawn as a stream while it is written, and after, once it has been one (so the last elements
  // fade in too, and the picture never re-loads).
  const streamed = phase === "streaming" || (!!peekSvgStream(slot) && !!prepared);
  const [, setTick] = useState(0);
  const stream = useMemo(() => (streamed ? feedSvgStream(slot, code, phase !== "streaming") : null), [streamed, slot, code, phase]);
  useEffect(() => {
    if (!stream) return;
    watchSvgStream(slot, () => setTick((n) => n + 1));
    return () => watchSvgStream(slot, null);
  }, [stream, slot]);

  const streamBroken = !!stream && phase !== "streaming" && stream.broken;
  const ok = prepared && !broken && !streamBroken ? prepared : null;
  const size = stream && stream.width > 0 ? { width: stream.width, height: stream.height } : ok;

  const [url, setUrl] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!ok || stream) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(new Blob([ok.svg], { type: "image/svg+xml" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [ok, stream]);

  // While it streams, the last good drawing stands even when what has come since can't be drawn.
  const writing = phase === "streaming";
  const drawable = writing ? !!stream?.drawn : !!ok;
  const showPicture = drawable && !source;
  const hasPicture = stream ? stream.drawn : !!url;
  const zoom = useDiagramView(slot, size, showPicture && hasPicture);
  const html = useHighlightedHtml("html", code);
  // Nothing drawn yet while it is written (its root's start tag is still coming): a quiet line, never the code.
  const pending = writing && !drawable && !source;
  return (
    <>
      <DiagramHead
        label={lang}
        viewLabel="Image"
        zoom={zoom}
        showPicture={showPicture}
        canToggle={drawable || writing}
        source={source}
        setSource={setSource}
      />
      {showPicture && size && stream?.drawn && (
        <DiagramFrame state={zoom} url="" width={size.width} height={size.height} alt="SVG image" class="md-svg-view" picture={stream.host} />
      )}
      {showPicture && !stream && ok && url && (
        <DiagramFrame state={zoom} url={url} width={ok.width} height={ok.height} alt="SVG image" class="md-svg-view" onBroken={() => setBroken(true)} />
      )}
      {pending && <div class="md-svg-pending">Drawing image…</div>}
      {/* Kept (hidden) under the picture so Copy copies the source. */}
      <pre hidden={showPicture || pending}>
        <code dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
      {!writing && !ok && (
        <div class="md-mermaid-note">
          <Icon name="warning" class="icon-xs" />
          Couldn't draw this image
        </div>
      )}
    </>
  );
}
