// The working sounds (sfx.ts), embedded in the daemon and decoded when voice
// starts. Made from the owner's recordings: typing cut into phrases at its
// pauses and levelled; the cues trimmed of leading silence and levelled to the
// same peak (all 48 kHz mono 16-bit).

import typing1 from "../sounds/typing-1.wav" with { type: "file" };
import typing2 from "../sounds/typing-2.wav" with { type: "file" };
import typing3 from "../sounds/typing-3.wav" with { type: "file" };
import typing4 from "../sounds/typing-4.wav" with { type: "file" };
import typing5 from "../sounds/typing-5.wav" with { type: "file" };
import typing6 from "../sounds/typing-6.wav" with { type: "file" };
import complete1 from "../sounds/complete-1.wav" with { type: "file" };
import complete2 from "../sounds/complete-2.wav" with { type: "file" };
import complete3 from "../sounds/complete-3.wav" with { type: "file" };
import complete4 from "../sounds/complete-4.wav" with { type: "file" };
import fail1 from "../sounds/fail-1.wav" with { type: "file" };
import fail2 from "../sounds/fail-2.wav" with { type: "file" };
import { decodeWav, type SoundBank } from "./sfx.ts";

const load = async (paths: string[]) => Promise.all(paths.map(async (p) => decodeWav(await Bun.file(p).arrayBuffer())));

export async function loadSounds(): Promise<SoundBank> {
  const [typing, complete, fail] = await Promise.all([
    load([typing1, typing2, typing3, typing4, typing5, typing6]),
    load([complete1, complete2, complete3, complete4]),
    load([fail1, fail2]),
  ]);
  return { typing, complete, fail };
}
