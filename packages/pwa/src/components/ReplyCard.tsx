// One model's message: a run of its replies, with its own tool calls between
// and after them in order, under one byline and one action bar
// (lib/section-author.ts groupReplies; desktop: app/reply_groups.rs). Each
// reply keeps its own menu (copy it, its file), so per-reply actions stay a
// right-click or a held finger away.

import { Fragment, type ComponentChildren } from "preact";
import type { ChatSection } from "../lib/protocol.ts";
import { reasoningLabel } from "../lib/composer.ts";
import { replyText, type SectionByline } from "../lib/section-author.ts";
import { BylineName } from "./ModelProfile.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";
import { Icon } from "./Icon.tsx";
import { MarkdownBody } from "./MessageBody.tsx";
import { MessageActionBar, shouldIgnoreMessageTap, useCopyFeedback, type MessageActionItem } from "./MessageActionBar.tsx";

/** A member of the message, in order: a reply, or a step drawn by the transcript. */
export type ReplyPart = { kind: "section"; section: ChatSection } | { kind: "step"; key: string; node: ComponentChildren };

export function ReplyCard({
  sessionId,
  parts,
  sections,
  byline,
  actionBarVisible,
  actionBarDocked,
  onSelect,
}: {
  sessionId: string;
  parts: ReplyPart[];
  /** The replies alone, for Copy. */
  sections: ChatSection[];
  byline: SectionByline | null;
  actionBarVisible: boolean;
  actionBarDocked: boolean;
  onSelect: () => void;
}) {
  const [copied, triggerCopy] = useCopyFeedback();
  const first = sections[0]!;

  const actions: MessageActionItem[] = [
    {
      id: "copy",
      label: copied ? "Copied" : "Copy",
      icon: copied ? "check" : "copy",
      tone: copied ? "leaf" : "default",
      onAction: () => triggerCopy(replyText(sections)),
    },
  ];

  return (
    <article
      class="msg-row msg-row-assistant"
      aria-label="Assistant response"
      onClick={(e) => {
        if (!shouldIgnoreMessageTap(e.target)) {
          onSelect();
        }
      }}
    >
      {byline && (
        <div class="section-byline">
          {byline.provider && <ProviderLogo provider={byline.provider} size="xs" />}
          <BylineName section={first} label={byline.label} />
          {byline.effort && byline.effort !== "none" && (
            <span class="section-byline-effort">{reasoningLabel(byline.effort)}</span>
          )}
        </div>
      )}
      {parts.map((part) =>
        part.kind === "section" ? (
          <Fragment key={`s-${part.section.id}`}>
            {/* A reply open in its own tab, marked where it sits in the message. */}
            {part.section.pinned && (
              <div class="section-pin-badge">
                <Icon name="push-pin-fill" class="icon-xs" />
                <span>Pinned</span>
              </div>
            )}
            <MarkdownBody sessionId={sessionId} section={part.section} />
          </Fragment>
        ) : (
          <div key={part.key} class="reply-step">
            {part.node}
          </div>
        ),
      )}
      <MessageActionBar
        actions={actions}
        align="left"
        visible={actionBarVisible}
        docked={actionBarDocked}
        ariaLabel="Assistant response actions"
      />
    </article>
  );
}
