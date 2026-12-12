// Discord's application commands, built from the shared catalog and registered
// globally (one bulk overwrite) whenever what we'd send differs from what we
// last sent. Registered for both installs: a server's, and a user's own.

import { createHash } from "node:crypto";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  InteractionContextType,
  Routes,
} from "discord-api-types/v10";
import {
  commandsFor,
  type CatalogCommand,
  type CatalogSubcommand,
  type CommandOption,
  type CommandOptionType,
} from "@teacode/protocol/command-catalog";
import type { DiscordRest } from "../rest.ts";
import type { DiscordStore } from "../store.ts";

const OPTION_TYPES: Record<CommandOptionType, ApplicationCommandOptionType> = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  boolean: ApplicationCommandOptionType.Boolean,
  user: ApplicationCommandOptionType.User,
  role: ApplicationCommandOptionType.Role,
  mentionable: ApplicationCommandOptionType.Mentionable,
  attachment: ApplicationCommandOptionType.Attachment,
};

/** Server installs and user installs. */
const INTEGRATION_TYPES = [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall];
/**
 * Servers and DMs with the bot. Group DMs (and servers without the bot, for a
 * user install) would need answers sent as interaction follow-ups only: not yet.
 */
const CONTEXTS = [InteractionContextType.Guild, InteractionContextType.BotDM];
/** A command that answers only through its own interaction response (`/paste`) works in group DMs too. */
const ANYWHERE = [...CONTEXTS, InteractionContextType.PrivateChannel];

function optionJson(o: CommandOption): Record<string, unknown> {
  return {
    type: OPTION_TYPES[o.type],
    name: o.name,
    description: o.description,
    ...(o.required ? { required: true } : {}),
    ...(o.choices ? { choices: o.choices.map((c) => ({ name: c.name, value: c.value })) } : {}),
    ...(o.autocomplete ? { autocomplete: true } : {}),
    ...(o.maxLength ? { max_length: o.maxLength } : {}),
  };
}

function subcommandJson(s: CatalogSubcommand): Record<string, unknown> {
  return {
    type: ApplicationCommandOptionType.Subcommand,
    name: s.name,
    description: s.description,
    ...(s.options?.length ? { options: s.options.map(optionJson) } : {}),
  };
}

function commandJson(c: CatalogCommand): Record<string, unknown> {
  const base = { name: c.name, integration_types: INTEGRATION_TYPES, contexts: c.anywhere ? ANYWHERE : CONTEXTS };
  if (c.kind === "message") return { ...base, type: ApplicationCommandType.Message };
  const options = [
    ...(c.groups ?? []).map((g) => ({
      type: ApplicationCommandOptionType.SubcommandGroup,
      name: g.name,
      description: g.description,
      options: g.subcommands.map(subcommandJson),
    })),
    ...(c.subcommands ?? []).map(subcommandJson),
    ...(c.options ?? []).map(optionJson),
  ];
  return {
    ...base,
    type: ApplicationCommandType.ChatInput,
    description: c.description,
    ...(options.length ? { options } : {}),
  };
}

/** The bulk-overwrite body for the Discord surface. */
export function applicationCommands(): Record<string, unknown>[] {
  return commandsFor("discord").map(commandJson);
}

export function commandsHash(applicationId: string, body: unknown): string {
  return createHash("sha256").update(applicationId).update(JSON.stringify(body)).digest("hex");
}

const hashKey = (applicationId: string) => `commands:${applicationId}`;

/** Overwrite the global commands when they changed since the last time. Returns whether it sent them. */
export async function registerCommands(rest: DiscordRest, store: DiscordStore, applicationId: string): Promise<boolean> {
  const body = applicationCommands();
  const hash = commandsHash(applicationId, body);
  if (store.get(hashKey(applicationId)) === hash) return false;
  await rest.rest.put(Routes.applicationCommands(applicationId), { body });
  store.set(hashKey(applicationId), hash);
  return true;
}
