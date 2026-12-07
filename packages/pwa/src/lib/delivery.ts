import type { UserMessage } from "./protocol.ts";

/**
 * Delivery ticks only say something for messages that waited: ones sent while
 * the agent was busy (unread now, or read later and so carrying a `readAt`).
 * A message that started a turn was read when sent and shows just its time.
 */
export function shouldShowDeliveryTicks(message: Pick<UserMessage, "delivery" | "readAt">): boolean {
  return message.delivery === "unread" || Boolean(message.readAt);
}
