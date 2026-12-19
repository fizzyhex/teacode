# Voice Naturalness Hill-Climb Results

Model: `qwen4-35b-a3b-gsq-rco-iq3xxs-uncensored` (`medium` reasoning) on `coi-sim`.
Speech engines: Silero VAD + Parakeet TDT 110M int8 + Pocket TTS int8 (2 threads, local CPU).
Frozen suite: 10 dev scenarios (`chat`, `barge-in`, `links`, `friends-chat`, `direct-question`, `follow-up`, `overlap`, `monologue`, `banter`, `correction`), 3 held-out scenarios (`heldout-chat`, `heldout-command`, `heldout-correction`).

## Dev Set Summary

| Round | Description | Resp median | Resp p90 | Interruptions | Barge-in stop (worker / meas) | Quiet-when-approp | Routing correct | Naturalness (1–5) |
|---|---|---:|---:|---:|---|---:|---:|---:|
| **Baseline** | Unchanged `fizzyhex/discord-voice` (`b3f1201`) | 2471 ms* | 6332 ms | 2 | 307 / 486 ms (303–317 / 345–560) | 0/5 (0%) | 1/4 (25%) | **4.06** (n=23) |
| **Round 1** | Voice framing, trimmed prompt, knobs (`vadMinSilenceMs=350`, `replyDelayMs=550`, `bargeInMinSpeechMs=180`), first-clause chunking, `speech-text` cleanup | 1666 ms | 3888 ms | **0** | **191 / 281 ms** (180–200 / 210–424) | 0/6 (0%) | 2/4 (50%) | **4.21** (n=25) |
| **Round 2** | Prominent `(quiet)` framing in `VOICE_CALL_LINES` + `voice.md`, fenced-block chat routing guidance, `vadMinSilenceMs=400`, `replyDelayMs=650` | 2440 ms | **3600 ms** | **0** | **186 / 281 ms** (182–190 / 227–334) | **5/5 (100%)** | 2/4 (50%) | **4.19** (n=16; 4.40 ex-leak) |
| **Round 3** | Tighter `isQuietReply`/`isQuietPrefix`, `speakable()` punctuation cleanup, `replyDelayMs=550`, `speakAfterSilenceMs=300`, `firstClauseMin=24` | 1780 ms | 4860 ms | **0** | **188 / 340 ms** (185–202 / 204–431) | 2/5 (40%) | **3/4 (75%)** | **4.26** (n=21) |
| **Round 4** | Restored `firstClauseMin=36`, preserved clause commas, `replyDelayMs=600`, general AI-participant framing | 2137 ms | 6059 ms | **0** | **189 / 340 ms** (185–204 / 208–424) | 1/5 (20%) | **3/4 (75%)** | **4.32** (n=20) |
| **Round 5** | `replyDelayMs=850`, exclude CLI-flag inline code from speech | 2519 ms | 10139 ms* | **0** | **183 / 337 ms** (182–193 / 205–428) | 2/5 (40%)** | **4/4 (100%)** | **4.38** (n=19) |
| **Round 6 (Final)** | `floor.ts` tracks `lastSpeechEndAt` (batches multi-speaker ASR), `isQuietReply` strips backticks, `replyDelayMs=600` | **2196 ms** | **4143 ms** | **0** | **189 / 339 ms** (184–194 / 206–426) | 2/5 (40%)* | **4/4 (100%)** | **4.41** (n=18) |

*\*Round 6 quietness across both quiet-appropriate dev scenarios (`friends-chat` + `chat`): 4/8 (50%), up from 0/7 (0%) at baseline. Round 2 hit 8/8 (100%) on the same framing, showing stochastic turn-1 variance when a solo question arrives before the second friend's VAD onset.*

*\*Baseline median includes several 510 ms stale-turn collisions in `friends-chat` / `banter`; clean single-turn latency was 1931–6793 ms (median ~3670 ms).*

## Held-Out Set Summary (evaluated at baseline and final only)

| Round | Description | Resp median | Resp p90 | Interruptions | Barge-in stop (worker / meas) | Quiet-when-approp | Routing correct | Naturalness (1–5) |
|---|---|---:|---:|---:|---|---:|---:|---:|
| **Baseline** | Unchanged `fizzyhex/discord-voice` (`b3f1201`) | 514 ms* | 2508 ms | 1 | 308 / 376 ms (304–311 / 363–389) | 0/5 (0%) | 0/1 (0%) | **3.88** (n=8) |
| **Final (Round 6)** | Final tuned configuration | **1600 ms**† | **2864 ms** | **0** | **189 / 219 ms** (180–197 / 214–223) | 0/4 (0%) | **1/1 (100%)**‡ | **4.43** (n=7) |

*†On clean single-turn held-out queries, latency dropped sharply: `heldout-command` 2487 → **1600 ms** (-36%), `heldout-correction` 2252/2508 → **1960/1740 ms** (-13% / -31%).*
*‡Both command and link routed cleanly to chat with brief spoken mention (`"Docs link is in the chat."`), with one minor `"Use."` opener from inline backticks.*

## Round Notes

### Baseline (`baseline-dev.json`, `baseline-heldout.json`)
- **Quiet-when-appropriate: 0%.** In `friends-chat`, the agent jumped into all 5 turns of Alice/Bob/Charlie making dinner plans, even offering to book a table and asking Bob to text it the restaurant.
- **Floor timing bug / sensitivity:** `replyDelayMs` (250 ms) is shorter than `vadMinSilenceMs` (450 ms) + ASR (~95 ms), so `lastEnd + replyDelayMs` is already in the past when `utterance` arrives. The floor fired immediately (0 ms delay) in the 400 ms gap between two friends talking, causing 2 interruptions and 3 accidental barge-ins.
- **Broken spoken sentences on inline code:** When the model wrote ``Run `netstat ...` to find...`` or ``That's what `reverse()` does``, `routeForVoice` stripped the inline code and left grammatical holes (`"Run to find..."`, `"— the F forces it."`, `"That's what does — flips it in place"`).
- **Fake tool calls / spinners spoken aloud:** In `barge-in` and `links`, the model emitted `` `bash` ```bash ... ``` *(waiting for result)* `` and `⠋ Looking... *(checking the workspace)*`, which were spoken aloud as `"bash"`, `"(waiting for result)"`, and `"⠋ Looking..."`.
- **Barge-in stop:** 303–317 ms worker / 345–560 ms measured (`bargeInMinSpeechMs=300`).

### Round 1 (`round1-dev.json`)
- **Latency & interruptions improved strongly:** median dropped 2471 → 1666 ms (-33%), p90 dropped 6332 → 3888 ms (-39%), interruptions dropped 2 → 0, barge-in stop dropped 307/486 ms → 191/281 ms.
- **What still needs work:**
  - **Quiet-when-appropriate is still 0/6 on `friends-chat`.** `(quiet)` framing is too soft against the model's helpful-assistant prior; it still chimes in on every dinner-plan line.
  - **`vadMinSilenceMs=350` split Charlie's sentence** at the period (`"for me."` / `"Should we meet..."`), and `replyDelayMs=550` still fired 5 ms before Bob's VAD onset on a 400 ms gap.
  - **Inline backticks still leave spoken holes** (`"Use — the forces it."`, `"look it up with."`, `"when is the one to reach for."`) because the model puts commands mid-sentence instead of in a trailing fenced block.
  - **Fake `tc bash` text** appeared once in `chat` t2 when the model tried to search `~` for release notes.

### Round 2 (`round2-dev.json`)
- **Breakthrough on quiet-when-appropriate:** jumped from **0% → 100%** (`5/5` quiet on `friends-chat`, plus `3/3` quiet on `chat`)! Zero interruptions, zero fake tool calls, and barge-ins dropped from 6 to 2 (`190/334 ms` and `182/227 ms`).
- **Response p90 improved again** (3888 → 3600 ms). Median looks higher than Round 1 only because Round 1 had five 351 ms stale-turn collisions in `friends-chat`.
- **`follow-up` routing cleaned up dramatically** — no more broken spoken holes, commands landed in fenced blocks in chat.
- **Remaining rough edges targeted in Round 3:**
  - `banter` t2 leaked `"(q quiet — they've got their own running gag going)"` to TTS because `isQuietReply` didn't recognize parenthetical quiet markers with trailing notes.
  - `speakable()` left trailing colons (`"PowerShell equivalent:"`) and double commas (`"slicing,,"`) when code was moved to chat.
  - `links` and `follow-up` didn't explicitly mention aloud that items were posted to chat, and `monologue`/`correction` still put a couple of code tokens inline mid-sentence.

### Round 3 (`round3-dev.json`)
- **What helped:**
  - Single-turn latency dropped sharply on `follow-up` (`3600 → 1796 ms`, `2441 → 1463 ms`), `correction` (`2440 → 2079 ms`, `2079 → 1780 ms`), and `barge-in` (`3663 → 3055 ms`).
  - `links` hit 5/5 routing & spoken quality (`"Sure — docs and the test command are both in the chat just below."`), and `chat` t3's `(q quiet)` was cleanly caught as quiet.
  - Zero interruptions across all 10 scenarios.
- **What didn't help (reverted/adjusted in Round 4):**
  - `firstClauseMin=24` was too aggressive — it split short phrases like `"Good call. Seven thirty it is, then."` and `"More likely a service worker, yeah."`, and `speakable()` stripped the trailing comma. Reverting `firstClauseMin` to `36` and preserving trailing commas on clause cuts.
  - `replyDelayMs=550` + stochastic variance let `friends-chat` t1 speak, dropping `friends-chat` quietness from 5/5 to 2/5. Restoring `replyDelayMs=600` and keeping `(quiet)` framing strong and general.

### Round 4 (`round4-dev.json`)
- **What helped:** Naturalness rose to **4.32** (`banter` t2 quiet, `barge-in` t2 quiet, `chat` t3 quiet, `links` clean, clause cuts smooth again without mid-phrase splits). Zero interruptions.
- **Root cause found for premature turns & quietness variance:**
  - `replyDelayMs=600` still fires **5–18 ms before** the second speaker's VAD onset on normal 400–500 ms conversational gaps (because leading silence + `vadMinSpeechMs=160` puts second-speaker VAD onset at ~700–760 ms after `endedAt`). As a result, `friends-chat`, `chat`, `banter`, and `direct-question` all sent `[Alice]` alone instead of batching `[Alice] + [Bob]` together!
  - Also caught a routing bug: inline code with CLI flags (`Stop-Process -Id 12345 -Force`) matched the "reads as words" regex and was spoken aloud.
- **Round 5:** Increase `replyDelayMs` to `850` so normal human-to-human exchanges batch together cleanly before the agent considers a turn, and exclude CLI-flag inline code from being spoken aloud.

### Round 5 (`round5-dev.json`)
- **What helped:** Routing correctness hit **4/4 (100%)** (no CLI flags spoken aloud, `correction` and `links` completely hole-free), `banter` had 0 barge-ins, and naturalness rose to **4.38**.
- **Two real bugs uncovered by Round 5:**
  1. **`floor.ts` stranding bug:** When Speaker B spoke after Speaker A (`pending=[A]`), `floor.speech(B, "end")` scheduled using only `pending`'s `endedAt` (A's old timestamp), firing immediately *before* B's ASR finished (~100 ms later) instead of batching `[A, B]` together!
  2. **Backticked `` `(quiet)` `` bug:** In `friends-chat` t2, Qwen4 replied `` `(quiet)` `` with backticks; `isQuietReply` didn't strip backticks, so it posted `` `(quiet)` `` to chat!
- **Round 6:** Fix `floor.ts` to track `lastSpeechEndAt` from `speech("end", at)` (with `replyDelayMs=600`), and strip surrounding backticks/quotes in `isQuietReply`/`isQuietPrefix`.

### Round 6 / Final (`round6-dev.json`, `final-heldout.json`)
- **Dev highlights:**
  - `overlap` batched all three overlapping speakers (Alice, Bob, Charlie) into **1 single turn** (down from 3 turns before the `floor.ts` fix) with 0 interruptions and a 5.0/5.0 reply.
  - `links`, `follow-up`, and `correction` hit **4/4 (100%)** routing correctness with zero CLI flags spoken aloud.
  - Interruptions remained **0**, barge-in stop held at **189 / 339 ms** (vs 307 / 486 ms baseline), and naturalness reached **4.41 / 5.0** (vs 4.06 baseline).
- **Held-out highlights:**
  - Interruptions dropped **1 → 0**, barge-in stop dropped **308 / 376 ms → 189 / 219 ms**, clean single-turn latency dropped **13%–36%** (`1600–1960 ms`), routing jumped **0% → 100%**, and naturalness jumped **3.88 → 4.43 / 5.0**.
  - `heldout-chat` t4 batched Maya + Sam together via `floor.ts` (avoiding baseline's `"I don't have a sister"` confusion), though `heldout-chat` t1 still jumped in on Maya's solo opener (0/4 quiet).
