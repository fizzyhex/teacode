/**
 * Hook points the engine calls for things that aren't wire events but should
 * reach people's phones. Listeners are kept per engine instance, so several
 * daemons in one process (tests) never hear each other.
 */

/** A scheduled message fired: it was just sent as if typed at that moment. */
export interface ScheduledMessageFired {
  sessionId: string;
  subagentId?: string;
  /** The schedule item that fired. */
  itemId: string;
}

type Listener = (info: ScheduledMessageFired) => void;

const listeners = new WeakMap<object, Set<Listener>>();

/** Listen for scheduled messages firing on `engine`. Returns an unsubscribe function. */
export function onScheduledMessageFired(engine: object, listener: Listener): () => void {
  let set = listeners.get(engine);
  if (!set) {
    set = new Set();
    listeners.set(engine, set);
  }
  set.add(listener);
  return () => set.delete(listener);
}

/**
 * Call this from the engine (pass the SessionEngine itself) when a scheduled
 * message fires on its own (turnEnd, delay, at, usageReset). Not for
 * `schedule.sendNow`: the person who pressed it already knows. Never throws.
 */
export function scheduledMessageFired(engine: object, info: ScheduledMessageFired): void {
  for (const listener of listeners.get(engine) ?? []) {
    try {
      listener(info);
    } catch {
      // A notification problem never affects sending.
    }
  }
}
