// What a session is greeted with: the desktop's greetings (crates/teacode-ui/src/app/home.rs).

import type { SceneName } from "./palette.ts";

export const HELLOS = ["Hello!", "Keep dreaming.", "Hey, what’s it today?"] as const;

/** The greeting that belongs to a part of the day; the afternoon has none. */
const OF_THE_HOUR: Record<SceneName, string | null> = {
  dawn: "Morning, early bird.",
  forest: "Good morning.",
  coast: null,
  evening: "Evenin’.",
  dusk: "Evenin’.",
  night: "What’s up, night owl?",
};

export interface Greeting {
  /** Prefer the one for the time of day (it follows the scene if the hour turns). */
  ofTheHour: boolean;
  /** Which of HELLOS otherwise, or when the hour has none of its own. */
  hello: number;
}

/** About half the time the one for the hour, else any of the others, never the last one again. */
export function pickGreeting(last: Greeting | null, random: () => number = Math.random): Greeting {
  const ofTheHour = random() < 0.5;
  const n = HELLOS.length;
  const hello = last ? (last.hello + 1 + Math.floor(random() * (n - 1))) % n : Math.floor(random() * n);
  return { ofTheHour, hello };
}

export function greetingText(g: Greeting, scene: SceneName): string {
  return (g.ofTheHour ? OF_THE_HOUR[scene] : null) ?? HELLOS[g.hello]!;
}

const greetings = new Map<string, Greeting>();
let last: Greeting | null = null;

/** A session's greeting, settled when it is first shown. */
export function greetingFor(sessionId: string): Greeting {
  let g = greetings.get(sessionId);
  if (!g) {
    g = pickGreeting(last);
    last = g;
    greetings.set(sessionId, g);
  }
  return g;
}
