import type { UserMessage } from "./protocol.ts";

/**
 * Delivery ticks only say something for messages that waited: ones sent while
 * the agent was busy or sent without follow-up (unread now, or read later and
 * so carrying a `readAt`). A message that started a turn was read when sent
 * and shows just its time.
 */
export function shouldShowDeliveryTicks(message: Pick<UserMessage, "delivery" | "readAt">): boolean {
  return message.delivery === "unread" || message.delivery === "queued" || Boolean(message.readAt);
}

export const NO_FOLLOW_UP_LABEL = "Sent without follow-up";

/**
 * The tick popover's two lines. `time` formats an ISO time as a clock time
 * ("" when it can't). Unread steers say "Unread", ones the agent holds for its
 * next step "Queued"; a message sent without follow-up says what it waits for instead.
 */
export function deliveryPopoverText(
  message: Pick<UserMessage, "delivery" | "readAt" | "timestamp" | "noFollowUp">,
  time: (iso: string) => string,
): { primary: string; secondary: string | null } {
  const sent = time(message.timestamp);
  const read = message.readAt ? time(message.readAt) : sent;
  if (message.delivery === "unread") {
    if (message.noFollowUp) {
      return { primary: "Waiting for the next turn", secondary: sent ? `${NO_FOLLOW_UP_LABEL} at ${sent}` : NO_FOLLOW_UP_LABEL };
    }
    return { primary: "Unread", secondary: sent ? `Delivered ${sent}` : null };
  }
  if (message.delivery === "queued") {
    return { primary: "Queued", secondary: sent ? `The agent reads it at its next step · Sent ${sent}` : "The agent reads it at its next step" };
  }
  const primary = read ? `Read ${read}` : "Read";
  if (message.noFollowUp) return { primary, secondary: sent ? `${NO_FOLLOW_UP_LABEL} at ${sent}` : NO_FOLLOW_UP_LABEL };
  return { primary, secondary: message.readAt && sent ? `Sent ${sent}` : null };
}
