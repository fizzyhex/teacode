// What an automation's creator may see, checked the way the proxy checks a
// turn's prompter (proxy/permissions.ts PermissionResolver). A guest's
// automation is told only about what they could read themselves: its trigger
// and scope channels must be ones they can view when it's made, and each event
// is dropped unless they can view its channel right then (message and reaction
// events also need Read Message History). Member events have no channel: the
// creator must be in the server, as every proxy call scoped to one requires.
// The owner's automations are not filtered: the owner runs the machine.

import { PermissionFlagsBits } from "discord-api-types/v10";
import type { PermissionResolver } from "../proxy/permissions.ts";
import type { EventName } from "./triggers.ts";

const P = PermissionFlagsBits;

/** The channel permissions the creator needs to be told about an event. */
export function eventNeeds(event: EventName): bigint {
  switch (event) {
    case "message":
    case "message-edit":
    case "message-delete":
    case "reaction-add":
    case "reaction-remove":
      return P.ViewChannel | P.ReadMessageHistory;
    case "thread-create":
      return P.ViewChannel;
    case "member-join":
    case "member-leave":
      return 0n;
  }
}

type Resolver = Pick<PermissionResolver, "permissions" | "standing">;

/** Whether `userId` has every bit of `needs` in the channel (false when Discord can't be asked). */
export async function canIn(resolver: Resolver, userId: string, guildId: string, channelId: string, needs: bigint): Promise<boolean> {
  const perms = await resolver.permissions(userId, { guildId, channelId }).catch(() => 0n);
  return (perms & needs) === needs;
}

/**
 * Whether an event may reach the creator's automation: they can view its
 * channel now, or for a member event, they're in the server.
 */
export async function creatorMaySee(
  resolver: Resolver,
  creatorId: string,
  guildId: string,
  event: EventName,
  channelId: string | null,
): Promise<boolean> {
  const needs = eventNeeds(event);
  if (needs === 0n || !channelId) {
    if (needs !== 0n) return false;
    const standing = await resolver.standing(creatorId, guildId).catch(() => null);
    return standing !== null;
  }
  return canIn(resolver, creatorId, guildId, channelId, needs);
}
