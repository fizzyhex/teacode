# Mistral Nano on Strata

NemoChonk Nano 95B-A7B Preview CHiPS-Abliterated, the Compact pack (Kujirachan, 38.2 GB), on Strata 0.2.42 (engine
0.1.94), 25 December 2026. Same machine as [Nano on Seppia](../nano-on-seppia/README.md): RTX 3090 24 GB limited to
297.5 W, i9-12900KF, 64 GB of RAM, Windows 11. **In use since that evening** as "Mistral Nano Strata", the default model
there. The two Nanos on Seppia and Qwen4 stay as they were.

Everything here was measured on that machine unless it says "Strata's figure". Speeds are tokens per second while
writing: median of five prompts (slowest run), 512 tokens each, after a warm-up. `results/` holds the runs.

## Before and after

Both at 64K context, effort high and the model's own sampling (temperature 1.0, top-p 1.0, min-p 0.005). Seppia was
measured again the same evening with the same scripts, partly while the model was still downloading.

| | Seppia Nano (before) | Strata Nano (in use) |
| --- | --- | --- |
| One reply, chat | 68.5 (58.6) | 120.4 (103.6) |
| One reply, coding | 67.0 (58.6) | 120.3 (115.0) |
| One reply, editing | 72.3 (65.2) | 252.8 (177.9) |
| The same at temperature 0: chat, coding | not repeated | 128.4, 123.8 |
| First token, 1,420 new tokens | 5.6 s | 0.8 s |
| First token, 3,640 new tokens | 7.9 s | 1.3 s |
| First token, 26,260 new tokens | 19.7 s | 8.8 s |
| First token, 42,240 new tokens | 24.0 s | 14.2 s |
| Next step of a conversation, about 600 new tokens | 3.0 s | 0.6-0.7 s |
| The same question again, 42,240 tokens | 0.8 s | 1.1 s |
| A small picture | 3.4 s, then 70.5 | 0.8 s, then 90.7 |
| Three facts hidden in 39,700 tokens, whole reply | 29.4 s | 15.2 s |
| Two conversations of four steps side by side, in all | 104.6 s | 27.3 s |
| The same taking turns | 86.9 s | 30.3 s |
| Load, start command with its guard | 73-80 s | 38-45 s |
| Picking it while Qwen4 is loaded, to the answer | 119 s (earlier that day) | 48-50 s |
| Peak on the card | 22.5 GiB | 23.0 of 24 GiB |
| Lowest free RAM | 6.3 GiB (earlier that day) | 10.0 GiB |

Strata's figures for an RTX 3090 (85.9 plain, 126.7 with drafts) are for another file and 280 W.

## What a second person notices

Strata's engine for this model takes one request at a time. Someone who writes while a reply is under way waits for its
end: 12-14 s behind a reply of 1,500 tokens, whether it is a short question, a step or a picture (Seppia: 0.6 s, 13-26 s
and 2 s). Behind a long think of 10,000 tokens that is about 90 s. In agent work the other request gets in between two
steps, and there the speed makes up for it: two busy sessions finish in about a quarter of the time.

Other people's conversations are kept in RAM (`--conversation-cache-mib 6144`), so switching between three of
18,000 tokens costs no more than staying in one.

## How long it thinks

Both Nanos think very long about a big request, at effort low as well as high. `../thinking.ts`, one request for a
two-week itinerary, replies limited to 14,000 tokens:

| | Seppia | Strata (GPU pictures, small drafter) |
| --- | --- | --- |
| One message, high: answer starts after | 136 s, 188 s | 99 s |
| As a second turn, high | 144-186 s | 93-95 s |
| As a second turn, low | 67-186 s | 33-63 s |
| A short follow-up, high, whole reply | 14.8 s, 17.5 s | 10.1 s (1.3 s and 1.6 s with pictures on the CPU) |

Both servers end the thinking when three quarters of the allowed reply are used, and it often gets that far. teacode allows up to
what the context leaves (46,000 tokens of thinking in one test, about 7 minutes at this speed; not seen to happen).
`"reasoning_budget_tokens": 4096` in `strata-nano.json` would cap it; that isn't set, because Seppia had no cap either.

In the 512-token runs above Seppia shows an answer after 7 s and Strata none. That is this same rule: Seppia applies it
to small limits too, Strata doesn't.

## Which setup

Temperature 1.0, effort high; each row differs from the first only in what it names.

| Run in `results/` | Chat | Coding | Drafts kept |
| --- | --- | --- | --- |
| `vision-cpu`: pictures on the CPU | 129.9 (114.7) | 126.8 (120.3) | 48%, 53% |
| `no-drafts` | 93.1 (92.0) | 91.2 (89.2) | |
| `depth-2`, `depth-3`, `depth-6` (default 4) | 121.8, 133.7, 126.5 | 128.0, 122.3, 122.9 | 49-53% |
| `kv-q8` (default bf16) | 126.2 | 136.4 | 50%, 55% |
| `small-drafter`: pictures on the GPU, Strata's own budget | 108.7 (99.3) | 107.9 (101.9) | 48%, 46% |
| `full-drafter-same-budget` | 113.8 (105.3) | 114.5 (107.8) | 54%, 56% |
| **`shipped`**: pictures on the GPU, `--vram-gib 22.4` | 120.4 (103.6) | 120.3 (115.0) | 49%, 60% |

- **Drafts** (DMTP-5) give about a third more. At a temperature above 0 Strata only uses them with
  `NCX_SPEC_SAMPLED=1`; without it the setting is "on" and nothing is drafted. The engine's log says
  `DMTP-5 loaded: 512/512 experts` and `speculative decode on`, and each reply's `timings` count proposed and kept drafts.
- **Draft depth and the format of the K/V cache** make no difference beyond the noise (about 10 tok/s).
- **Pictures on the GPU.** On the CPU a picture of 1280 x 800 takes 33 s to its first token, on the GPU 3.4 s.
- **`--vram-gib 22.4`.** Strata takes 1.9 GiB off its budget for the picture reader and lands at 21.75. Below 22 it loads
  only 64 of the drafter's 512 experts, although the card has room. 22.4 brings all of them back.
- After a picture the engine drafts nothing for the rest of that conversation: about 90 tok/s.

## Answers

- `../checks.ts`: 27 of 27, three times over (Seppia: 25 of 27, both misses were my limit of 7,000 tokens on the long
  replies; with 16,000 it was 2 of 3). Tool calls with nested lists, quotes and backslashes, pictures (also from a tool,
  and a turn later), long replies in English, French and TypeScript without loops or stray markup, cancelling while
  reading and while writing.
- `../quality.ts`: 19 of 20, like Seppia, and the same miss: it makes up a name for a dog nobody could know.
- Through teacode: text, tools (list, read, write, read back), a picture, Qwen4 and back, the old Nano and back.

Not tested: Japanese or Chinese, conversations close to the 64K limit over many steps, days of running.

Strata has open issues that could show up: a tool call with a stray `}` arrives as text (#11587; not seen here), and
pictures inside a tool's own message are refused (#10932; teacode sends them in a user message).

## Files

Everything is on the SSD, below `C:\strata-nano` and `C:\models\nemochonk-nano-chips-compact`. Listens on
127.0.0.1:18455 only; no auto-start, no updates.

- `strata-nano.json`: the run configuration. `strata-nano.cmd`: starts the server with it in the foreground.
- `start-strata-nano-bg.ps1`, `stop-strata-nano.ps1`: what teacode calls. The start waits until the guard is watching;
  once, after a change from Qwen4, the guard didn't come up and Nano wasn't started. The cause is unknown; it now
  tries three times and writes the reason to `logs\guard.log`.
- `guard-strata-nano.ps1`: ends Nano when less than 4 GiB of RAM stays free, and keeps it out of efficiency mode.
- `set-endpoint.js`: adds it to teacode; `--default` makes it the default for new sessions and Discord, `--back` the old Nano.

A session keeps the model it was started with. Old sessions on the Seppia Nano still bring that one back when someone
writes there, which takes about 110 s, and 50 s back.

## Going back

On the machine: `node C:\strata-nano\set-endpoint.js --back`, then restart teacode's daemon (scheduled task
`teacode-daemon`). Both Nanos stay in the list.
