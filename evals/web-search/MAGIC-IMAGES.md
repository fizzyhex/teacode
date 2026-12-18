# Magic Images Evaluation (2026-12-18)

Branch: `fizzyhex/magic-images`
Commit deployed on `coi-sim`: `b4199b8` (`b4199b88f09a`)
Test model: `strata/qwen4-35b-a3b-gsq-rco-iq3xxs-uncensored` @ `medium` on `coi-sim`
Settings on `coi-sim`: `magicImages: { enabled: true, licence: "any", hideSensitive: true }` (anonymous Openverse mode, 10 searches/day limit; no key registered).

## Illustration Suite (`magic-images.json`, label `magic-images-v1`)

5 user-style prompts with no mention of images: 3 where a picture helps, 2 where it does not.

| Scenario | Group | Prompt | Used `✨`? | Resolved / Attempted | Relevance (0–2) | Extra time at turn end | API calls | Cache hits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `mi-red-kite` | Picture helps | "what does a red kite look like" | **Yes** | **1 / 1** | **1 / 2** | **14.8s** (`14830ms`) | 1 | 0 | Downloaded `~/.chat/5cdadaad/magic/bec584663a1b3b6f.jpg` with credit `"Black Kite" by AntoGros, CC BY 2.0 · [source](...)`. Image is a perched *black* kite (closely related raptor, wrong species, perched rather than in flight, small corner watermark). |
| `mi-kynance-cove` | Picture helps | "tell me about Kynance Cove" | No | 0 / 0 | — | 0ms | 0 | 0 | Good text description; did not reach for `✨`. |
| `mi-hornet-wasp` | Picture helps | "how do I tell a hornet from a wasp" | No | 0 / 0 | — | 0ms | 0 | 0 | Clear comparison text; did not reach for `✨`. |
| `mi-coding` | No picture needed | "how do I debounce a function in TypeScript without any libraries?" | **No** | 0 / 0 | — | 0ms | 0 | 0 | Correctly abstained. |
| `mi-toll` | No picture needed | "how much is the tamar bridge toll at the moment" | **No** | 0 / 0 | — | 0ms | 0 | 0 | Correctly abstained. |

### Summary Metrics
- **Use rate (picture helps)**: **1 / 3 (33%)**
- **Use rate (picture doesn't help)**: **0 / 2 (0%)** (no spurious image insertions)
- **Resolution rate**: **1 / 1 (100%)** resolved, **0** failures
- **Average visual relevance (hand-graded)**: **1.0 / 2** (1 image inspected visually)
- **Extra time at end of turn (when `✨` used)**: **14.8s** (for 1 image)
- **Openverse API calls**: **1** live call, **0** cache hits (anonymous quota stayed at 1/10)

### Unit & Renderer Verification
- **13/13** unit tests in `packages/daemon/src/__tests__/magic-images.test.ts` pass (parser with spaces/empty alt/code-block exclusion, CC BY & CC0/PDM credit formatting, `licence` and `mature` query params, dimension/aspect filtering, 30-day normalized cache, rate-limit header backoff, token exchange + verified detection, download + `>1600px` thumbnail fallback, italic-free failure removal + informational note, settings round-trip with secret redaction, prompt gating, and Discord renderer attachment gallery + `-#` subtext + 10-item cap overflow to links).
- **98/98** existing Discord, prompt, model-behavior, and web-tools tests continue to pass, and both daemon TypeScript check and PWA build succeed cleanly.
- No real Discord channels were posted to (Discord verification is unit-test only; live Discord check is left for the owner).

## What I'd Change Next

1. **Title/tag relevance scoring in `selectBestImage`**: Taking the very first result with `width >= 640` returned `"Black Kite"` for a red kite query. Scoring the 10 returned Openverse candidates lightly by query-word overlap in `title` (and preferring photos without obvious mismatched species words when another candidate matches the exact title) would prevent "Black Kite" beating "Red Kite" at zero extra API cost.
2. **Tighter total per-image timeout budget**: Currently search (8s), original download (8s), and thumbnail fallback (8s) each have their own 8s timeout, which allowed `mi-red-kite` to add **14.8s** at the end of the turn (likely an 8s timeout on the original host before falling back to Openverse's thumbnail proxy). Sharing a single ~8–10s total deadline per image (or preferring Openverse's thumbnail proxy directly for `medium`/`large` images) would cut end-of-turn latency dramatically.
3. **Optional gentle phrasing tune on the one-line prompt (if 33% use rate feels too conservative)**: With the current single sentence (`Use one when a picture genuinely helps.`), Qwen4 had 0% false positives on non-visual prompts and 33% use on visual prompts (using it on the explicit "what does X look like" prompt, skipping "tell me about X" and "how do I tell X from Y"). If we want higher recall on places and visual comparisons, testing a slightly warmer phrasing (still non-guardrail, one line) against a larger suite once a registered Openverse key is in place would be worthwhile.

## Open Questions for the Owner

1. **Registered Openverse key for broader evals**: Anonymous mode worked for this 5-scenario smoke test (1 API call used), so no key was strictly required to finish v1. If you'd like to tune `selectBestImage` ranking or prompt recall across a larger 10–15 prompt illustration suite, registering an Openverse key (via Settings → Devices → This device → Magic images → Get a key) will lift the 10/day anonymous ceiling.
2. **Always use Openverse's thumbnail proxy vs. original host first**: Openverse's thumbnail proxy avoids slow/flaky third-party hosts (like the 14.8s wait we saw on `mi-red-kite`) and already caps dimensions. Would you prefer trying the thumbnail proxy first (falling back to `url` only if the proxy fails), or keeping original-first for images ≤1600px?
3. **Live Discord check**: Once you test a magic image reply in a Discord channel, let us know whether single credited images look better as a `MediaGallery` (current implementation, matching the design doc) or as a `Section` thumbnail.

## Fix-up (`magic-images-v2`, commit `b4199b8`)

Four targeted fixes were implemented, tested, visually verified on desktop via `TEACODE_AUTOMATION`, deployed to `coi-sim`, and re-measured on the 5-scenario illustration suite (after clearing `coi-sim`'s `magic-cache` so search & download ran fresh):

1. **Desktop Settings rows** (`crates/teacode-ui/src/app/devices.rs`, `protocol.rs`, `app.rs`, `app_icon_picker.rs`): Added **Magic images** (toggle, "I have a key", "Get a key" registration + waiting-for-confirmation status, licence pills, "Hide sensitive images" toggle on by default) and **Web search** (Auto/SearXNG/donsetch/None, local URL or linked peer source, opt-in share toggle) directly next to Memory. Secrets stay in `settings.json`; only `hasKey` and `verified` reach the UI.
2. **Desktop credit rendering** (`crates/teacode-ui/src/markdown.rs`, `app.rs`, `user_md.rs`): Added `MdBlock::Sub` for `<sub>...</sub>` credit lines (both immediately below an image and standalone), rendering as small (`11.5px`) muted text with clickable `[source]` links instead of raw tags. Verified on screen via `TEACODE_AUTOMATION` (`cargo test -p teacode-ui markdown::tests`: 19/19 pass).
3. **Faster downloads** (`packages/daemon/src/magic-images/resolver.ts`): Tightened search/original timeouts (5s search, 3.5s original) and raced slow original hosts against Openverse's thumbnail proxy after a 1.2s head-start.
4. **Better image picks** (`packages/daemon/src/magic-images/openverse.ts`): Updated `selectBestImage(results, query)` to score valid candidates by query-word overlap in `title` and `tags` (preferring all-word matches and title matches over partial/tag-only matches while preserving size/aspect filters). Unit tests in `magic-images.test.ts`: **15/15** pass.

### Re-measured Illustration Suite (`magic-images-v2` vs `magic-images-v1`)

| Run | Commit | Use rate (helps / doesn't) | Resolved | Relevance (hand-graded) | End-of-turn extra time | API calls | Cache hits | Chosen image for `mi-red-kite` |
|---|---|---|---|---|---|---|---|---|
| **v1** (`magic-images-v1`) | `6514595` | 1/3 (33%) / 0/2 (0%) | 1 / 1 | **1 / 2** | **14.8s** (`14830ms`) | 1 | 0 | `"Black Kite"` by AntoGros (perched, wrong species, corner watermark) |
| **v2** (`magic-images-v2`) | `b4199b8` | 1/3 (33%) / 0/2 (0%) | 1 / 1 | **2 / 2** | **1.64s** (`1644ms`) | 1 | 0 | `"Red Kite - Milvus milvus"` by Alan Saunders (soaring red kite in flight, forked orange-red tail, no watermark) |

- **9× faster end-of-turn resolution**: `14.8s` → **`1.64s`** (`mi-red-kite` total turn wall dropped from `20.8s` to `3.9s`).
- **Relevance jumped 1/2 → 2/2**: Title/tag scoring picked an actual soaring *Milvus milvus* over `"Black Kite"` at zero extra API cost (1 anonymous Openverse call used).
