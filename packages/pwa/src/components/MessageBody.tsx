// Message bodies with the desktop's chips: agent replies (markdown, see
// lib/markdown.ts) and sent messages (lib/chips.ts tokenizeUserText).

import { fileBaseName } from "@teacode/protocol/file-links";
import { render, type ComponentChild } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { parseColor, templateDefaultText, tokenizeUserText, cssColor } from "../lib/chips.ts";
import { modelForMention, reasoningLabel, uniqueAliases, usableModels } from "../lib/composer.ts";
import { fetchSessionFile } from "../lib/files.ts";
import { isImagePath, renderMarkdown } from "../lib/markdown.ts";
import type { ChatSection, FileRef, UserMessage } from "../lib/protocol.ts";
import { canChat, canDrive, macros, models, rpc, sendChatMessage, showToast, storedAuth } from "../state/store.ts";
import { Icon, type IconName } from "./Icon.tsx";

// ---------------------------------------------------------------------------
// Shared actions
// ---------------------------------------------------------------------------

/**
 * Copy `text` and say `done`. Some webviews leave the clipboard promise
 * pending forever (a permission nobody is asked for), so give up after a
 * moment and show `instead` (or the text itself) rather than nothing.
 */
async function copyText(text: string, done: string, instead?: string): Promise<void> {
  const copied = await Promise.race([
    navigator.clipboard?.writeText(text).then(
      () => true,
      () => false,
    ) ?? Promise.resolve(false),
    new Promise<boolean>((r) => setTimeout(() => r(false), 1200)),
  ]);
  showToast(copied ? done : (instead ?? text));
}

const svgImages = new Map<string, Promise<string | null>>();

/** SVG arrives as text (it can carry script): re-typed for an <img>, which never runs it. */
function svgAsImage(blobUrl: string): Promise<string | null> {
  let p = svgImages.get(blobUrl);
  if (!p) {
    p = fetch(blobUrl)
      .then((r) => r.blob())
      .then((b) => URL.createObjectURL(new Blob([b], { type: "image/svg+xml" })))
      .catch(() => null);
    svgImages.set(blobUrl, p);
  }
  return p;
}

/**
 * Open a file the transcript links to: pictures, video and sound in a new
 * tab, anything else as a download. If the daemon won't hand it out (moved,
 * deleted, too big, a secret), copy its path instead.
 */
async function openSessionFile(sessionId: string, path: string, chip?: HTMLElement): Promise<void> {
  chip?.classList.add("is-busy");
  const file = await fetchSessionFile(sessionId, path, storedAuth.value?.token ?? "");
  chip?.classList.remove("is-busy");
  if (!file) {
    await copyText(path, "This file isn't available here. Path copied.", `This file isn't available here: ${path}`);
    return;
  }
  const a = document.createElement("a");
  a.href = file.url;
  a.rel = "noopener noreferrer";
  if (/^(?:image|video|audio)\//.test(file.type)) a.target = "_blank";
  else a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
}

// ---------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------

/** A picture the transcript links to, fetched through the daemon; quiet ones vanish if missing. */
export function SessionFileImage({ sessionId, path, alt, quiet }: { sessionId: string; path: string; alt: string; quiet?: boolean }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const token = storedAuth.value?.token ?? "";
  const svg = /\.svg$/i.test(path);

  useEffect(() => {
    let live = true;
    setFailed(false);
    setSrc(null);
    void fetchSessionFile(sessionId, path, token)
      .then((f) => (f && svg ? svgAsImage(f.url) : (f?.url ?? null)))
      .then((url) => {
        if (!live) return;
        if (url) setSrc(url);
        else setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [sessionId, path, token, svg]);

  if (failed) return quiet ? null : <span class="media-fallback">{alt}</span>;
  if (!src) return <span class="md-embed-loading" aria-label="Loading image" />;
  return (
    <button
      type="button"
      class="md-embed-frame"
      title={path}
      // An SVG opened as a page would run on the app's origin: shown inline only.
      onClick={() => !svg && void openSessionFile(sessionId, path)}
    >
      <img src={src} alt={alt} class="md-embed-img" loading="lazy" />
    </button>
  );
}

/** An inline `<svg>` block from a reply, drawn as an image (so its script never runs). */
function InlineSvg({ code }: { code: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([code], { type: "image/svg+xml" }));
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [code]);
  return src ? <img src={src} alt="" class="md-embed-img" /> : null;
}

// ---------------------------------------------------------------------------
// Agent replies
// ---------------------------------------------------------------------------

const ACTION_SELECTOR = "[data-tc-file],[data-tc-copy],[data-tc-reply],[data-tc-prompt],[data-tc-script],[data-tc-tab],[data-tc-task]";

export function MarkdownBody({ sessionId, section }: { sessionId: string; section: ChatSection }) {
  const html = useMemo(() => renderMarkdown(section.content), [section.content]);
  const ref = useRef<HTMLDivElement>(null);

  // Fill in what markdown.ts leaves as placeholders: icons, pictures, swatch colours.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const mounted: Element[] = [];
    const mount = (el: Element, vnode: ComponentChild) => {
      render(vnode, el);
      mounted.push(el);
    };
    for (const el of root.querySelectorAll<HTMLElement>(".md-ico[data-ico]")) {
      mount(el, <Icon name={el.dataset.ico as IconName} class="icon-xs" />);
    }
    for (const el of root.querySelectorAll<HTMLElement>("[data-tc-img]")) {
      mount(
        el,
        <SessionFileImage
          sessionId={sessionId}
          path={el.dataset.tcImg!}
          alt={el.dataset.alt ?? ""}
          quiet={el.classList.contains("md-embed-quiet")}
        />,
      );
    }
    for (const el of root.querySelectorAll<HTMLElement>("[data-tc-svg]")) {
      mount(el, <InlineSvg code={el.dataset.tcSvg!} />);
    }
    for (const el of root.querySelectorAll<HTMLElement>("[data-tc-color]")) {
      // Re-parsed and re-printed, so only a plain rgba() ever reaches the style.
      const c = parseColor(el.dataset.tcColor!);
      if (c) el.style.backgroundColor = cssColor(c);
    }
    return () => {
      for (const el of mounted) render(null, el);
    };
  }, [html, sessionId]);

  const onClick = (e: MouseEvent) => {
    const el = (e.target as Element | null)?.closest<HTMLElement>(ACTION_SELECTOR);
    if (!el || !ref.current?.contains(el)) return;
    e.preventDefault();
    const d = el.dataset;
    if (d.tcFile !== undefined) {
      void openSessionFile(sessionId, d.tcFile, el);
    } else if (d.tcCopy !== undefined) {
      const code = el.closest(".md-code")?.querySelector("pre")?.textContent ?? "";
      void copyText(code, "Code copied.", "Couldn't copy on this device.");
    } else if (d.tcReply !== undefined) {
      if (!canChat.value) {
        void copyText(d.tcReply, "Reply copied.");
        return;
      }
      el.classList.add("is-busy");
      void sendChatMessage({ text: d.tcReply })
        .then(() => showToast("Reply sent."))
        .catch(() => {})
        .finally(() => el.classList.remove("is-busy"));
    } else if (d.tcPrompt !== undefined) {
      void copyText(templateDefaultText(d.tcPrompt), "Prompt copied. Customise it on the desktop.");
    } else if (d.tcScript !== undefined) {
      void copyText(d.tcScript, "Command copied. Scripts run from the desktop.");
    } else if (d.tcTab !== undefined) {
      void copyText(d.tcTab, "Tab id copied. Tabs open on the desktop.");
    } else if (d.tcTask !== undefined) {
      if (!canDrive.value) return;
      const checked = el.getAttribute("aria-checked") !== "true";
      el.setAttribute("aria-checked", String(checked));
      el.toggleAttribute("data-checked", checked);
      void rpc
        .call("section.toggleCheckbox", { sessionId, sectionPath: section.path, line: Number(d.tcTask), checked })
        .catch(() => {
          el.setAttribute("aria-checked", String(!checked));
          el.toggleAttribute("data-checked", !checked);
          showToast("Couldn't update that item.");
        });
    }
  };

  return (
    <div
      ref={ref}
      class={canDrive.value ? "md-body" : "md-body md-readonly"}
      onClick={onClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

// ---------------------------------------------------------------------------
// Sent messages
// ---------------------------------------------------------------------------

/** A file named in a sent message: tap opens it (or copies its path if it isn't available). */
export function FileChip({ sessionId, file, suffix }: { sessionId: string; file: FileRef; suffix?: string }) {
  return (
    <button
      type="button"
      class="tc-chip tc-chip-file"
      title={file.path}
      onClick={(e) => void openSessionFile(sessionId, file.path, e.currentTarget as HTMLElement)}
    >
      <Icon name={isImagePath(file.path) ? "image" : "file"} class="icon-xs" />
      <span>{file.label || fileBaseName(file.path)}</span>
      {suffix && <span class="tc-chip-suffix">{suffix}</span>}
    </button>
  );
}

export function UserText({ sessionId, message }: { sessionId: string; message: UserMessage }) {
  const all = models.value;
  const macroList = macros.value;
  const parts = useMemo(
    () =>
      tokenizeUserText(message.text, {
        aliases: uniqueAliases(usableModels(all)),
        files: message.files ?? [],
        macroNames: macroList.flatMap((m) => [m.name, ...m.aliases]),
        mediaNames: (message.attachments ?? []).map((a) => a.name),
      }),
    [message.text, message.files, message.attachments, all, macroList],
  );

  const agentTitle = (alias: string): string | undefined => {
    const mention = message.mentions?.find((m) => m.agent.toLowerCase() === alias.toLowerCase());
    if (!mention) return undefined;
    const model = modelForMention(all, mention);
    const name = model?.displayName ?? mention.model ?? mention.agent;
    return mention.reasoning && mention.reasoning !== "none" ? `${name} · ${reasoningLabel(mention.reasoning)}` : name;
  };
  const macroTitle = (name: string) =>
    macroList.find((m) => m.name.toLowerCase() === name.toLowerCase() || m.aliases.some((a) => a.toLowerCase() === name.toLowerCase()))
      ?.description;

  return (
    <p class="msg-user-text">
      {parts.map((p, i) => {
        switch (p.kind) {
          case "text":
            return p.text;
          case "color":
            return (
              <span key={i} class="tc-color">
                <span class="md-swatch" style={{ backgroundColor: cssColor(p.color) }} aria-hidden="true" />
                {p.text}
              </span>
            );
          case "file":
            return <FileChip key={i} sessionId={sessionId} file={p.file} suffix={p.suffix} />;
          case "agent":
            return (
              <span key={i} class="tc-chip tc-chip-agent" title={agentTitle(p.alias)}>
                {p.text}
              </span>
            );
          case "macro":
            return (
              <span key={i} class="tc-chip tc-chip-macro" title={macroTitle(p.name)}>
                {p.text}
              </span>
            );
          case "media":
            return (
              <span key={i} class="tc-chip tc-chip-media">
                {p.text}
              </span>
            );
        }
      })}
    </p>
  );
}
