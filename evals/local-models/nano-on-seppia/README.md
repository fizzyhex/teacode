# Mistral Nano on Seppia

NemoChonk Nano 95B-A7B Preview Uncensored (Xylolabs, revision `4d6c3d12`, native MXFP4), 22 December 2026, on an RTX
3090 24 GB limited to 297.5 W, an i9-12900KF and 64 GB of RAM, Windows 11 with a desktop on the same card. Most of the
model's experts don't fit on the card and stay in a file mapped into RAM, so every figure here is for that split.

Speeds are tokens per second while writing: median of five different prompts (slowest run), about 512 tokens each,
after a warm-up. `results/` holds every run; `../bench.ts` made them.

## Which setup

Temperature 0, reasoning effort high.

| Run | Context | Drafts | Output layer | Images | Chat | Coding | Editing |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | 8K | none | full | off | 71.7 (65.5) | 75.6 (60.5) | 78.1 (64.5) |
| B | 8K | MTP | full | off | 67.0 (55.7) | 70.4 (61.6) | 83.4 (75.8) |
| C | 8K | MTP | Q6 | off | 65.3 (55.9) | 74.5 (66.7) | 92.3 (81.6) |
| D | 16K | MTP | Q6 | off | 69.7 (57.8) | 76.0 (65.2) | 93.1 (74.0) |
| E | 32K | MTP | Q6 | off | 67.5 (59.8) | 73.8 (64.7) | 100.1 (94.6) |
| EV | 32K | MTP | Q6 | when needed | 68.6 (60.1) | 70.0 (64.8) | 93.4 (90.3) |
| F | 32K | none | Q6 | off | 72.8 (68.3) | 77.2 (66.3) | 78.5 (66.7) |
| G | 32K | hybrid | Q6 | off | 64.6 (56.5) | 77.0 (64.6) | 88.4 (81.2) |

The model's own sampling (temperature 1.0, top-p 1.0, min-p 0.005), 32K, Q6, images when needed.

| Run | Drafts | Effort | Chat | Coding | Editing | Image | First token / first answer, chat |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T-mtp | MTP | high | 65.0 (57.8) | 61.3 (59.4) | 74.6 (66.6) | 70.8 (57.4) | 1.97 s / 7.37 s |
| T-plain | none | high | 70.8 (58.0) | 74.5 (56.0) | 74.0 (71.5) | – | 1.76 s / 6.58 s |
| **U, in use** | none | high | 69.6 (61.5) | 68.7 (59.7) | 74.8 (62.9) | 74.5 (64.7) | 1.88 s / 6.64 s |
| U | none | low | 71.8 (67.3) | 60.0 (59.5) | 74.3 (69.7) | – | 1.37 s / 6.01 s |

MTP drafts only pay off for editing at temperature 0. At the sampling people use they gain nothing and take GPU room
from 562 experts, so the everyday setup has none. Context size and images cost no speed that shows above the noise
(about 5 tok/s).

## Prompts

Everyday setup: 4,485 tokens 6.4 s to the first token, 14,948 tokens 13.8 s, then 66 tok/s for both. In a conversation
that grows from 10,500 tokens by 600 at a time, each step starts after 2.7–4.0 s, because the earlier prompt is reused.
Right after a load the first long prompt takes about twice as long: the experts have to come from the disk.

## 64K context

24 December 2026: 32K and 64K one after the other, everything else as in U. **64K is in use since.** The same 3,897
experts fit on the card with both. During the 32K run other sessions were using Nano too, so waits in the queue are left out of its first tokens.

| | 32K | 64K |
| --- | --- | --- |
| Chat, warm | 70.1 (58.5) | 70.5 (60.9) |
| Coding | 67.3 (60.0) | 61.7 (60.5), soon after a load |
| Editing | 72.1 (63.0) | 71.7 (64.8) |
| Image | 73.6 (58.6) | 73.4 (59.0) |
| First token, 4,490 tokens | 22.0 s, 14.0 s | 17.5 s, 8.1 s |
| First token, 13,190 tokens | 21.4 s, 20.7 s | 15.7 s, 17.0 s |
| First token, 44,040 tokens | doesn't fit | 25.2 s, 23.9 s, then 55 tok/s |
| Each step of a conversation growing from 8,700 tokens | 2.8-4.0 s | 3.3-4.9 s |
| Each step of a conversation growing from 39,600 tokens | doesn't fit | 3.3-3.9 s |
| Peak on the card | 23.2 GB | 22.9 GB |
| Lowest free RAM | 6.8 GiB | 7.7 GiB |

Three facts hidden in a prompt of 54,367 tokens were all found (37.7 s in all). teacode condenses a conversation at
about 55,700 tokens instead of 24,800. Prompts of 4,500 and 13,000 tokens took two to three times as long to read as on
22 December, with both sizes; we haven't found out why.

## Memory

Peak 22.7 of 24 GB on the card, with images on or off. Lowest free RAM about 7 GiB; `guard-nano.ps1` hands pages back
below 8 GiB and stops Nano below 4.

## Answers

`../quality.ts`, 20 questions: 19 right (Qwen4 on the same machine: 20). It made up a name for a dog nobody could know.
A second request sent during a first one waited and was answered, at Seppia and through teacode.

## Changing models in teacode

Picking Nano while Qwen4 runs takes about 75 s until Nano is up; picking Qwen4 takes about 300 s, nearly all of it Qwen4
loading. Qwen4 after such a change: chat 280.6, coding 301.1, editing 638.7 (`../results/qwen4-after.json`). It
measured about 141 earlier the same day (`qwen4-before.json`); we didn't find out why.

teacode's daemon can only stop a server with its own rights. One started over SSH runs as administrator, so teacode says
it couldn't stop it; stop that one over SSH.

## What had to be changed

- **Efficiency mode.** Windows puts a process without a window on the slow cores: 5 tok/s instead of 65. The guard
  switches it off for Nano.
- **Seppia itself**, with two switches (`local-changes.patch`, on e1263f22). `SEPPIA_PLAN_HEADROOM_MB` leaves GPU room
  that its plan doesn't count on Windows; without it no prompt was ever reused. `SEPPIA_STAGE_THREADS` reads the
  experts for long prompts on several threads. Before both, every step of the growing conversation took 7–21 s.
  B-8k-mtp-stock is run B without them.

`uncensored.cmd` is the launch configuration, started by `start-nano-bg.ps1`.
