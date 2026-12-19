// `/voice` and `/clone`: bringing the agent into a voice call, and talking in
// a cloned voice there. The call's session is its voice channel's text chat
// (voice/rooms.ts does the rest).

import type { APIChatInputApplicationCommandInteractionData } from "discord-api-types/v10";
import narrateScript from "../voice/narrate.md" with { type: "text" };
import { collapsible, IS_COMPONENTS_V2, textDisplay } from "../render/components.ts";
import { displayName, type Speaker } from "../access.ts";
import type { CommandHost } from "./host.ts";
import type { ParsedOptions, Responder, Where } from "./interaction.ts";

const NOT_HERE = "-# Voice isn't set up on the device running teacode: the owner can install it in Settings → Optional tools.";

export async function voiceCommand(host: CommandHost, where: Where, speaker: Speaker, r: Responder, p: ParsedOptions): Promise<void> {
  const voice = host.voice;
  if (!voice) return void (await r.note(NOT_HERE));
  if (!where.guildId || where.botAbsent) return void (await r.note("-# Voice calls are for servers the bot is in."));
  const guildId = where.guildId;
  const current = voice.inGuild(guildId);
  switch (p.sub) {
    case "join":
    case "listen": {
      const can = voice.ability();
      if (!can.listen) return void (await r.note(NOT_HERE));
      const wantTalk = p.sub === "join";
      const mode = wantTalk && can.speak ? "talk" : "listen";
      const channelId = voice.channelOf(guildId, where.user.id);
      if (!channelId) return void (await r.note("-# Join a voice channel first, then run this again."));
      const sessionId = await host.sessionFor({ scopeId: channelId, kind: "channel", guildId }, speaker);
      await voice.join({ guildId, channelId, sessionId, mode });
      const note =
        mode === "talk"
          ? `-# Joined <#${channelId}>: listening and talking. \`/voice listen\` keeps it to listening.`
          : `-# Joined <#${channelId}>: listening; replies go to its text chat.${wantTalk ? " (No voice to speak with is installed.)" : ""}`;
      return void (await r.note(note));
    }
    case "leave":
      if (!current) return void (await r.note("-# I'm not in a call in this server."));
      await voice.leave(guildId);
      return void (await r.note("-# Left the call."));
    case "hush":
      if (!current || current.mode !== "talk") return void (await r.note("-# I'm not talking in a call here."));
      voice.hush(guildId);
      return void (await r.note("-# Stopped talking."));
    case "switch":
      return void (await r.note(`-# ${voice.switchVoice(guildId, String(p.values.get("voice") ?? ""))}`));
    case "delete":
      return void (await r.note(`-# ${await voice.deleteVoice(guildId, String(p.values.get("voice") ?? ""))}`));
    case "effort": {
      const level = p.values.get("level");
      return void (await r.note(`-# ${await voice.effort(guildId, typeof level === "string" ? level : null)}`));
    }
  }
}

export async function cloneCommand(
  host: CommandHost,
  where: Where,
  r: Responder,
  p: ParsedOptions,
  data: APIChatInputApplicationCommandInteractionData,
): Promise<void> {
  const voice = host.voice;
  if (!voice?.ability().speak) return void (await r.note(NOT_HERE));
  if (!where.guildId) return void (await r.note("-# Voice calls are for servers."));
  const current = voice.inGuild(where.guildId);
  if (!current || current.mode !== "talk") return void (await r.note("-# Bring me into the call first: `/voice join`."));
  const userId = String(p.values.get("user") ?? "");
  const seconds = Number(p.values.get("seconds") ?? 30);
  const user = data.resolved?.users?.[userId];
  if (!user) return void (await r.note("-# I couldn't find that user."));
  const member = data.resolved?.members?.[userId];
  const name = displayName(user, member ?? null);
  const why = await voice.clone(where.guildId, userId, name, seconds);
  if (why) return void (await r.note(`-# ${why}`));
  // Public, so the person being cloned sees it: a script to read aloud while it listens.
  await r.reply({ flags: IS_COMPONENTS_V2, components: cloneMessage(name, seconds), allowed_mentions: { parse: [] } });
}

/** The script someone reads aloud while their voice is cloned (written for the purpose). */
export const NARRATE_SCRIPT: string = narrateScript.trim();

/** `/clone`'s reply: what it's listening for, and the script in a collapsible. */
export function cloneMessage(name: string, seconds: number) {
  return [
    textDisplay(`Listening for ${seconds} seconds to ${name}'s voice. The call's chat shows how far it's got.`),
    collapsible("Narrate this script", [textDisplay(NARRATE_SCRIPT)]),
  ];
}
