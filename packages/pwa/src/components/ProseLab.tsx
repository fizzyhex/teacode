import { useEffect, useRef, useState } from "preact/hooks";
import { reasoningLabel } from "../lib/composer.ts";
import { renderDiscordMarkdown } from "../lib/discord-markdown.ts";
import { isStale, type LabTool, type LabTurn, type LabVariant } from "../lib/prose-lab.ts";
import type { ProseLabPreview } from "../lib/protocol.ts";
import { navigateToHash } from "../lib/routing.ts";
import {
  clearLab,
  editLabMessage,
  labBusy,
  labError,
  labInfo,
  labModel,
  labReasoning,
  labSaving,
  labSettings,
  labSpeaker,
  labTurns,
  loadProseLab,
  proseDirty,
  proseDraft,
  regenerateFrom,
  removeLabTurn,
  revertProse,
  runTurn,
  saveProse,
  selectVariant,
  sendLabMessage,
  setLabSettings,
  setProseDraft,
} from "../state/prose-lab.ts";
import { FineTuneReview } from "./FineTuneReview.tsx";
import { Icon } from "./Icon.tsx";
import { ModelSheet } from "./ModelSheet.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";
import { useConfirmTap } from "./useConfirmTap.ts";

/** Who answers in the simulated channel (the Discord identity the prompt gives the agent). */
const BOT_NAME = "teapilot";

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function Markdown({ text, class: cls }: { text: string; class?: string }) {
  return <div class={cls ? `dc-md ${cls}` : "dc-md"} dangerouslySetInnerHTML={{ __html: renderDiscordMarkdown(text) }} />;
}

// --- Components V2, as Discord draws them (buttons are inert, except Details) -------

interface Component {
  type: number;
  [key: string]: unknown;
}

const BUTTON_STYLE: Record<number, string> = { 1: "primary", 2: "secondary", 3: "success", 4: "danger", 5: "link" };

function DcButton({ c, onDetails }: { c: Component; onDetails: () => void }) {
  const emoji = c.emoji as { name?: string } | undefined;
  const details = typeof c.custom_id === "string" && c.custom_id.startsWith("tc:d:");
  return (
    <button
      type="button"
      class={`dc-button dc-button-${BUTTON_STYLE[Number(c.style)] ?? "secondary"}${details ? " dc-button-live" : ""}`}
      onClick={details ? onDetails : undefined}
      title={details ? "Show the tools this turn ran" : "Buttons don't act in the lab"}
    >
      {emoji?.name && <span class="dc-button-emoji">{emoji.name}</span>}
      {String(c.label ?? "")}
      {Number(c.style) === 5 && <Icon name="arrow-square-out" class="icon-2xs" />}
    </button>
  );
}

function Placeholder({ url, label }: { url: unknown; label: string }) {
  const name = typeof url === "string" ? url.replace(/^attachment:\/\//, "") : "";
  return (
    <div class="dc-media" title={name}>
      <Icon name="image" class="icon-sm" />
      <span>{name || label}</span>
    </div>
  );
}

function DcComponent({ c, onDetails }: { c: Component; onDetails: () => void }) {
  const kids = (Array.isArray(c.components) ? c.components : []) as Component[];
  switch (c.type) {
    case 10:
      return <Markdown text={String(c.content ?? "")} />;
    case 9: {
      const accessory = c.accessory as Component | undefined;
      return (
        <div class="dc-section">
          <div class="dc-section-body">
            {kids.map((k, i) => (
              <DcComponent key={i} c={k} onDetails={onDetails} />
            ))}
          </div>
          {accessory?.type === 2 && <DcButton c={accessory} onDetails={onDetails} />}
          {accessory?.type === 11 && <Placeholder url={(accessory.media as { url?: string })?.url} label="thumbnail" />}
        </div>
      );
    }
    case 14:
      return <div class={c.divider === false ? "dc-separator dc-separator-space" : "dc-separator"} />;
    case 12:
      return (
        <div class="dc-gallery">
          {((c.items ?? []) as { media?: { url?: string } }[]).map((item, i) => (
            <Placeholder key={i} url={item.media?.url} label="image" />
          ))}
        </div>
      );
    case 11:
      return <Placeholder url={(c.media as { url?: string })?.url} label="thumbnail" />;
    case 13:
      return <Placeholder url={(c.file as { url?: string })?.url} label="file" />;
    case 1:
      return (
        <div class="dc-action-row">
          {kids.map((k, i) => (k.type === 2 ? <DcButton key={i} c={k} onDetails={onDetails} /> : null))}
        </div>
      );
    case 17: {
      const accent = typeof c.accent_color === "number" ? `#${c.accent_color.toString(16).padStart(6, "0")}` : undefined;
      return (
        <div class="dc-container" style={accent ? { borderLeftColor: accent } : undefined}>
          {kids.map((k, i) => (
            <DcComponent key={i} c={k} onDetails={onDetails} />
          ))}
        </div>
      );
    }
    default:
      return null;
  }
}

function ToolList({ tools, summary }: { tools: { title: string; status: string; command?: string; durationMs?: number }[]; summary?: string }) {
  return (
    <div class="dc-ephemeral">
      <div class="dc-ephemeral-note">Only you can see this</div>
      {summary && <div class="dc-subtext">{summary}</div>}
      {tools.length === 0 ? (
        <div class="dc-subtext">No tools ran.</div>
      ) : (
        <ul class="lab-tools">
          {tools.map((t, i) => (
            <li key={i}>
              <span class={`lab-tool-glyph lab-tool-${t.status}`}>{t.status === "completed" ? "✓" : t.status === "failed" ? "✗" : "…"}</span>
              <span class="lab-tool-title">{t.title}</span>
              {t.durationMs !== undefined && <span class="lab-tool-time">{seconds(t.durationMs)}</span>}
              {t.command && <pre class="lab-tool-cmd">{t.command}</pre>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A finished answer as the adapter would post it. */
function Preview({ preview }: { preview: ProseLabPreview }) {
  const [details, setDetails] = useState(false);
  const toggle = () => setDetails((d) => !d);
  return (
    <>
      {preview.kind === "lines" ? (
        preview.lines.map((line, i) => {
          const last = i === preview.lines.length - 1;
          return (
            <div key={i}>
              {i > 0 && <div class="dc-typing">typing · {seconds(preview.delaysMs[i] ?? 0)}</div>}
              <div class="dc-msg dc-msg-line">
                <Markdown text={line} />
                {last && preview.toolCalls > 0 && <DcButton c={{ type: 2, style: 2, label: "Details", custom_id: "tc:d:lab" }} onDetails={toggle} />}
              </div>
            </div>
          );
        })
      ) : preview.messages.length === 0 ? (
        <div class="dc-subtext">Nothing would be posted.</div>
      ) : (
        preview.messages.map((m, i) => (
          <div key={i} class="dc-msg dc-msg-v2">
            {(m.components as Component[]).map((c, j) => (
              <DcComponent key={j} c={c} onDetails={toggle} />
            ))}
            {m.files.length > 0 && (
              <div class="dc-files">
                {m.files.map((f) => (
                  <span key={f} class="dc-file">
                    <Icon name="file" class="icon-2xs" />
                    {f}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))
      )}
      {details && <ToolList tools={preview.tools} summary={preview.summary} />}
    </>
  );
}

/** A run still going: its text so far and what it's doing. */
function Running({ text, tools }: { text: string; tools: LabTool[] }) {
  const [details, setDetails] = useState(false);
  const current = [...tools].reverse().find((t) => t.status === "running");
  return (
    <>
      {text ? <Markdown text={text} class="dc-msg lab-streaming" /> : <div class="dc-typing lab-typing">{BOT_NAME} is typing…</div>}
      <div class="lab-activity">
        <span class="shimmer-text">{current ? current.title : tools.length > 0 ? `${tools.length} tool${tools.length === 1 ? "" : "s"} ran` : "writing"}</span>
        {tools.length > 0 && (
          <button type="button" class="lab-link" onClick={() => setDetails((d) => !d)}>
            {details ? "Hide tools" : "Details"}
          </button>
        )}
      </div>
      {details && <ToolList tools={tools} />}
    </>
  );
}

function VariantBody({ v }: { v: LabVariant }) {
  if (v.status === "running") return <Running text={v.text} tools={v.tools} />;
  if (v.status === "error") return <div class="dc-subtext lab-error">⚠️ {v.error ?? "The run failed."}</div>;
  return v.preview ? <Preview preview={v.preview} /> : <Markdown text={v.text} />;
}

function VariantLabel({ v }: { v: LabVariant }) {
  return (
    <span class="lab-variant-label" title={`${v.model.provider}/${v.model.id}`}>
      {v.model.label}
      {v.model.reasoning && v.model.reasoning !== "none" ? ` · ${reasoningLabel(v.model.reasoning)}` : ""}
      <span class={v.prose.saved ? "lab-tag" : "lab-tag lab-tag-edited"}>
        {v.prose.tag} {v.prose.saved ? "saved" : "edited"}
      </span>
      <span class="lab-time">{clock(v.createdAt)}</span>
    </span>
  );
}

function Pager({ index, count, onPick }: { index: number; count: number; onPick: (i: number) => void }) {
  if (count < 2) return null;
  return (
    <span class="lab-pager">
      <button type="button" class="lab-icon-btn" disabled={index <= 0} onClick={() => onPick(index - 1)} aria-label="Previous answer">
        ◀
      </button>
      <span class="lab-pager-count">
        {index + 1}/{count}
      </span>
      <button type="button" class="lab-icon-btn" disabled={index >= count - 1} onClick={() => onPick(index + 1)} aria-label="Next answer">
        ▶
      </button>
    </span>
  );
}

function Avatar({ name, bot }: { name: string; bot?: boolean }) {
  return <div class={bot ? "dc-avatar dc-avatar-bot" : "dc-avatar"}>{bot ? <Icon name="teacup-fill" class="icon-sm" /> : name.slice(0, 1).toUpperCase()}</div>;
}

function UserMessage({ turn, index }: { turn: LabTurn; index: number }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(turn.user);
  const busy = labBusy.value;
  const [armed, tap] = useConfirmTap(() => removeLabTurn(index));
  const commit = () => {
    if (text.trim() && text.trim() !== turn.user) editLabMessage(index, text);
    setEditing(false);
  };
  return (
    <div class="dc-row">
      <Avatar name={labSpeaker.value} />
      <div class="dc-row-body">
        <div class="dc-head">
          <span class="dc-name">{labSpeaker.value}</span>
          <span class="lab-row-actions">
            {!editing && (
              <button type="button" class="lab-link" onClick={() => { setText(turn.user); setEditing(true); }}>
                Edit
              </button>
            )}
            <button type="button" class={armed ? "lab-link lab-link-danger" : "lab-link"} disabled={busy} onClick={tap}>
              {armed ? "Tap again" : "Remove"}
            </button>
          </span>
        </div>
        {editing ? (
          <div class="lab-edit">
            <textarea
              class="lab-textarea lab-edit-text"
              value={text}
              rows={Math.min(8, text.split("\n").length + 1)}
              onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  commit();
                } else if (e.key === "Escape") setEditing(false);
              }}
            />
            <div class="lab-edit-actions">
              <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => setEditing(false)}>
                Cancel
              </button>
              <button type="button" class="mesh-btn mesh-btn-primary" onClick={commit}>
                Save
              </button>
            </div>
          </div>
        ) : (
          <Markdown text={turn.user} />
        )}
      </div>
    </div>
  );
}

function Answer({ turn, index }: { turn: LabTurn; index: number }) {
  const [compare, setCompare] = useState(false);
  const [other, setOther] = useState(0);
  const busy = labBusy.value;
  const v = turn.variants[turn.selected];
  const stale = isStale(labTurns.value, index);
  if (!v) {
    return (
      <div class="dc-row">
        <Avatar name={BOT_NAME} bot />
        <div class="dc-row-body">
          <button type="button" class="mesh-btn" disabled={busy} onClick={() => void runTurn(index)}>
            ↻ Answer
          </button>
        </div>
      </div>
    );
  }
  const otherIndex = Math.min(other, turn.variants.length - 1);
  const shown = compare ? [turn.selected, otherIndex === turn.selected ? (turn.selected === 0 ? 1 : turn.selected - 1) : otherIndex] : [turn.selected];
  return (
    <div class={stale ? "dc-row lab-answer lab-stale" : "dc-row lab-answer"}>
      <Avatar name={BOT_NAME} bot />
      <div class="dc-row-body">
        <div class="dc-head">
          <span class="dc-name dc-name-bot">{BOT_NAME}</span>
          <span class="dc-app-tag">APP</span>
          <span class="lab-row-actions">
            <Pager index={turn.selected} count={turn.variants.length} onPick={(i) => selectVariant(index, i)} />
            <button
              type="button"
              class="lab-icon-btn"
              disabled={busy}
              title="Answer again with the guide and model as they are now"
              onClick={() => void runTurn(index)}
            >
              ↻
            </button>
            {turn.variants.length > 1 && (
              <button
                type="button"
                class={compare ? "lab-link lab-link-on" : "lab-link"}
                onClick={() => {
                  setOther(turn.selected === 0 ? 1 : turn.selected - 1);
                  setCompare((c) => !c);
                }}
              >
                Compare
              </button>
            )}
          </span>
        </div>
        {stale && (
          <div class="lab-stale-note">
            Written for an earlier version of this conversation.
            <button type="button" class="lab-link" disabled={busy} onClick={() => void regenerateFrom(index)}>
              ↻ from here
            </button>
          </div>
        )}
        <div class={compare ? "lab-compare" : undefined}>
          {shown.map((vi, col) => {
            const variant = turn.variants[vi]!;
            return (
              <div key={variant.id} class="lab-variant">
                <div class="lab-variant-head">
                  <VariantLabel v={variant} />
                  {compare && col === 1 && <Pager index={vi} count={turn.variants.length} onPick={setOther} />}
                </div>
                <VariantBody v={variant} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ModelChip() {
  const [open, setOpen] = useState(false);
  const model = labModel.value;
  const effort = labReasoning.value;
  return (
    <>
      <button type="button" class="lab-chip" onClick={() => setOpen(true)} title="The model that answers">
        {model ? <ProviderLogo provider={model.provider} size="xs" /> : <Icon name="sparkle" class="icon-xs" />}
        <span>{model ? model.nickname?.trim() || model.displayName : "Pick a model"}</span>
        {effort && effort !== "none" && <span class={`effort-pill effort-pill-${effort}`}>{reasoningLabel(effort)}</span>}
        <Icon name="caret-down" class="icon-2xs" />
      </button>
      {open && (
        <ModelSheet
          current={model}
          currentReasoning={effort}
          onPick={(m, reasoning, close) => {
            setLabSettings({ model: `${m.provider}/${m.id}`, ...(reasoning ? { reasoning } : {}) });
            if (close) setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function Editor() {
  const info = labInfo.value;
  const draft = proseDraft.value ?? info?.prose ?? "";
  const dirty = proseDirty.value;
  const file = info?.path ? info.path.split(/[\\/]/).slice(-2).join("/") : null;
  return (
    <section class="lab-pane lab-editor" aria-label="Writing guide">
      <div class="lab-toolbar">
        <span class="lab-pane-title">
          Writing guide
          {dirty && <span class="lab-dirty" title="Unsaved changes" aria-label="Unsaved changes" />}
        </span>
        <span class="lab-file" title={info?.path ?? "The daemon runs compiled: the guide it was built with"}>
          {file ?? "embedded (read-only)"}
        </span>
        <span class="lab-toolbar-end">
          <button type="button" class="mesh-btn mesh-btn-quiet" disabled={!dirty} onClick={revertProse}>
            Revert to file
          </button>
          <button
            type="button"
            class="mesh-btn mesh-btn-primary"
            disabled={!dirty || !info?.path || labSaving.value}
            onClick={() => void saveProse()}
            title="Ctrl+S"
          >
            {labSaving.value ? "Saving…" : "Save"}
          </button>
        </span>
      </div>
      <textarea
        class="lab-textarea lab-prose"
        spellcheck={false}
        value={draft}
        disabled={!info}
        onInput={(e) => setProseDraft((e.target as HTMLTextAreaElement).value)}
      />
      <p class="lab-hint">Unsaved changes are used for runs. Real Discord sessions use the guide the daemon was built with.</p>
    </section>
  );
}

function Composer() {
  const [text, setText] = useState("");
  const busy = labBusy.value;
  const send = () => {
    if (!text.trim() || busy) return;
    void sendLabMessage(text);
    setText("");
  };
  return (
    <div class="lab-composer">
      <textarea
        class="lab-textarea lab-composer-text"
        placeholder={`Message #prose-lab as ${labSpeaker.value}`}
        rows={2}
        value={text}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            send();
          }
        }}
      />
      <button type="button" class="mesh-btn mesh-btn-primary" disabled={!text.trim() || busy} onClick={send}>
        Send
      </button>
    </div>
  );
}

function Conversation() {
  const turns = labTurns.value;
  const busy = labBusy.value;
  const [armed, tap] = useConfirmTap(() => void clearLab());
  const end = useRef<HTMLDivElement | null>(null);
  const count = turns.length;
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [count]);
  return (
    <section class="lab-pane lab-chat" aria-label="Conversation">
      <div class="lab-toolbar">
        <ModelChip />
        <label class="lab-speaker">
          <span>as</span>
          <input
            class="mesh-input lab-speaker-input"
            value={labSettings.value.speaker ?? ""}
            placeholder={labSpeaker.value}
            aria-label="Speaker name"
            onInput={(e) => setLabSettings({ speaker: (e.target as HTMLInputElement).value })}
          />
        </label>
        <span class="lab-toolbar-end">
          <button type="button" class="mesh-btn" disabled={busy || count === 0} onClick={() => void regenerateFrom(0)}>
            ↻ Regenerate all
          </button>
          <button type="button" class={armed ? "mesh-btn mesh-btn-danger" : "mesh-btn mesh-btn-quiet"} disabled={count === 0} onClick={tap}>
            {armed ? "Tap again" : "Clear"}
          </button>
        </span>
      </div>
      <div class="lab-channel">
        <div class="lab-channel-name"># prose-lab</div>
        {count === 0 && <p class="lab-empty">Say something the way you would on Discord. Each answer is a real turn, written by the guide on the left.</p>}
        {turns.map((t, i) => (
          <div key={t.id} class="lab-turn">
            <UserMessage turn={t} index={i} />
            <Answer turn={t} index={i} />
          </div>
        ))}
        <div ref={end} />
      </div>
      <Composer />
    </section>
  );
}

/**
 * `#prose-lab`: the Discord writing guide (prose.md) on the left, a simulated channel on the right;
 * its Fine Tune tab reviews the rewrites sent from Discord. Owner only.
 */
export function ProseLab() {
  const [tab, setTab] = useState<"guide" | "finetune">("guide");
  useEffect(() => {
    void loadProseLab();
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (proseDirty.value && labInfo.value?.path) void saveProse();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div class="prose-lab">
      <header class="lab-header">
        <button type="button" class="icon-btn" onClick={() => navigateToHash("#")} aria-label="Back">
          <Icon name="arrow-left" />
        </button>
        <h1 class="lab-title">Prose lab</h1>
        <span class="lab-sub">{tab === "guide" ? "Try the Discord writing guide on real turns" : "Better answers sent from Discord, for DPO"}</span>
        <span class="lab-toolbar-end" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "guide"} class={tab === "guide" ? "lab-link lab-link-on" : "lab-link"} onClick={() => setTab("guide")}>
            Guide
          </button>
          <button type="button" role="tab" aria-selected={tab === "finetune"} class={tab === "finetune" ? "lab-link lab-link-on" : "lab-link"} onClick={() => setTab("finetune")}>
            Fine Tune
          </button>
        </span>
      </header>
      {labError.value && <p class="mesh-error-text lab-banner">{labError.value}</p>}
      {tab === "guide" ? (
        <div class="lab-panes">
          <Editor />
          <Conversation />
        </div>
      ) : (
        <FineTuneReview />
      )}
    </div>
  );
}
