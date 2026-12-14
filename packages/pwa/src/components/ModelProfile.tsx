// The model profile card: opened from a pill (composer or sent message) or a
// reply's byline. A banner of the provider's mark, the model's name (and the
// owner's nickname for it, editable inline), and a few quiet facts.
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { fallbackHandleLabel, modelForHandle, modelLabel, type ModelHandle } from "@teacode/protocol/mentions";
import { formatContextWindow, reasoningLabel, reasoningLevels } from "../lib/composer.ts";
import type { ChatSection, ModelInfo } from "../lib/protocol.ts";
import { providerBrandKey, providerLabel, providerLogoUrl } from "../lib/providers.ts";
import { closeModelProfile, modelProfile, openModelProfile, setModelBehavior, setModelDefault, setModelNickname, type ProfileAnchor } from "../state/composer.ts";
import { contextUsage } from "../state/context.ts";
import { activeSession, daemonIdentity, hostName, isOwner, models } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { PerfSection } from "./ModelPerf.tsx";
import { useCopyFeedback } from "./MessageActionBar.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";
import { useEscape } from "./useDismiss.ts";

/** A reply's byline name: the author's nickname when it has one; opens the card. */
export function BylineName({ section, label }: { section: ChatSection; label: string }) {
  const a = section.author;
  const model = a ? models.value.find((m) => m.provider === a.provider && m.id === a.model) : undefined;
  const nick = model?.nickname?.trim();
  const text = nick || label;
  if (!a) return <span class="section-byline-name">{text}</span>;
  return (
    <button
      type="button"
      class="section-byline-name section-byline-btn"
      onClick={(e) => {
        e.stopPropagation();
        openModelProfile({ provider: a.provider, model: a.model }, e.currentTarget);
      }}
    >
      {text}
    </button>
  );
}

let bannerSeq = 0;

/** The provider's mark tiled on a slant, tinted, fading into the card. */
function Banner({ provider }: { provider: string }) {
  const [id] = useState(() => `mpb-${++bannerSeq}`);
  const logo = providerLogoUrl(provider);
  const letter = (providerLabel(provider).charAt(0) || "?").toUpperCase();
  const mark = (x: number, y: number) =>
    logo ? (
      <image href={logo} x={x} y={y} width={20} height={20} filter={`url(#${id}-tint)`} />
    ) : (
      <text x={x + 10} y={y + 15} text-anchor="middle" class="mp-banner-letter">
        {letter}
      </text>
    );
  return (
    <div class="mp-banner" aria-hidden="true">
      <svg class="mp-banner-art" width="100%" height="100%">
        <defs>
          <filter id={`${id}-tint`} color-interpolation-filters="sRGB">
            <feFlood class="mp-flood" />
            <feComposite in2="SourceAlpha" operator="in" />
          </filter>
          <pattern id={`${id}-pat`} width={56} height={56} patternUnits="userSpaceOnUse" patternTransform="rotate(-30)">
            {mark(4, 4)}
            {mark(32, 32)}
          </pattern>
          <linearGradient id={`${id}-fade`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#fff" stop-opacity="1" />
            <stop offset="0.55" stop-color="#fff" stop-opacity="0.7" />
            <stop offset="1" stop-color="#fff" stop-opacity="0" />
          </linearGradient>
          <mask id={`${id}-mask`}>
            <rect width="100%" height="100%" fill={`url(#${id}-fade)`} />
          </mask>
        </defs>
        <rect width="100%" height="100%" fill={`url(#${id}-pat)`} mask={`url(#${id}-mask)`} class="mp-banner-tiles" />
      </svg>
    </div>
  );
}

/** Text that copies itself when tapped, and ticks (the message bars' check) for a moment after. */
function CopyText({ text, class: cls, children }: { text: string; class?: string; children: ComponentChildren }) {
  const [copied, copy] = useCopyFeedback();
  return (
    <button
      type="button"
      class={`mp-copy ${cls ?? ""}`}
      title={copied ? "Copied" : "Copy"}
      aria-label={copied ? "Copied" : `Copy ${text}`}
      onClick={() => copy(text)}
    >
      <span class="mp-copy-text">{children}</span>
      {copied && <Icon name="check" class="icon-xs mp-copy-tick" />}
    </button>
  );
}

function NicknameEditor({ model }: { model: ModelInfo }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const nick = model.nickname?.trim();
  const owner = isOwner.value;

  useLayoutEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  if (editing) {
    const save = () => {
      setEditing(false);
      const next = value.trim();
      if (next !== (nick ?? "")) void setModelNickname(model, next || null);
    };
    return (
      <input
        ref={inputRef}
        class="mp-nick-input"
        value={value}
        maxLength={40}
        placeholder={model.displayName}
        aria-label="Nickname"
        onInput={(e) => setValue((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            save();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setEditing(false);
          }
        }}
        onBlur={save}
      />
    );
  }
  return (
    <div class="mp-names">
      <div class="mp-name-row">
        <CopyText text={modelLabel(model)} class="mp-name">
          {modelLabel(model)}
        </CopyText>
        {owner && (
          <button
            type="button"
            class="icon-btn icon-btn-xs mp-nick-edit"
            aria-label={nick ? "Rename" : "Give it a nickname"}
            title={nick ? "Rename" : "Nickname"}
            onClick={() => {
              setValue(nick ?? "");
              setEditing(true);
            }}
          >
            <Icon name="pencil-simple" />
          </button>
        )}
      </div>
      {nick && <span class="mp-realname">{model.displayName}</span>}
    </div>
  );
}

function Fact({ label, hint, children }: { label: string; hint?: string; children: ComponentChildren }) {
  return (
    <div class="mp-fact">
      <span class={hint ? "mp-fact-label mp-fact-hint" : "mp-fact-label"} title={hint}>
        {label}
      </span>
      <span class="mp-fact-value">{children}</span>
    </div>
  );
}

const BEHAVIORS = [
  {
    key: "stock",
    label: "Stock mode",
    hint: "Its own prompt and tools",
    title: "Keeps the agent's own system prompt and tools; teacode adds only what it lacks",
  },
  { key: "prose", label: "Prose", hint: "Tone and formatting guidance", title: "Appends the prose guidance to its system prompt" },
] as const;

/** Stock mode and prose, where the model offers them: the owner switches them; others see the ones that are on. */
function BehaviorFacts({ model }: { model: ModelInfo }) {
  const owner = isOwner.value;
  return (
    <>
      {BEHAVIORS.map((b) => {
        const on = model[b.key] === true;
        if (!model.behaviors?.includes(b.key) || !(owner || on)) return null;
        return (
          <Fact key={b.key} label={b.label}>
            <span class="mp-behavior">
              <button
                type="button"
                role="switch"
                aria-checked={on}
                aria-label={b.label}
                title={b.title}
                class={on ? "switch switch-on" : "switch"}
                disabled={!owner}
                onClick={() => void setModelBehavior(model, b.key, !on)}
              >
                <span class="switch-knob" />
              </button>
              <span class="mp-muted mp-behavior-hint">{b.hint}</span>
            </span>
          </Fact>
        );
      })}
    </>
  );
}

/** The owner's default model (where a message naming none goes): the owner switches it; others see it only when on. */
function DefaultFact({ model }: { model: ModelInfo }) {
  const owner = isOwner.value;
  const on = model.isDefault === true;
  if (model.placeholder || !(owner || on)) return null;
  return (
    <Fact label="Default model">
      <span class="mp-behavior">
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Default model"
          title="Messages that name no model, in a session without one, go to this model"
          class={on ? "switch switch-on" : "switch"}
          disabled={!owner}
          onClick={() => void setModelDefault(model, !on)}
        >
          <span class="switch-knob" />
        </button>
        <span class="mp-muted mp-behavior-hint">When no model is named</span>
      </span>
    </Fact>
  );
}

function ProfileBody({ handle, model }: { handle: ModelHandle; model: ModelInfo | undefined }) {
  const provider = model?.provider ?? handle.provider;
  const localName = daemonIdentity.value?.deviceName || hostName.value || "This device";
  const levels = model ? reasoningLevels(model) : [];

  return (
    <>
      <Banner provider={provider} />
      <div class="mp-body">
        <div class="mp-head">
          <span class="mp-logo">
            <ProviderLogo provider={provider} size="md" />
          </span>
          {model ? (
            <NicknameEditor model={model} />
          ) : (
            <div class="mp-names">
              <span class="mp-name">{fallbackHandleLabel(handle)}</span>
              <span class="mp-realname">Not available right now</span>
            </div>
          )}
        </div>
        <div class="mp-facts">
          <Fact label="Model">
            <CopyText text={handle.model} class="mp-id-pill">
              <span class="mp-id-provider">{providerLabel(provider)}</span>
              <code class="mp-id">{handle.model}</code>
            </CopyText>
          </Fact>
          <Fact label="Device">
            {model?.device ? (
              <>
                {model.device.name}
                <span class="mp-muted">
                  {model.runsOn === "remote-session" ? " · runs there" : " · tools run locally"}
                </span>
              </>
            ) : (
              <>
                {localName}
                <span class="mp-muted"> · This device</span>
              </>
            )}
          </Fact>
          {model && model.contextWindow > 0 && (
            <Fact label="Context">
              <span class="mp-mono">
                {formatContextWindow(model.contextWindow)}
                {model.maxOutputTokens ? (
                  <span class="mp-muted">{` · ${formatContextWindow(model.maxOutputTokens)} out`}</span>
                ) : null}
              </span>
            </Fact>
          )}
          {levels.length > 0 && model && (
            <Fact label="Reasoning" hint={`Default: ${reasoningLabel(model.defaultReasoning)}`}>
              <span class="mp-levels">
                {levels.map((lvl) => (
                  <span key={lvl} class="effort-pill mp-level">
                    {reasoningLabel(lvl)}
                  </span>
                ))}
              </span>
            </Fact>
          )}
          {model && <Fact label="Transport">{model.transport}</Fact>}
          {model && <DefaultFact model={model} />}
          {model && <BehaviorFacts model={model} />}
        </div>
        <PerfSection
          turns={activeSession.value?.turns ?? []}
          modelKey={`${provider}/${handle.model}`}
          context={contextUsage.value}
          limits={model?.usageLimits}
        />
      </div>
    </>
  );
}

const CARD_W = 300;
const GAP = 8;

function place(anchor: ProfileAnchor | null, h: number): { left: number; top: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(CARD_W, vw - 2 * GAP);
  if (!anchor) return { left: (vw - w) / 2, top: Math.max(GAP, (vh - h) / 2) };
  const left = Math.min(Math.max(GAP, anchor.left), vw - w - GAP);
  const above = anchor.top - GAP - h;
  const below = anchor.bottom + GAP;
  const top = above >= GAP ? above : below + h <= vh - GAP ? below : Math.max(GAP, vh - h - GAP);
  return { left, top };
}

/** Mounted once; shows the card while `modelProfile` holds a model. */
export function ModelProfileHost() {
  const target = modelProfile.value;
  const cardRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useEscape(Boolean(target), closeModelProfile);

  useLayoutEffect(() => {
    if (!target) {
      setPos(null);
      return;
    }
    const card = cardRef.current;
    const update = () => setPos(place(target.anchor, card?.offsetHeight ?? 320));
    update();
    // Opening Performance (or a turn finishing under it) changes the card's height: place it again.
    if (!card || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(card);
    return () => ro.disconnect();
  }, [target]);

  if (!target) return null;
  const model = modelForHandle(models.value, target.handle);
  const provider = model?.provider ?? target.handle.provider;
  return (
    <div class="mp-backdrop" onClick={closeModelProfile}>
      <div
        ref={cardRef}
        class="mp-card"
        role="dialog"
        aria-label={model ? modelLabel(model) : "Model"}
        data-provider-brand={providerBrandKey(provider)}
        style={pos ? { left: `${pos.left}px`, top: `${pos.top}px` } : { visibility: "hidden" }}
        onClick={(e) => e.stopPropagation()}
      >
        <ProfileBody handle={target.handle} model={model} />
      </div>
    </div>
  );
}
