// Message bodies with the desktop's chips: agent replies (markdown, see
// lib/markdown.ts) and sent messages (lib/chips.ts tokenizeUserText).

import { displayPath, fileBaseName } from "@teacode/protocol/file-links";
import { opensInViewer, parseLineRange } from "@teacode/protocol/file-viewer";
import { render, type ComponentChild, type RefObject } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { parseColor, templateDefaultText, tokenizeUserText, cssColor, type UserPart } from "../lib/chips.ts";
import { modelForMention, reasoningLabel } from "../lib/composer.ts";
import { formatModelHandle } from "@teacode/protocol/mentions";
import { highlightAliases, instancePill, modelTitle, splitPills, type ModelHandle, type PillPart } from "../lib/pills.ts";
import { openModelProfile } from "../state/composer.ts";
import { fetchSessionFile, fileUnavailableCopy, probeSessionFile, type FileUnavailable } from "../lib/files.ts";
import { fileChipMenu, imageMenu, pillMenu, textMenu, userMessageMenu, type LinkHit } from "../lib/context-menus.ts";
import { isImagePath, renderMarkdown } from "../lib/markdown.ts";
import { openFileView } from "../lib/viewer.ts";
import type { ChatSection, FileRef, FilesStatResult, UserMessage } from "../lib/protocol.ts";
import {
  activeSession,
  activeSubagentId,
  canChat,
  canDrive,
  isOwner,
  macros,
  models,
  openDevicesSheet,
  peers,
  rpc,
  sendChatMessage,
  showToast,
  storedAuth,
  thisDevice,
} from "../state/store.ts";
import { deviceMenuFacts, deviceTip } from "../lib/devices.ts";
import { hasTextSelection, useContextMenu, type MenuRequest } from "./ContextMenu.tsx";
import { Icon, osIconName, type IconName } from "./Icon.tsx";
import { MermaidBlock, upgradeCodeBlocks } from "./RichCode.tsx";

// ---------------------------------------------------------------------------
// Shared actions
// ---------------------------------------------------------------------------

/**
 * Copy `text` and say `done`. Some webviews leave the clipboard promise
 * pending forever (a permission nobody is asked for), so give up after a
 * moment and show `instead` (or the text itself) rather than nothing.
 */
export async function copyText(text: string, done: string, instead?: string): Promise<void> {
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
 * Mark a file chip as one the daemon won't hand out: greyed, with the reason
 * on hover and for screen readers. Tapping it again explains (see openSessionFile).
 */
function markChipUnavailable(chip: HTMLElement, reason: FileUnavailable): void {
  const { label } = fileUnavailableCopy(reason);
  chip.classList.add("is-unavailable");
  chip.dataset.unavailable = reason;
  const name = (chip.querySelector(".md-chip-label") ?? chip.querySelector("span:not(.md-ico)"))?.textContent ?? "";
  chip.title = label;
  chip.setAttribute("aria-label", `${name}: ${label}`);
}

/** Say, in words, why a file can't be opened. */
export function explainUnavailable(reason: FileUnavailable): void {
  showToast(fileUnavailableCopy(reason).detail);
}

/**
 * Open a file the transcript links to: pictures, video and sound in a new
 * tab, anything else as a download. If the daemon won't hand it out (moved,
 * deleted, too big, a secret, outside a guest's reach), mark the chip and say
 * why. Resolves to the lasting reason it can't be opened, if any.
 */
export async function openSessionFile(sessionId: string, path: string, chip?: HTMLElement): Promise<FileUnavailable | null> {
  chip?.classList.add("is-busy");
  const { file, unavailable } = await fetchSessionFile(sessionId, path, storedAuth.value?.token ?? "");
  chip?.classList.remove("is-busy");
  if (!file) {
    explainUnavailable(unavailable);
    // A dropped connection isn't the file's fault: leave the chip as it was.
    if (unavailable === "unreachable") return null;
    if (chip) markChipUnavailable(chip, unavailable);
    return unavailable;
  }
  const a = document.createElement("a");
  a.href = file.url;
  a.rel = "noopener noreferrer";
  if (/^(?:image|video|audio)\//.test(file.type)) a.target = "_blank";
  else a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  return null;
}

// ---------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------

/**
 * A linked file the daemon won't hand out, in place of its picture: what it
 * is, a short reason, and on tap (or hover) the reason in full.
 */
export function FileUnavailableCard({ path, reason, alt }: { path: string; reason: FileUnavailable; alt?: string }) {
  const { label, detail } = fileUnavailableCopy(reason);
  const name = alt || fileBaseName(path);
  const blocked = reason === "outside-workspace" || reason === "not-media" || reason === "sensitive" || reason === "link";
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      class={open ? "file-unavailable is-open" : "file-unavailable"}
      data-reason={reason}
      title={open ? undefined : detail}
      aria-expanded={open}
      aria-label={`${name}: ${label}`}
      onClick={() => setOpen(!open)}
    >
      <Icon name={blocked ? "shield-check" : "warning"} class="icon-xs" />
      <span class="file-unavailable-text">
        <span class="file-unavailable-name">{name}</span>
        <span class="file-unavailable-reason">{label}</span>
        {open && <span class="file-unavailable-detail">{detail}</span>}
      </span>
    </button>
  );
}

/**
 * A picture the transcript links to, fetched through the daemon. If it can't
 * be shown, a placeholder that says why; quiet ones (previews of a file chip)
 * leave that to the chip, via `onUnavailable`.
 */
export function SessionFileImage({
  sessionId,
  path,
  alt,
  quiet,
  onUnavailable,
}: {
  sessionId: string;
  path: string;
  alt: string;
  quiet?: boolean;
  onUnavailable?: (reason: FileUnavailable) => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState<FileUnavailable | null>(null);
  const token = storedAuth.value?.token ?? "";
  const svg = /\.svg$/i.test(path);

  useEffect(() => {
    let live = true;
    setFailed(null);
    setSrc(null);
    void (async () => {
      const r = await fetchSessionFile(sessionId, path, token);
      const url = r.file ? (svg ? await svgAsImage(r.file.url) : r.file.url) : null;
      if (!live) return;
      if (url) {
        setSrc(url);
        return;
      }
      const reason: FileUnavailable = r.unavailable ?? "missing";
      setFailed(reason);
      onUnavailable?.(reason);
    })();
    return () => {
      live = false;
    };
  }, [sessionId, path, token, svg]);

  if (failed) return quiet ? null : <FileUnavailableCard path={path} reason={failed} alt={alt} />;
  if (!src) return <span class="md-embed-loading" aria-label="Loading image" />;
  return (
    <button
      type="button"
      class="md-embed-frame"
      title={path}
      // An SVG opened as a page would run on the app's origin: shown inline only.
      onClick={() => !svg && void openSessionFile(sessionId, path)}
    >
      <img
        src={src}
        alt={alt}
        class="md-embed-img"
        loading="lazy"
        // Handed out (an owner gets any linked file) but not a picture after all: no broken image.
        onError={() => setFailed("not-media")}
      />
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

/** What the daemon says about the paths a reply names, remembered briefly (owner devices). */
const STAT_TTL_MS = 30_000;
const stats = new Map<string, { at: number; result: Promise<FilesStatResult | null> }>();

function statPaths(sessionId: string, paths: string[]): Promise<FilesStatResult | null> {
  const key = `${sessionId}\n${paths.join("\n")}`;
  const hit = stats.get(key);
  if (hit && Date.now() - hit.at < STAT_TTL_MS) return hit.result;
  if (stats.size > 256) stats.clear();
  const result = rpc.call<FilesStatResult>("files.stat", { sessionId, paths }).catch(() => null);
  stats.set(key, { at: Date.now(), result });
  return result;
}

/**
 * Path chips (paths named in code or prose) read relative to the session's
 * folder, its repository or home, with the full path on hover; folders get
 * a folder icon, and paths that aren't there are muted. One `files.stat` per
 * reply. Guests can't ask (owner-only): their chips keep the /files probe.
 */
function hydratePathChips(root: HTMLElement, sessionId: string, live: () => boolean): void {
  const chips = [...root.querySelectorAll<HTMLElement>("[data-tc-path]")];
  const paths = [...new Set(chips.map((c) => c.dataset.tcFile!))].slice(0, 64);
  if (paths.length === 0) return;
  void statPaths(sessionId, paths).then((r) => {
    if (!r || !live()) return;
    const bases = { cwd: r.cwd, repoRoot: r.repoRoot, home: r.home };
    for (const chip of chips) {
      const entry = r.entries.find((e) => e.path === chip.dataset.tcFile);
      if (!entry) continue;
      const full = entry.absolutePath ?? entry.path;
      const label = chip.querySelector(".md-chip-label");
      if (label) label.textContent = displayPath(full, bases);
      chip.dataset.full = full;
      if (entry.dir) {
        chip.dataset.dir = "";
        const ico = chip.querySelector<HTMLElement>(".md-ico");
        if (ico) render(<Icon name="folder" class="icon-xs" />, ico);
      }
      if (!entry.exists) markChipUnavailable(chip, "missing");
      chip.title = entry.exists ? full : `${full}\n${fileUnavailableCopy("missing").label}`;
    }
  });
}

/** The lines a chip points at (`data-tc-lines="12-40"`), if any. */
function chipLines(chip: HTMLElement): [number, number] | null {
  return chip.dataset.tcLines ? parseLineRange(chip.dataset.tcLines) : null;
}

/** Opens a file chip's file in the viewer, at its lines. */
function viewChip(sessionId: string, chip: HTMLElement): void {
  const path = chip.dataset.tcFile!;
  const label = chip.querySelector(".md-chip-label")?.textContent?.trim();
  openFileView({
    sessionId,
    path,
    display: chip.dataset.tcPath !== undefined && label ? label : displayPath(chip.dataset.full ?? path),
    full: chip.dataset.full ?? path,
    range: chipLines(chip),
  });
}

/** Open a linked file's bytes in a new browser tab, or say why it can't be. */
async function openFileInNewTab(sessionId: string, path: string): Promise<void> {
  const { file, unavailable } = await fetchSessionFile(sessionId, path, storedAuth.value?.token ?? "");
  if (!file) {
    explainUnavailable(unavailable);
    return;
  }
  const a = document.createElement("a");
  a.href = file.url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  document.body.append(a);
  a.click();
  a.remove();
}

const ACTION_SELECTOR ="[data-tc-file],[data-tc-copy],[data-tc-reply],[data-tc-prompt],[data-tc-script],[data-tc-tab],[data-tc-task]";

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
      const path = el.dataset.tcImg!;
      const quiet = el.classList.contains("md-embed-quiet");
      mount(
        el,
        <SessionFileImage
          sessionId={sessionId}
          path={path}
          alt={el.dataset.alt ?? ""}
          quiet={quiet}
          // A quiet preview that can't be shown marks its chip instead.
          onUnavailable={
            quiet
              ? (reason) => {
                  for (const chip of root.querySelectorAll<HTMLElement>("[data-tc-file]")) {
                    if (chip.dataset.tcFile === path) markChipUnavailable(chip, reason);
                  }
                }
              : undefined
          }
        />,
      );
    }
    // File chips that can't be opened say so up front, not only once tapped.
    let live = true;
    const token = storedAuth.value?.token ?? "";
    const owner = isOwner.value;
    if (owner) hydratePathChips(root, sessionId, () => live);
    for (const chip of root.querySelectorAll<HTMLElement>("[data-tc-file]")) {
      // The owner's path chips are checked by files.stat instead (folders included).
      if (owner && chip.dataset.tcPath !== undefined) continue;
      void probeSessionFile(sessionId, chip.dataset.tcFile!, token).then((reason) => {
        if (live && reason) markChipUnavailable(chip, reason);
      });
    }
    for (const el of root.querySelectorAll<HTMLElement>("[data-tc-svg]")) {
      mount(el, <InlineSvg code={el.dataset.tcSvg!} />);
    }
    let diagram = 0;
    for (const el of root.querySelectorAll<HTMLElement>("[data-tc-mermaid]")) {
      // Its zoom is kept by where it sits in the reply, so streaming (which re-draws the body) leaves it be.
      mount(el, <MermaidBlock code={el.dataset.tcMermaid!} slot={`${sessionId}/${section.id}/${diagram++}`} />);
    }
    upgradeCodeBlocks(root, () => live);
    for (const el of root.querySelectorAll<HTMLElement>("[data-tc-color]")) {
      // Re-parsed and re-printed, so only a plain rgba() ever reaches the style.
      const c = parseColor(el.dataset.tcColor!);
      if (c) el.style.backgroundColor = cssColor(c);
    }
    return () => {
      live = false;
      for (const el of mounted) render(null, el);
    };
  }, [html, sessionId]);

  const onClick = (e: MouseEvent) => {
    const el = (e.target as Element | null)?.closest<HTMLElement>(ACTION_SELECTOR);
    if (!el || !ref.current?.contains(el)) return;
    e.preventDefault();
    const d = el.dataset;
    if (d.tcFile !== undefined) {
      if (d.dir !== undefined) showToast("Folders open on the computer running the session.");
      else if (d.tcPath !== undefined && d.unavailable) explainUnavailable(d.unavailable as FileUnavailable);
      else if (opensInViewer(d.tcFile)) viewChip(sessionId, el);
      else void openSessionFile(sessionId, d.tcFile, el);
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

  // The desktop's right-click menus: on a chip, a picture, a code block, a
  // link, or the reply itself. A held finger opens them anywhere in a reply.
  const resolveMenu = (origin: Element): MenuRequest | null => {
    const root = ref.current;
    if (!root) return null;
    const inside = <T extends HTMLElement>(sel: string) => {
      const el = origin.closest<T>(sel);
      return el && root.contains(el) ? el : null;
    };
    const hasSelection = hasTextSelection();
    const chip = inside("[data-tc-file]");
    if (chip) return fileChipRequest(sessionId, chip, hasSelection);
    const pic = inside("[data-tc-img]");
    if (pic?.querySelector("img")) {
      const path = pic.dataset.tcImg!;
      return {
        label: "Image",
        title: fileBaseName(path),
        sessionId,
        target: pic,
        // An SVG opened as a page would run its script on the app's origin.
        entries: imageMenu({ path, canView: !/\.svg$/i.test(path) }),
      };
    }
    const canQuote = canChat.value;
    const code = inside(".md-code");
    if (code) {
      const pre = code.querySelector("pre");
      return {
        label: "Code",
        sessionId,
        selectRoot: pre ?? code,
        entries: textMenu({ hasSelection, canQuote, copyWhat: "code", copyText: pre?.textContent ?? code.dataset.tcMermaid ?? "" }),
      };
    }
    return {
      label: "Reply",
      sessionId,
      selectRoot: root,
      target: root,
      entries: textMenu({
        hasSelection,
        canQuote,
        copyWhat: "section",
        copyText: section.content,
        link: linkAt(origin, root),
        section: { path: section.path, displayPath: section.displayPath },
      }),
    };
  };
  useContextMenu(ref, resolveMenu, { longPress: ".md-body" });

  return (
    <div class="md-body-wrap">
      <div
        ref={ref}
        class={canDrive.value ? "md-body" : "md-body md-readonly"}
        onClick={onClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
}

/** The link or chip under the pointer in a reply, with the actions the desktop gives it. */
function linkAt(origin: Element, root: HTMLElement): LinkHit | null {
  const el = origin.closest<HTMLElement>("a[href],[data-tc-reply],[data-tc-prompt],[data-tc-script],[data-tc-tab],[data-tc-color]");
  if (!el || !root.contains(el)) return null;
  const d = el.dataset;
  if (d.tcReply !== undefined) return { kind: "reply", text: d.tcReply, canSend: canChat.value };
  if (d.tcPrompt !== undefined) return { kind: "prompt", text: templateDefaultText(d.tcPrompt) };
  if (d.tcScript !== undefined) return { kind: "script", path: d.tcScript };
  if (d.tcTab !== undefined) return { kind: "tab", id: d.tcTab };
  if (d.tcColor !== undefined) return { kind: "color", raw: d.tcColor };
  const href = el.getAttribute("href");
  return href && /^(?:https?:|mailto:)/i.test(href) ? { kind: "url", url: href } : null;
}

/**
 * A file chip's menu (a reply's path chip or a sent message's file): open it
 * in a new tab (the viewer for code and text, a browser tab for pictures and
 * the like), in the device's own app, or copy its full path. No "reveal":
 * the folder is on another computer.
 */
export function fileChipRequest(sessionId: string, chip: HTMLElement, hasSelection: boolean): MenuRequest {
  const d = chip.dataset;
  const path = d.tcFile!;
  const openable = d.dir === undefined && !d.unavailable;
  const viewable = openable && opensInViewer(path);
  return {
    label: "File",
    title: d.full ?? path,
    sessionId,
    target: chip,
    entries: fileChipMenu({ path, full: d.full ?? path, openable, viewable, hasSelection }),
    handle: (a) => {
      if (a.type === "openFileTab") {
        if (viewable) viewChip(sessionId, chip);
        else void openFileInNewTab(sessionId, path);
        return true;
      }
      if (a.type === "openFileApp") {
        void openSessionFile(sessionId, path, chip);
        return true;
      }
      return false;
    },
  };
}

// ---------------------------------------------------------------------------
// Sent messages
// ---------------------------------------------------------------------------

/** A file named in a sent message: tap opens it (or copies its path if it isn't available). */
export function FileChip({ sessionId, file, suffix }: { sessionId: string; file: FileRef; suffix?: string }) {
  const [unavailable, setUnavailable] = useState<FileUnavailable | null>(null);
  const token = storedAuth.value?.token ?? "";
  useEffect(() => {
    let live = true;
    setUnavailable(null);
    void probeSessionFile(sessionId, file.path, token).then((reason) => live && setUnavailable(reason));
    return () => {
      live = false;
    };
  }, [sessionId, file.path, token]);
  const label = file.label || fileBaseName(file.path);
  return (
    <button
      type="button"
      class={unavailable ? "tc-chip tc-chip-file is-unavailable" : "tc-chip tc-chip-file"}
      data-unavailable={unavailable ?? undefined}
      // As a reply's chips have them, for the shared file menu (fileChipRequest).
      data-tc-file={file.path}
      data-tc-lines={suffix || undefined}
      title={unavailable ? fileUnavailableCopy(unavailable).label : file.path}
      aria-label={unavailable ? `${label}: ${fileUnavailableCopy(unavailable).label}` : undefined}
      onClick={(e) => {
        if (!unavailable && opensInViewer(file.path)) {
          openFileView({
            sessionId,
            path: file.path,
            display: displayPath(file.path),
            full: file.path,
            range: suffix ? parseLineRange(suffix) : null,
          });
          return;
        }
        void openSessionFile(sessionId, file.path, e.currentTarget as HTMLElement).then((reason) => setUnavailable(reason));
      }}
    >
      <Icon name={isImagePath(file.path) ? "image" : "file"} class="icon-xs" />
      <span>{label}</span>
      {suffix && <span class="tc-chip-suffix">{suffix}</span>}
    </button>
  );
}

export function UserText({ sessionId, message }: { sessionId: string; message: UserMessage }) {
  const all = models.value;
  const macroList = macros.value;
  const subagents = activeSession.value?.id === sessionId ? activeSession.value.subagents : undefined;
  // Model and instance handles become pills; the plain runs between them get the usual chips.
  const parts = useMemo(() => {
    const opts = {
      aliases: highlightAliases(all),
      files: message.files ?? [],
      macroNames: macroList.flatMap((m) => [m.name, ...m.aliases]),
      mediaNames: (message.attachments ?? []).map((a) => a.name),
    };
    return splitPills(message.text, all, subagents).flatMap((seg): Array<UserPart | Extract<PillPart, { kind: "pill" }>> =>
      seg.kind === "pill" ? [seg] : tokenizeUserText(seg.text, opts),
    );
  }, [message.text, message.files, message.attachments, all, macroList, subagents]);

  const agentTitle = (alias: string): string | undefined => {
    const mention = message.mentions?.find((m) => m.agent.toLowerCase() === alias.toLowerCase());
    if (!mention) return undefined;
    const model = modelForMention(all, mention);
    const name = model?.displayName ?? mention.model ?? mention.agent;
    return mention.reasoning && mention.reasoning !== "none" ? `${name} · ${reasoningLabel(mention.reasoning)}` : name;
  };
  // A pill's tooltip names the model in full, with the reasoning it was sent at.
  const pillTitle = (h: ModelHandle | null): string | undefined => {
    if (!h) return undefined;
    const sent = message.mentions?.find((m) => m.provider === h.provider && m.model === h.model);
    return modelTitle(all, h.provider, h.model, h.reasoning ?? sent?.reasoning);
  };
  const macroTitle = (name: string) =>
    macroList.find((m) => m.name.toLowerCase() === name.toLowerCase() || m.aliases.some((a) => a.toLowerCase() === name.toLowerCase()))
      ?.description;

  // A pill's menu (desktop: "Show model" / "Copy handle"); the rest is the message's.
  const textRef = useRef<HTMLParagraphElement>(null);
  useContextMenu(
    textRef,
    (origin) => {
      const pill = origin.closest<HTMLElement>("[data-pill]");
      const part = pill ? parts[Number(pill.dataset.pill)] : undefined;
      if (!pill || part?.kind !== "pill") return null;
      if (part.deviceId) {
        const facts = deviceMenuFacts(thisDevice.value, isOwner.value ? peers.value : [], part.deviceId);
        return { label: "Device", title: facts.name, sessionId, target: pill, entries: pillMenu({ kind: "device", ...facts }) };
      }
      const link: LinkHit | null = part.instance
        ? { kind: "instance", subagentId: part.instance, text: instancePill(subagents ?? [], part.instance).handle }
        : part.handle
          ? { kind: "model", handle: part.handle, text: formatModelHandle(part.handle) }
          : null;
      if (!link) return null;
      return { label: "Model", title: part.label, sessionId, target: pill, entries: pillMenu(link) };
    },
    { longPress: "[data-pill]" },
  );

  return (
    <p class="msg-user-text" ref={textRef}>
      {parts.map((p, i) => {
        switch (p.kind) {
          case "text":
            return p.text;
          case "pill":
            if (p.deviceId) {
              // `@coi-sim`: a device; opens Devices on it.
              const id = p.deviceId;
              const self = thisDevice.value;
              const peerList = isOwner.value ? peers.value : [];
              const os = self?.id === id ? self.os : peerList.find((x) => x.deviceId === id)?.os;
              return (
                <button
                  key={i}
                  type="button"
                  class="tc-chip tc-chip-device"
                  data-pill={i}
                  title={deviceTip(self, peerList, id)}
                  onClick={(e) => {
                    e.stopPropagation();
                    openDevicesSheet(id);
                  }}
                >
                  <Icon name={osIconName(os)} class="icon-2xs" />
                  {p.label}
                </button>
              );
            }
            if (p.instance) {
              // `@Subagent #1`: opens that subagent's tab.
              const sub = subagents?.find((s) => s.id === p.instance);
              return (
                <button
                  key={i}
                  type="button"
                  class="tc-chip tc-chip-model"
                  data-pill={i}
                  title={sub?.title || undefined}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (sub) activeSubagentId.value = sub.id;
                  }}
                >
                  {p.label}
                </button>
              );
            }
            return (
              <button
                key={i}
                type="button"
                class="tc-chip tc-chip-model"
                data-pill={i}
                title={pillTitle(p.handle)}
                onClick={(e) => {
                  e.stopPropagation();
                  if (p.handle) openModelProfile(p.handle, e.currentTarget);
                }}
              >
                {p.label}
                {p.device && <span class="tc-chip-dev">{`· ${p.device}`}</span>}
              </button>
            );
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

/**
 * A sent message's menu (desktop: the same): send now, edit or retract while
 * it waits to be read, otherwise copy and quote; its file chips get the file
 * menu. A held finger opens it anywhere on the bubble.
 */
export function useUserMessageMenu(
  ref: RefObject<HTMLElement | null>,
  sessionId: string,
  m: { message: UserMessage; plain: string; mine: boolean; canSendNow: boolean; editing: boolean; onEdit: () => void },
): void {
  useContextMenu(
    ref,
    (origin) => {
      const root = ref.current;
      if (!root || m.editing) return null;
      const hasSelection = hasTextSelection();
      const chip = origin.closest<HTMLElement>("[data-tc-file]");
      if (chip && root.contains(chip)) return fileChipRequest(sessionId, chip, hasSelection);
      const swatch = origin.closest<HTMLElement>(".tc-color");
      const text = root.querySelector<HTMLElement>(".msg-user-text");
      return {
        label: "Message",
        sessionId,
        selectRoot: text ?? root,
        target: root,
        entries: userMessageMenu({
          id: m.message.id,
          text: m.plain,
          unread: m.message.delivery === "unread",
          mine: m.mine,
          canSendNow: m.canSendNow,
          hasSelection,
          canQuote: canChat.value,
          link: swatch?.textContent ? { kind: "color", raw: swatch.textContent.trim() } : null,
        }),
        handle: (a) => {
          if (a.type !== "editUnread") return false;
          m.onEdit();
          return true;
        },
      };
    },
    { longPress: ".msg-user-card" },
  );
}
