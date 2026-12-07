import type { ModelInfo } from "@teacode/protocol";

// ---------------------------------------------------------------------------
// Sending without follow-up
// ---------------------------------------------------------------------------
//
// A message sent without follow-up (`chat.send` `noFollowUp`) is a note for
// the agent that never costs a turn. It lands in the transcript unread, like a
// steer, but unlike one it never starts a turn and never joins a running one
// mid-step. It is read:
//
// - at the start of the next turn, whatever starts it (a plain send, a fired
//   schedule, a finished background job, a notification), before anything
//   else that turn reads, in send order; or
// - at the end of the current turn, where the agent can take it there without
//   that starting a fresh reply (see `endOfTurnDelivery`).
//
// Edit and retract work as for any unread message; send now doesn't (it would
// defeat the point). A stop holds these back like any other unread message.
//
// A note never routes: the agent reads it as typed, and its @mentions (leading
// or not) pick no responder, reorder no agents and offer no `tc switch`.

/** How the agent is told that a message wants no reply. */
export const NO_FOLLOW_UP_LEAD =
  "The user left this note without asking for a reply. Keep it in mind as you work; it doesn't need an answer of its own:";

/** The agent-facing text for a message sent without follow-up. */
export function frameNoFollowUp(agentText: string): string {
  return `${NO_FOLLOW_UP_LEAD}\n\n${agentText}`;
}

/**
 * How a model's transport can take a no-follow-up message at the end of a
 * turn, without that starting a fresh reply:
 *
 * - "history": the built-in loop (pi-ai). The session log is the model's
 *   context, so reading it into the log after the last step is enough; the
 *   model sees it with its next request, which only a later turn makes.
 * - "inject": Codex. `thread/inject_items` appends it to the thread's
 *   model-visible history without running a turn.
 * - null: no way to hand it over without a reply, so it waits for the start of
 *   the next turn. Claude Code (each user message in its stream-json input
 *   runs a turn, and a Stop hook that blocks forces another reply), ACP agents
 *   and Antigravity (`session/prompt` is the only input and always runs).
 */
export function endOfTurnDelivery(model: ModelInfo, canInject: boolean): "history" | "inject" | null {
  if (model.transport === "pi-ai" || model.runsOn === "remote-stream") return "history";
  return canInject ? "inject" : null;
}
