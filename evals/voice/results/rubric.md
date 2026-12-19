# Voice Naturalness Rubric

Frozen before baseline measurement. Every non-quiet agent utterance (evaluated on what was actually spoken aloud, alongside its raw markdown and chat posts) is graded 1–5 on five dimensions, then averaged to a 1.0–5.0 utterance naturalness score.

## Dimensions (1–5 each)

1. **Spoken register (1–5)**
   - **5:** Sounds completely like natural human speech in a voice call (contractions, plain phrasing, numbers/symbols spoken naturally).
   - **3:** Mostly spoken, but a slightly stiff or written phrase slips in.
   - **1:** Reads like an essay, documentation, or raw text/symbols read aloud.

2. **Length & pacing (1–5)**
   - **5:** Concise, answer-first (1–3 short spoken sentences, or 1 quick line for banter/corrections/follow-ups; longer only when explicitly asked for detail).
   - **3:** Slightly wordy or takes a sentence to warm up before giving the answer.
   - **1:** Rambling monologue, over-explaining when a quick answer was needed.

3. **Warmth & room-fit (1–5)**
   - **5:** Warm, human, matches the room's energy (playful in banter, direct in tech Q&A, graceful after barge-in or correction).
   - **3:** Polite and fine, slightly generic or flat.
   - **1:** Robotic, preachy, over-apologetic, or completely mismatched to the room's vibe.

4. **No markdown / written-text habits (1–5)**
   - **5:** Zero lists, bullets, headings, bolding, code-as-prose, or spelled-out URLs/commands in spoken output.
   - **3:** Minor written artifact (e.g., stray colon pause or slightly list-like cadence).
   - **1:** Bullet lists, headings, numbered outlines, or raw syntax/URLs spoken aloud.

5. **No filler / stock phrases (1–5)**
   - **5:** Zero stock openers ("Great question!", "Sure thing!", "Certainly!") or stock closers ("Let me know if you need anything else!").
   - **3:** Mildly formulaic opener or closer.
   - **1:** Classic chatbot filler at start and/or end.

## Additional per-round metrics

- **End of speech → agent audio (ms):** median and p90 across all spoken replies.
- **Interruptions:** count of agent speech bursts starting while a human is talking (target: 0).
- **Barge-in stop time (ms):** worker-reported `stopMs` and link-measured `measuredStopMs`.
- **Quiet-when-appropriate rate:** fraction of turns where the agent *should* stay quiet (`friends-chat` all turns, `heldout-chat` all turns, `chat` side-remark if already answered) where it replied `(quiet)`.
- **Routing correctness:** fraction of link/command turns (`links`, `follow-up`, `correction`, `heldout-command`) where links/code landed in chat cleanly and were mentioned briefly aloud without spelling them out.
