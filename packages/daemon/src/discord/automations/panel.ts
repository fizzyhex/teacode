// `/teacode automations [automation]`: an ephemeral panel. The owner sees every
// automation (and the kill switch); anyone else with chat access sees their own.
// Without an option it lists them; picking one (autocomplete, or the list's
// select) shows it with pause/resume and remove. Only the owner or the
// automation's creator can press its buttons.

import {
  ApplicationCommandType,
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  type APIButtonComponent,
  type APIChatInputApplicationCommandInteractionData,
  type APIInteraction,
  type APIMessageTopLevelComponent,
} from "discord-api-types/v10";
import { meetsLevel } from "@teacode/protocol/command-catalog";
import { commandLevel, type Speaker } from "../access.ts";
import { parseOptions, Responder, whereOf } from "../commands/interaction.ts";
import { buttonEmoji, glyph } from "../glyphs.ts";
import { actionRow, textDisplay } from "../render/components.ts";
import { escapeText } from "../render/inline.ts";
import { IS_COMPONENTS_V2 } from "../render/markdown-v2.ts";
import { CATEGORY_LABELS } from "../proxy/classify.ts";
import type { AutomationsHost, AutomationInfo, DiscordAutomations } from "./index.ts";

const PREFIX = "tc:au:";
const MAX_LISTED = 15;
const MAX_OUTPUT_CHARS = 600;

export class AutomationPanel {
  constructor(
    private readonly automations: DiscordAutomations,
    private readonly host: () => AutomationsHost | null,
    private readonly opts: { deferMs?: number; log?: (msg: string) => void } = {},
  ) {}

  /** `/teacode automations`, its autocomplete, and the panel's buttons. */
  handles(i: APIInteraction): boolean {
    if (i.type === InteractionType.MessageComponent) return i.data.custom_id.startsWith(PREFIX);
    if (i.type !== InteractionType.ApplicationCommand && i.type !== InteractionType.ApplicationCommandAutocomplete) return false;
    if (i.data.name !== "teacode" || i.data.type !== ApplicationCommandType.ChatInput) return false;
    return parseOptions((i.data as APIChatInputApplicationCommandInteractionData).options).sub === "automations";
  }

  async handle(i: APIInteraction): Promise<void> {
    const host = this.host();
    const where = whereOf(i);
    if (!host || !where) return;
    const r = new Responder(host.rest.rest, host.applicationId, i, { deferMs: this.opts.deferMs, log: this.opts.log });
    const speaker = host.access.speaker(where.user, where.guildId, where.member);
    const allowed = Boolean(speaker && meetsLevel(commandLevel(speaker.level), "chat"));
    try {
      if (i.type === InteractionType.ApplicationCommandAutocomplete) {
        const p = parseOptions(i.data.options);
        const q = String(p.values.get(p.focused ?? "") ?? "").toLowerCase();
        const choices = allowed
          ? this.visible(speaker!)
              .filter((a) => !q || a.name.toLowerCase().includes(q) || a.id.startsWith(q))
              .slice(0, 25)
              .map((a) => ({ name: `${a.name} (${a.trigger})`.slice(0, 100), value: a.id }))
          : [];
        return void (await r.autocomplete(choices));
      }
      if (!allowed) {
        if (i.type === InteractionType.MessageComponent) return void (await this.update(host, i, [textDisplay("-# You don't have access to teacode here.")]));
        return void (await r.note(speaker ? "-# That needs chat access." : "-# You don't have access to teacode here."));
      }
      if (i.type === InteractionType.ApplicationCommand) {
        const id = parseOptions((i.data as APIChatInputApplicationCommandInteractionData).options).values.get("automation");
        const a = typeof id === "string" ? this.visible(speaker!).find((x) => x.id === id) : undefined;
        if (typeof id === "string" && !a) return void (await r.note("-# No such automation of yours."));
        await r.reply({
          flags: MessageFlags.Ephemeral | IS_COMPONENTS_V2,
          components: a ? this.detail(host, a) : this.listPanel(host, speaker!),
          allowed_mentions: { parse: [] },
        });
        return;
      }
      if (i.type !== InteractionType.MessageComponent) return;
      const [action = "", rawId = ""] = i.data.custom_id.slice(PREFIX.length).split(":");
      const values = (i.data as { values?: string[] }).values;
      const id = action === "open" ? (values?.[0] ?? "") : rawId;
      if (action === "list") return void (await this.update(host, i, this.listPanel(host, speaker!)));
      if (action === "off" || action === "on") {
        if (speaker!.level !== "owner") return void (await this.update(host, i, [textDisplay("-# Only the owner can do that.")]));
        this.automations.setEnabled(action === "on");
        return void (await this.update(host, i, this.listPanel(host, speaker!)));
      }
      const a = this.visible(speaker!).find((x) => x.id === id);
      if (!a) return void (await this.update(host, i, [textDisplay("-# That automation is gone."), this.backRow(host)]));
      switch (action) {
        case "open":
          return void (await this.update(host, i, this.detail(host, a)));
        case "pause":
        case "resume": {
          try {
            this.automations.setPaused(a.id, action === "pause");
          } catch (err) {
            // An automation that isn't the owner's never resumes (it would run outside the sandbox).
            return void (await this.update(host, i, [textDisplay(`-# ${escapeText(err instanceof Error ? err.message : String(err))}`), this.backRow(host)]));
          }
          return void (await this.update(host, i, this.detail(host, this.infoOf(a.id) ?? a)));
        }
        case "rm":
          return void (await this.update(host, i, [
            textDisplay(`Remove **${escapeText(a.name)}**? Its script and logs go too.`),
            actionRow([
              { type: ComponentType.Button, style: ButtonStyle.Danger, label: "Remove", custom_id: `${PREFIX}rmok:${a.id}` },
              { type: ComponentType.Button, style: ButtonStyle.Secondary, label: "Keep", custom_id: `${PREFIX}open:${a.id}` },
            ]),
          ]));
        case "rmok":
          await this.automations.remove(a.id);
          return void (await this.update(host, i, [textDisplay(`-# Removed ${escapeText(a.name)}`), this.backRow(host)]));
      }
    } catch (err) {
      this.opts.log?.(`discord: automations panel failed: ${err instanceof Error ? err.message : String(err)}`);
      if (i.type === InteractionType.ApplicationCommand) await r.note("-# That didn't work.").catch(() => {});
    }
  }

  private visible(speaker: Speaker): AutomationInfo[] {
    const discordId = speaker.level === "owner" ? undefined : speaker.author.discordId;
    return this.automations.list(discordId).map((a) => this.automations.info(a));
  }

  private infoOf(id: string): AutomationInfo | null {
    const a = this.automations.get(id);
    return a ? this.automations.info(a) : null;
  }

  private update(host: AutomationsHost, i: APIInteraction, components: APIMessageTopLevelComponent[]): Promise<unknown> {
    return host.rest.interactionReply(i.id, i.token, {
      type: InteractionResponseType.UpdateMessage,
      data: { components, allowed_mentions: { parse: [] } },
    });
  }

  private stateGlyph(host: AutomationsHost, a: AutomationInfo): string {
    if (a.state === "active") return glyph(host.emoji(), "play");
    return a.pausedReason && a.pausedReason !== "Paused by hand." ? glyph(host.emoji(), "warning") : glyph(host.emoji(), "pause");
  }

  private backRow(host: AutomationsHost): APIMessageTopLevelComponent {
    const back = buttonEmoji(host.emoji(), "back");
    return actionRow([
      { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: `${PREFIX}list:`, ...(back ? { emoji: back } : { label: "Back" }) },
    ]);
  }

  private listPanel(host: AutomationsHost, speaker: Speaker): APIMessageTopLevelComponent[] {
    const list = this.visible(speaker);
    const owner = speaker.level === "owner";
    const on = this.automations.enabled;
    const lines = list.slice(0, MAX_LISTED).map((a) => {
      const by = owner ? `, by <@${a.creator.discordId}>` : "";
      const why = a.state === "paused" && a.pausedReason ? `\n-# ${escapeText(a.pausedReason)}` : "";
      return `${this.stateGlyph(host, a)} **${escapeText(a.name)}** \`${a.id}\`\n-# ${escapeText(a.trigger)}${by}${why}`;
    });
    if (list.length > MAX_LISTED) lines.push(`-# and ${list.length - MAX_LISTED} more`);
    const head = on ? "" : `${glyph(host.emoji(), "warning")} Automations are switched off\n`;
    const out: APIMessageTopLevelComponent[] = [textDisplay(`${head}${lines.length ? lines.join("\n") : "-# No automations yet. Ask teacode to make one."}`)];
    if (list.length > 0) {
      out.push({
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: `${PREFIX}open:`,
            placeholder: "Open one",
            options: list.slice(0, 25).map((a) => ({ label: a.name.slice(0, 100), value: a.id, description: a.trigger.slice(0, 100) })),
          },
        ],
      });
    }
    if (owner) {
      const stop = buttonEmoji(host.emoji(), on ? "stop" : "play");
      out.push(
        actionRow([
          {
            type: ComponentType.Button,
            style: on ? ButtonStyle.Danger : ButtonStyle.Primary,
            label: on ? "Turn all off" : "Turn all on",
            custom_id: `${PREFIX}${on ? "off" : "on"}:`,
            ...(stop ? { emoji: stop } : {}),
          },
        ]),
      );
    }
    return out;
  }

  private detail(host: AutomationsHost, a: AutomationInfo): APIMessageTopLevelComponent[] {
    const may = a.categories.map((c) => CATEGORY_LABELS[c]).join(", ");
    const scope = a.channels.length ? a.channels.map((c) => `<#${c}>`).join(", ") : "the whole server";
    const lines = [
      `${this.stateGlyph(host, a)} **${escapeText(a.name)}** \`${a.id}\``,
      `-# ${escapeText(a.trigger)}, by <@${a.creator.discordId}>`,
      `-# ${escapeText(a.script)} (${a.lines} lines)`,
      `-# may ${may}${a.dms ? ", DM" : ""} (in ${scope})`,
    ];
    if (a.state === "paused" && a.pausedReason) lines.push(`-# ${glyph(host.emoji(), "warning")} ${escapeText(a.pausedReason)}`);
    const last = this.automations.logs(a.id)[0];
    if (last) {
      lines.push(`-# ${glyph(host.emoji(), "clock")} last run <t:${Math.floor(last.startedAt / 1000)}:R> (${last.outcome})`);
      lines.push(`-# ${a.runs} ${a.runs === 1 ? "run" : "runs"} in all`);
      const output = last.output.trim();
      if (output) {
        const clipped = output.length > MAX_OUTPUT_CHARS ? `…${output.slice(-MAX_OUTPUT_CHARS)}` : output;
        lines.push("```\n" + clipped.replace(/```/g, "ˋˋˋ") + "\n```");
      }
    } else lines.push("-# never run");
    const toggle: APIButtonComponent =
      a.state === "active"
        ? { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: `${PREFIX}pause:${a.id}`, emoji: buttonEmoji(host.emoji(), "pause") }
        : {
            type: ComponentType.Button,
            style: ButtonStyle.Primary,
            custom_id: `${PREFIX}resume:${a.id}`,
            emoji: buttonEmoji(host.emoji(), "play"),
          };
    const back = buttonEmoji(host.emoji(), "back");
    return [
      textDisplay(lines.join("\n")),
      actionRow([
        toggle,
        { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: `${PREFIX}rm:${a.id}`, emoji: buttonEmoji(host.emoji(), "trash") },
        { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: `${PREFIX}list:`, ...(back ? { emoji: back } : { label: "All" }) },
      ]),
    ];
  }
}
