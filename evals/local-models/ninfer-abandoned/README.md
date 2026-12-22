# Mistral Nano on NInfer-all (abandoned, 22 December 2026)

NemoChonk Nano 95B-A7B Preview (MXFP4) on NInfer-all 2026-12-22.4, native Windows. We stopped tuning when the
plan changed to Seppia with other weights. These are tuning runs with one or two requests per case, not final
benchmarks. Images, adapter strengths and teacode turns were never measured.

Machine: RTX 3090 24 GB limited to 297.5 W (default 350 W), PCIe 4.0 x16, i9-12900KF, 64 GB DDR5 at 4000 MT/s,
Windows 11 with a desktop on the same card. Replies up to 1024 tokens (768 for several requests at once), reasoning
effort high, the server's default sampling. Speeds are tokens per second while writing, from the server's timings and
checked against the clock. `../bench.ts` made them; the JSON files hold every run.

**These speeds are probably too low.** NInfer was started without a window, and we found out later, on Seppia, that
Windows then puts a process in efficiency mode: all of its CPU threads share the eight slow cores. Lifting that took
Seppia from 5 to 65 tokens a second. We didn't check it on NInfer, so don't use this table to compare the two servers.

## One request

| Run | What changed | Chat | Coding | Drafts kept (chat / coding) | Lowest free RAM |
| --- | --- | --- | --- | --- | --- |
| n0-default | NInfer's defaults; about 8 GB of experts read from disk | 36.7 | 41.0 | 47% / 51% | about 1 GiB |
| n1-ram | every expert in RAM (`expert-host-mib` 23000) | 52.9 | 52.6 | 46% / 57% | about 1 GiB |
| n2-ram-vram | n1 with an 8,300 MiB GPU cache | 50.2 | 49.1 | 46% / 51% | 2.7 GiB |
| n4-dma1 | n1 with every missing expert copied to the GPU | 65.0 | 66.8 | 45% / 53% | 1.8 GiB |
| n5-graph | n4 with CUDA graphs | 65.1 | 65.1 | 46% / 55% | 1.6 GiB |
| n6-threads8 | n4 with 8 CPU threads | 64.9 | 67.4 | 46% / 55% | 1.5 GiB |
| n7-nospec | n4 without drafts | 62.6, 64.7 | 60.1 | – | **stalled**, no result file; from the log |
| s3-small | NInfer's own pin limit, 8,000 MiB GPU cache, 10 GB on disk | 55.0 | 52.7 | 49% / 54% | 9.9 GiB |
| s4-ram | s3 with 5 GB more in locked RAM | 55.0 | 57.7 | 46% / 58% | 5.7 GiB |
| s5-cache | s4 with a 9,600 MiB GPU cache | 60.9 | 60.1 | 46% / 51% | 5.0 GiB |
| s6-chunk512 | 9,300 MiB cache, prompt chunk 512 | 60.4 | 57.3 | 48% / 54% | 5.9 GiB |
| s7-draft1 | 9,300 MiB cache, one draft a round | 61.3 | 63.5 | 52% / 67% | 5.0 GiB |
| s8-minp75 | 9,300 MiB cache, stricter draft floor (0.75) | 57.1 | 62.0 | 49% / 56% | 4.5 GiB |
| s9-cpu20 | 9,900 MiB cache, a fifth of misses on 8 CPU threads | 60.2 | 55.8 | 45% / 67% | 5.1 GiB |

The targets were 105 (chat) and 120 (coding). Differences of 3 tok/s or so between rows are noise.

## Several requests (one start each)

| Run | Requests | Chat together | Coding together | Each request |
| --- | --- | --- | --- | --- |
| c1-four (no drafts) | 2 | 78.0 | 83.2 | 39 |
| c1-four (no drafts) | 4 | 79.4 | 92.9 | 20–22 |
| c2-four-mtp | 2 | 75.8 | 75.4 | 37–38 |
| c2-four-mtp | 4 | 86.6 | 77.3 | 22 |

The target was 180. NInfer's documentation gives 104 at two, 140 at four and 166 at eight for an RTX 3090 on Linux.

## Long prompts (everyday setup, four slots; first token / writing speed)

| Prompt chunk (GPU cache) | 21,000 tokens | 55,400 tokens |
| --- | --- | --- |
| 512 (10,200 MiB) | 16.0 s / 57 | 39.2 s / 58 |
| 2048 (9,600 MiB) | 8.2 s / 60 | 19.5 s / 59 |
| 4096 (9,300 MiB) | 7.6 s / 62 | 17.2 s / 68 |
| 8192 (8,600 MiB) | 6.6 s / 61 | 16.6 s / 59 |

## A lossy option, not used

`--expert-route-bias 0.1` lets the router prefer experts already on the GPU: 79.5 chat, 88.1 coding and 143 with four
requests together (x1-bias10, one run each). The answers change, and what that costs Nano was not measured.

## What limited the speed

- Experts missing from the GPU cache. While writing, the PCIe bus carried 8–27 GB/s (PCIe 4.0 x16 tops out around 26)
  and the card sat at its power limit, at 1.68–1.9 GHz. 1.6 GiB more cache gave 2–6 tok/s.
- NInfer's documentation has 81 tok/s without and 95 with drafts for an RTX 3090 on Linux at 350 W, so 105 and 120
  were above its best published result for the card.

## The stalls

NInfer reported "the device stopped finishing work" three times and ended itself: a memory plan started while the
previous process was still giving its memory back (16:02), run n7 (from 16:23), and the start after it (about 16:35), which
also left the machine without SSH until 16:49.

- In n7 the speed fell from 66 to 30, 12 and then 0 tok/s within about 25 seconds.
- n7 used about 1 GiB more GPU memory than Windows' budget for the process, left 1.6–2.8 GiB of RAM free, and had its
  pinned RAM raised by hand to about 28.7 of the 30.3 GiB Windows allows.
- The event log has no GPU driver reset.
- After going back to NInfer's own pin limit and keeping 4 GiB or more of RAM free, 14 more setups ran without a stall,
  one of them 0.3 GiB and one 0.2 GiB over the GPU budget.

So running out of room to move GPU memory into is the likely cause; we didn't prove it.

`nano.ini` is the last everyday setup. The table above says its prompt chunk of 512 was the wrong choice; 4096 with a
9,300 MiB cache was better.
