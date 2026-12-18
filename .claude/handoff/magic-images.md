# Magic images

An agent writes a picture link whose target starts with `✨`. teacode finds an openly licensed stock photo for it on Openverse, saves it into the session, credits it, and shows it inline in the teacode UI and on Discord. The feature is opt-in: the owner turns it on in Settings and gives teacode their own Openverse key.

Written 2026-12-18. The Openverse facts come from one live call to the API and its OpenAPI schema (`https://api.openverse.org/v1/schema/`). The teacode facts come from the code on `main` at `886e773`.

## What the agent writes

```md
![Red kite circling over a field](✨red kite flying)
```

- The **alt text** is the caption and accessible description, written for the reader.
- The **target** is `✨` followed by search words, written for the search. Spaces are allowed: teacode resolves the link before any markdown renderer sees it, so the target doesn't have to be a valid URL.
- `![](✨red kite)` works too. The search words then double as the alt text.

The agent learns this from one line in the system prompt, and only when the feature is on:

> You can illustrate a reply with a stock photo: `![caption](✨search words)`. teacode finds an openly licensed image and credits it. Use one when a picture genuinely helps.

The line contains no rules. How many images to use, and when, is up to the agent, in line with the no-guardrail-nudges decision. Because the agent's text is all that matters, this works the same for every agent: Qwen, Claude, Codex, researchers and other subagents.

## What teacode does with it

1. **When.** A reply is saved as `~/.chat/<id>/response-NNNNN.md` (`SessionStore.writeSection`, `packages/daemon/src/storage/session-store.ts:1345`). Before the file is written, teacode finds every `![…](✨…)` in it. The agent's later edits to the file go through the same step (the edit watcher behind `responseEditedTipNote`), so a magic link added by `tc edit` resolves too.
2. **Search.**

   ```
   GET https://api.openverse.org/v1/images/?q=<words>&mature=<false unless the owner allows sensitive images>&filter_dead=true&size=large,medium&page_size=10[&license_type=…]
   Authorization: Bearer <token>
   ```

   teacode takes the first result that is at least about 640px wide and not an extreme strip (aspect ratio between 1:3 and 3:1).
3. **Download.** teacode saves the image to `~/.chat/<id>/magic/<hash>.<ext>`. Downloading is required, not just tidier:
   - The teacode UI's CSP is `img-src 'self' blob: data:` (`packages/daemon/src/server/web.ts:26`), so it can't show images from other sites anyway.
   - The user's IP address never reaches the image host.
   - The picture doesn't vanish if the host takes it down.

   Very large originals (some are 4000px or more) are scaled down to about 1600px on the long side, or replaced with Openverse's `thumbnail` proxy if scaling isn't available. If the original host refuses the download, teacode falls back to that proxy too.
4. **Rewrite.** teacode replaces the link with the local file and a credit line, and stores the result:

   ```md
   ![Red kite circling over a field](~/.chat/<id>/magic/3f9c….jpg)
   <sub>"Red Kite" by J. Smith, CC BY 2.0 · [source](https://flickr.com/…)</sub>
   ```

   The agent sees the rewritten text in later turns, so it knows what was chosen and can swap the image or remove it with `tc edit`. A vision model can `tc read` the image to check that it fits.
5. **Show.**
   - **teacode UI:** this is an ordinary session-file image (`MessageBody.tsx` `fetchSessionFile`), so nothing new is needed. While the image resolves, the existing `md-embed-loading` placeholder shows.
   - **Discord:** the renderer already uploads local images as `attachment://` gallery items (`packages/daemon/src/discord/render/markdown-v2.ts:259`). An attachment beats Discord's own fetch of an outside URL here: no hotlink blocks, and the image doesn't disappear later. The credit line becomes `-#` subtext under the gallery. Discord allows 10 gallery items per message, so if a reply has more images than that, the rest become links.
6. **Failure.** If there's no result, the search is rate-limited (429), or the download fails, the image line is removed from the reply without a trace. A short note tells the agent ("No image found for ✨red kite flying, so it was left out."), so it can try other words if it wants to. The note is information, not a rule. *(Owner decision.)*

## Credit and licences

Each Openverse result carries `license`, `license_version`, `creator`, `foreign_landing_url` and a ready-made `attribution` sentence. CC BY and CC BY-SA images legally require credit, so teacode always adds the credit line itself and never relies on the agent to do it. CC0 and public domain images still get a short line ("Public domain · source"), because it's honest and costs nothing.

The licence filter is a setting. The default is **Any open licence** *(owner decision)*:

| Setting | Openverse filter | Effect |
|---|---|---|
| Any open licence (default) | none | the most images; NC and ND licences are fine for showing a picture unchanged in a chat |
| Commercial use OK | `license_type=commercial` | for owners whose Discord server or product is commercial |
| No credit needed | `license=cc0,pdm` | far fewer images; the credit line still shows, but nothing legally depends on it |

**Sensitive images** are a setting too: "Hide sensitive images" is on by default and sends `mature=false`. The owner can turn it off, which sends `mature=true` *(owner decision)*.

## Turning it on (the opt-in)

The owner goes to **Settings → Devices → This device → Magic images** (next to Memory in `packages/pwa/src/components/DevicesSheet.tsx`). The toggle starts off. Turning it on opens a small sheet with two ways in:

- **I have a key.** Paste the client ID and secret.
- **Get a key.** Enter an app name (prefilled as `teacode-<short random>`, since names must be unique across Openverse) and an email address. teacode calls `POST /v1/auth_tokens/register/` and stores the `client_id` and `client_secret` it gets back. Openverse shows these only once, so teacode keeps them. The sheet then says "Check your email and click the link from Openverse".

  Until the email is confirmed, the key only gets anonymous limits. teacode can tell from the response headers: `x-ratelimit-*-anon_*` buckets mean it isn't verified yet. The sheet shows "Waiting for email confirmation" until that changes.

  The email address goes to Openverse only because the owner typed it into this sheet for that purpose. teacode never fills it in from anywhere else.

**Storage.** This follows the Discord token pattern (`DaemonSettings.discord`, `settings.ts:61`). The secret lives in `settings.json` (0600), is never sent to clients and never goes into an agent's environment. `settingsInfo` only exposes `magicImages: { enabled, hasKey, verified, licence, hideSensitive }`.

**Tokens.** teacode exchanges the client ID and secret at `POST /v1/auth_tokens/token/` (form-encoded, `grant_type=client_credentials`) for a bearer token. It keeps the token in memory, gets a new one when the response says it has expired or on a 401, and never writes it to disk.

**No key.** With the toggle on and no key yet, the feature can still run on anonymous limits. Today that is only **10 searches a day** (`x-ratelimit-limit-anon_search: 10/day`, measured 2026-12-18), so the sheet says so plainly and points to "Get a key".

## Limits and caching

- **Cache.** One cache per device, `~/.teacode/magic-cache/`, maps normalised search words (lowercase, trimmed, words sorted) to the chosen image and its credit, for 30 days. A repeated query costs no API call and returns the same picture, which keeps things consistent across a session.
- **Rate limits.** teacode reads Openverse's `x-ratelimit-available-*` headers on every call. When a bucket is empty, it skips searching (the failure path above) until the bucket refills, rather than hitting 429s.
- **Concurrency.** The magic links in one reply resolve in parallel, a few at a time. Each one has a short timeout (about 8 seconds) so a slow image host can't hold up the reply.
- **Per-reply cap.** None. How many images to use is the agent's choice. The Discord limit of 10 per message is handled when rendering (step 5).

## How to tell if it works

Extend `evals/web-search` with a small "illustration" suite. Use user-style prompts, with no mention of images:

- **Prompts where a picture helps:** "what does a red kite look like", "tell me about Kynance Cove", "how do I tell a hornet from a wasp".
- **Prompts where it doesn't:** a coding question, a toll price.

Measure:

- how often the agent reaches for `✨` in each group;
- whether each chosen image is relevant (hand-graded 0, 1 or 2);
- how many images resolve;
- the extra time at the end of the turn;
- Openverse calls per turn, with cache hits counted separately.

## Decisions (2026-12-18)

- **Scope: per device,** like Memory. Each device has its own toggle and key, and the device's setting applies to all of its sessions, Discord ones included. No mesh sharing.
- **Default licence: any open licence.** Credit is always shown.
- **Failure: the image is left out without a trace.** The agent gets a note.
- **Sensitive images: a setting, hidden by default** (`mature=false` unless the owner turns it off).

## Open questions

1. **Image search through the web tools.** Should `tc web_search` also get an `--images` mode backed by the same key, so an agent can browse options before choosing? This is not needed for v1.
