import type { OpenAICompatEndpointInfo } from "./protocol.ts";

/**
 * The owner's OpenAI-compatible endpoints (Devices -> Local model servers).
 * An endpoint's `id` is its provider id and never changes; its `name` is only
 * what people see, so renaming keeps the id. A new endpoint is sent without
 * an id: the daemon makes one from its name.
 */

/** One entry of `settings.set` `endpoints`. The saved key and autostart stay unless given. */
export interface EndpointEntry {
  id?: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
}

/** The saved endpoints as `settings.set` entries (an older daemon's have no id: they go by name). */
export function endpointEntries(list: readonly OpenAICompatEndpointInfo[]): EndpointEntry[] {
  return list.map((e) => ({ ...(e.id ? { id: e.id } : {}), name: e.name, baseUrl: e.baseUrl }));
}

/** An endpoint's display name as the daemon keeps it, or an error to show. */
export function checkEndpointName(raw: string): { name: string } | { error: string } {
  const name = raw.trim();
  if (!name) return { error: "Enter a name." };
  if ([...name].length > 40) return { error: "Keep the name to 40 characters." };
  if (/\p{Cc}/u.test(name)) return { error: "The name can't have control characters." };
  return { name };
}

/** The list with one endpoint renamed (by id). */
export function renameEndpoint(list: readonly OpenAICompatEndpointInfo[], id: string, name: string): OpenAICompatEndpointInfo[] {
  return list.map((e) => (endpointKey(e) === id ? { ...e, name } : e));
}

/** The list without one endpoint (by id). */
export function withoutEndpoint(list: readonly OpenAICompatEndpointInfo[], id: string): OpenAICompatEndpointInfo[] {
  return list.filter((e) => endpointKey(e) !== id);
}

/** What identifies an endpoint here: its id (an older daemon's: its name, which was its id). */
export function endpointKey(e: OpenAICompatEndpointInfo): string {
  return e.id || e.name;
}
