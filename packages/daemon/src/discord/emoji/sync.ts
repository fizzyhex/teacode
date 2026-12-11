// Keeps the application's emoji in step with the catalog: uploads what is new
// or changed (by content hash), deletes stale `tc_*` ones, never touches the rest.
import type { REST } from "@discordjs/rest";
import { Routes, type APIApplicationEmoji } from "discord-api-types/v10";
import { buildAllEmoji, type BuiltEmoji } from "./build.ts";
import { EMOJI_CATALOG, EMOJI_PREFIX, type EmojiSpec } from "./catalog.ts";

/** What was last uploaded for an emoji name. Back it with discord.db, a JSON file, or a Map. */
export interface EmojiStore {
  get(name: string): { id: string; hash: string } | undefined;
  set(name: string, value: { id: string; hash: string }): void;
  delete(name: string): void;
}

export class MemoryEmojiStore implements EmojiStore {
  private readonly m = new Map<string, { id: string; hash: string }>();
  get(name: string) {
    return this.m.get(name);
  }
  set(name: string, value: { id: string; hash: string }) {
    this.m.set(name, value);
  }
  delete(name: string) {
    this.m.delete(name);
  }
}

export interface EmojiSet {
  /** `<:tc_name:id>` (`<a:…>` when animated) for a catalog key (`provider:codex`, `ui:stop`), or undefined when it isn't uploaded. */
  get(key: string): string | undefined;
  /** Same, for a catalog key's button/select emoji object form. */
  object(key: string): { id: string; name: string; animated?: boolean } | undefined;
  readonly size: number;
}

export interface SyncOptions {
  catalog?: readonly EmojiSpec[];
  /** Pre-built images (tests); default: built from the catalog. */
  built?: BuiltEmoji[];
  log?: (line: string) => void;
}

export function emojiSetFrom(entries: Iterable<[key: string, name: string, id: string, animated?: boolean]>): EmojiSet {
  const m = new Map<string, { id: string; name: string; animated?: boolean }>();
  for (const [key, name, id, animated] of entries) m.set(key, animated ? { id, name, animated } : { id, name });
  return {
    get: (key) => {
      const e = m.get(key);
      return e ? `<${e.animated ? "a" : ""}:${e.name}:${e.id}>` : undefined;
    },
    object: (key) => m.get(key),
    size: m.size,
  };
}

const dataUri = (b: BuiltEmoji) => `data:${b.mime};base64,${Buffer.from(b.image).toString("base64")}`;

export async function syncEmojis(rest: REST, applicationId: string, store: EmojiStore, opts: SyncOptions = {}): Promise<EmojiSet> {
  const log = opts.log ?? (() => {});
  const catalog = opts.catalog ?? EMOJI_CATALOG;
  const built =
    opts.built ?? (await buildAllEmoji(catalog, (spec, err) => log(`emoji ${spec.name}: build failed: ${err instanceof Error ? err.message : String(err)}`)));

  let remote: APIApplicationEmoji[];
  try {
    const res = (await rest.get(Routes.applicationEmojis(applicationId))) as { items?: APIApplicationEmoji[] };
    remote = res.items ?? [];
  } catch (err) {
    log(`emoji: listing failed: ${err instanceof Error ? err.message : String(err)}`);
    return emojiSetFrom([]);
  }
  const byName = new Map<string, APIApplicationEmoji>();
  for (const e of remote) if (e.name) byName.set(e.name, e);

  const del = async (e: APIApplicationEmoji): Promise<boolean> => {
    try {
      await rest.delete(Routes.applicationEmoji(applicationId, e.id));
      return true;
    } catch (err) {
      log(`emoji ${e.name}: delete failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  };

  // Stale: ours (tc_ prefix) but no longer in the catalog. Everything else is left alone.
  const wanted = new Set(built.map((b) => b.spec.name));
  for (const e of remote) {
    if (!e.name?.startsWith(EMOJI_PREFIX) || wanted.has(e.name)) continue;
    if (await del(e)) store.delete(e.name);
  }

  const result: Array<[string, string, string, boolean]> = [];
  for (const b of built) {
    const name = b.spec.name;
    const animated = Boolean(b.spec.animated);
    const have = byName.get(name);
    const known = store.get(name);
    if (have && known && known.id === have.id && known.hash === b.hash) {
      result.push([b.spec.key, name, have.id, animated]);
      continue;
    }
    // Changed (or unknown, e.g. the store was lost): the image can't be patched, so replace it.
    if (have) {
      if (!(await del(have))) {
        result.push([b.spec.key, name, have.id, animated]); // keep showing the old one
        continue;
      }
      store.delete(name);
    }
    try {
      const made = (await rest.post(Routes.applicationEmojis(applicationId), { body: { name, image: dataUri(b) } })) as APIApplicationEmoji;
      store.set(name, { id: made.id, hash: b.hash });
      result.push([b.spec.key, name, made.id, animated]);
    } catch (err) {
      log(`emoji ${name}: upload failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return emojiSetFrom(result);
}
