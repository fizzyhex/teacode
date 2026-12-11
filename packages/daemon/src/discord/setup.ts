// `discord.configure`: check a bot token with Discord and learn who owns the app.

import { PermissionFlagsBits, TeamMemberMembershipState, type APIApplication } from "discord-api-types/v10";
import { createRest, DiscordRest } from "./rest.ts";

/**
 * What the install link asks for. The everyday set: see and send in channels and
 * threads, start threads, embed, upload, react, read history, use the app's emoji.
 * Manage Messages (tidy status messages, pins), Manage Webhooks (mirroring messages
 * sent from other clients, P6), and Manage Roles / Channels are there for the
 * agent's Discord tools (P5), which still ask for approval per turn and are bounded
 * by the prompter's own permissions; a server admin can untick them when adding it.
 */
export const INSTALL_PERMISSIONS =
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.SendMessagesInThreads |
  PermissionFlagsBits.CreatePublicThreads |
  PermissionFlagsBits.CreatePrivateThreads |
  PermissionFlagsBits.EmbedLinks |
  PermissionFlagsBits.AttachFiles |
  PermissionFlagsBits.AddReactions |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.UseExternalEmojis |
  PermissionFlagsBits.ManageMessages |
  PermissionFlagsBits.ManageWebhooks |
  PermissionFlagsBits.ManageRoles |
  PermissionFlagsBits.ManageChannels;

export function installUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&scope=bot+applications.commands&permissions=${INSTALL_PERMISSIONS.toString()}`;
}

/** The Discord users who are the teacode owner: the app's owner, or its team's (accepted) members. */
export function appOwnerIds(app: Pick<APIApplication, "owner" | "team">): string[] {
  if (app.team) {
    const ids = app.team.members
      .filter((m) => m.membership_state === TeamMemberMembershipState.Accepted)
      .map((m) => m.user.id);
    if (app.team.owner_user_id && !ids.includes(app.team.owner_user_id)) ids.push(app.team.owner_user_id);
    return ids;
  }
  return app.owner?.id ? [app.owner.id] : [];
}

export interface CheckedToken {
  applicationId: string;
  botUserId: string;
  botName: string;
  ownerIds: string[];
}

/** Ask Discord who the token is. Throws a readable error when it isn't a working bot token. */
export async function checkToken(api: string, token: string): Promise<CheckedToken> {
  const rest = createRest(api, token);
  const client = new DiscordRest(rest);
  try {
    const [me, app] = await Promise.all([client.me(), client.application()]);
    const ownerIds = appOwnerIds(app);
    if (ownerIds.length === 0) throw new Error("Discord didn't say who owns this app.");
    return {
      applicationId: app.id,
      botUserId: me.id,
      botName: me.global_name || me.username,
      ownerIds,
    };
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 401) throw new Error("Discord didn't accept that bot token.");
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    rest.clearHashSweeper();
    rest.clearHandlerSweeper();
  }
}
