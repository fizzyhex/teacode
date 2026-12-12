// `/teacode sandbox` (owner only): whether sandboxed sessions can run on this
// device, and the folder network grants ("allow for this folder" answers) with a
// select to revoke one. Small on purpose: the /discord sheet in the apps is the
// fuller place.

import { createHash } from "node:crypto";
import {
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  type APIInteraction,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import type { NetworkGrantInfo, SandboxAvailability } from "../../sandbox/types.ts";
import { escapeText } from "../render/inline.ts";
import { shortFolder } from "../status.ts";
import type { CommandHost } from "./host.ts";
import { Responder, type ParsedOptions } from "./interaction.ts";

const PREFIX = "tc:sg:";
/** A select holds 25 options. */
const MAX_GRANTS = 25;

/** A grant's id in a select value: grants are keyed by folder, host and port, which may not fit in 100 characters. */
export function grantRef(g: Pick<NetworkGrantInfo, "cwd" | "host" | "port">): string {
  return createHash("sha1").update(`${g.cwd}\0${g.host}\0${g.port ?? ""}`).digest("hex").slice(0, 16);
}

const code = (s: string) => `\`${s.replace(/`/g, "")}\``;
const where = (g: NetworkGrantInfo) => (g.port === null ? g.host : `${g.host}:${g.port}`);

export class SandboxCommands {
  constructor(private readonly host: CommandHost) {}

  handles(i: APIInteraction): boolean {
    return i.type === InteractionType.MessageComponent && i.data.custom_id.startsWith(PREFIX);
  }

  /** `/teacode sandbox status|grants` (the caller has checked the owner level). */
  async command(r: Responder, p: ParsedOptions): Promise<void> {
    if (p.sub === "status") return void (await r.note(await this.status()));
    if (p.sub === "grants") {
      const view = this.grantsView();
      return void (await r.reply({ ...view, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } }));
    }
  }

  private availabilityText(a: SandboxAvailability): string {
    return a.ok ? "-# The sandbox is ready on this device." : `-# The sandbox isn't ready on this device: ${escapeText(a.reason)}`;
  }

  private async status(): Promise<string> {
    const info = this.host.sandbox;
    const a = await info.availability().catch((): SandboxAvailability => ({ ok: false, reason: "it couldn't be checked.", code: "error" }));
    const n = info.listGrants().length;
    return `${this.availabilityText(a)}\n-# ${n === 0 ? "No folder network grants." : `${n} folder network ${n === 1 ? "grant" : "grants"}.`}`;
  }

  private grantsView(): { content: string; components: unknown[] } {
    const all = this.host.sandbox.listGrants();
    if (all.length === 0) return { content: "-# No folder network grants.", components: [] };
    const shown = all.slice(0, MAX_GRANTS);
    const lines = shown.map((g) => `-# ${code(where(g))} for ${code(shortFolder(g.cwd))}`);
    if (all.length > shown.length) lines.push(`-# and ${all.length - shown.length} more.`);
    return {
      content: lines.join("\n"),
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              custom_id: `${PREFIX}revoke`,
              placeholder: "Revoke one",
              options: shown.map((g) => ({
                label: where(g).slice(0, 100),
                description: shortFolder(g.cwd).slice(0, 100),
                value: grantRef(g),
              })),
            },
          ],
        },
      ],
    };
  }

  async press(i: APIMessageComponentInteraction): Promise<void> {
    const user = i.member?.user ?? i.user;
    const reply = (content: string, components: unknown[] = []) =>
      this.host.rest.interactionReply(i.id, i.token, {
        type: InteractionResponseType.UpdateMessage,
        data: { content, components, allowed_mentions: { parse: [] } },
      });
    // Only the owner, on every press.
    if (!user || !this.host.access.isOwner(user.id)) return void (await reply("-# Only the owner can do that."));
    const ref = (i.data as { values?: string[] }).values?.[0];
    const grant = ref ? this.host.sandbox.listGrants().find((g) => grantRef(g) === ref) : undefined;
    if (grant) this.host.sandbox.revokeGrant(grant.cwd, grant.host, grant.port);
    const view = this.grantsView();
    await reply(grant ? `-# Revoked ${code(where(grant))}.\n${view.content}` : view.content, view.components);
  }
}
