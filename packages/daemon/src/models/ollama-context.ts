/**
 * The context window of Ollama models that don't set one themselves.
 *
 * A Modelfile `num_ctx` is the window the model runs with, and teacode sends it
 * with every request. Without one teacode sends nothing and Ollama picks its own
 * default (4096 up to 256k, by the VRAM it has), so the window teacode budgets for
 * has to be learned from the server: `/api/ps` reports the `context_length` a
 * model is loaded with. This tracks that per model:
 *  - until it is known the window is assumed (OLLAMA_CONTEXT_LENGTH where we can
 *    see it, else 4096, the smallest default of any version), so a first long
 *    prompt is budgeted conservatively;
 *  - before a request the model is loaded once if it isn't (an empty
 *    `/api/generate`, which Ollama answers by loading it with its default
 *    context), so the first prompt is budgeted with the real window too;
 *  - after every request (answered or failed) `/api/ps` is read again, because a
 *    reload may have picked another size; before one, at most every few seconds.
 * A model that was unloaded since keeps the last size it ran with until it is
 * loaded again. A change is announced to the listeners (the registry updates the
 * model's row and sends `models.updated`).
 */

export type ContextBasis =
  /** The Modelfile sets `num_ctx`: sent with every request. */
  | "modelfile"
  /** Read from `/api/ps`: what Ollama loaded the model with. */
  | "loaded"
  /** Not known yet: a conservative guess. */
  | "assumed";

export interface ContextSource {
  providerId: string;
  baseUrl: string;
}

export interface ContextRow {
  id: string;
  contextWindow: number;
  basis: ContextBasis;
  /** The context the model was trained for: its real window never exceeds it. */
  trained?: number;
}

export interface ContextChange {
  providerId: string;
  modelId: string;
  contextWindow: number;
}

export interface ContextDeps {
  /** The `context_length` `/api/ps` reports for the model, undefined when it isn't loaded (or the server doesn't say). */
  loadedContext(source: ContextSource, modelId: string, signal?: AbortSignal): Promise<number | undefined>;
  /** Load the model with Ollama's own context (an empty `/api/generate`). May take as long as a cold load; never throws. */
  load(source: ContextSource, modelId: string, signal?: AbortSignal): Promise<void>;
  now?: () => number;
}

export interface RefreshOptions {
  /** Read `/api/ps` even if it was read a moment ago (a request just ended). */
  force?: boolean;
  /** Load the model if it isn't loaded and its window is still a guess (a request is about to start). */
  load?: boolean;
  signal?: AbortSignal;
}

/** `/api/ps` is read at most this often before a request. */
export const CONTEXT_CHECK_TTL_MS = 15_000;
/** A model that didn't show up in `/api/ps` after loading it is not loaded again for this long. */
export const CONTEXT_LOAD_RETRY_MS = 5 * 60_000;

interface Entry {
  source: ContextSource;
  /** Requests carry `num_ctx`. */
  pinned: boolean;
  window: number;
  basis: ContextBasis;
  trained?: number;
  checkedAt: number;
  loadTriedAt: number;
  inflight?: Promise<void>;
}

const key = (providerId: string, modelId: string) => `${providerId}\n${modelId}`;

/** Ollama's cloud models run elsewhere: there is nothing to load or read. */
const isCloudModel = (id: string) => /[:-]cloud$/i.test(id);

export class OllamaContextTracker {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(change: ContextChange) => void>();
  private readonly now: () => number;

  constructor(private readonly deps: ContextDeps) {
    this.now = deps.now ?? Date.now;
  }

  onChange(listener: (change: ContextChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The models a probe found on `source`. Returns the window to publish for each:
   * what the probe says, except that a size learned from `/api/ps` is kept while the
   * probe only has a guess (the model was unloaded since). `pinAll` makes every
   * model's requests carry `num_ctx` (an Ollama too old to be trusted with a default).
   */
  adopt(source: ContextSource, rows: readonly ContextRow[], pinAll = false): Map<string, number> {
    const windows = new Map<string, number>();
    const keep = new Set<string>();
    for (const row of rows) {
      const k = key(source.providerId, row.id);
      keep.add(k);
      const prior = this.entries.get(k);
      const learned = prior && !prior.pinned && prior.basis === "loaded" && row.basis === "assumed";
      let window = learned ? prior.window : row.contextWindow;
      if (row.trained) window = Math.min(window, row.trained);
      const pinned = pinAll || row.basis === "modelfile";
      const next = { source, pinned, window, basis: pinned ? ("modelfile" as const) : learned ? ("loaded" as const) : row.basis, trained: row.trained };
      // The same entry object stays, so a read that is under way lands on it.
      if (prior) Object.assign(prior, next);
      else this.entries.set(k, { ...next, checkedAt: 0, loadTriedAt: 0 });
      windows.set(row.id, window);
    }
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(`${source.providerId}\n`) && !keep.has(k)) this.entries.delete(k);
    }
    return windows;
  }

  /** The server went away: drop what was learned about its models. */
  forget(providerId: string): void {
    for (const k of [...this.entries.keys()]) if (k.startsWith(`${providerId}\n`)) this.entries.delete(k);
  }

  /** Whether requests for the model carry `num_ctx`, and whether the window teacode budgets for is known. */
  contextFor(providerId: string, modelId: string): { pin: boolean; known: boolean } {
    const e = this.entries.get(key(providerId, modelId));
    if (!e) return { pin: true, known: true };
    return { pin: e.pinned, known: e.pinned || e.basis === "loaded" };
  }

  /** Whether the model's window is the server's to choose (so it can change). */
  tracks(providerId: string, modelId: string): boolean {
    const e = this.entries.get(key(providerId, modelId));
    return Boolean(e && !e.pinned);
  }

  /** The window teacode budgets for the model, if tracked. */
  windowOf(providerId: string, modelId: string): number | undefined {
    return this.entries.get(key(providerId, modelId))?.window;
  }

  /** Read what the model is loaded with, loading it first if asked to and it matters. Never throws. */
  async refresh(providerId: string, modelId: string, opts: RefreshOptions = {}): Promise<void> {
    const e = this.entries.get(key(providerId, modelId));
    if (!e || e.pinned) return;
    if (e.inflight) {
      await e.inflight.catch(() => {});
      // Something that ended after that read started may need its own.
      if (!opts.force) return;
    }
    const now = this.now();
    const fresh = !opts.force && now - e.checkedAt < CONTEXT_CHECK_TTL_MS;
    const wantLoad =
      Boolean(opts.load) && e.basis !== "loaded" && !isCloudModel(modelId) && now - e.loadTriedAt >= CONTEXT_LOAD_RETRY_MS;
    if (fresh && !wantLoad) return;
    const run = (async () => {
      let ctx = fresh ? undefined : await this.deps.loadedContext(e.source, modelId, opts.signal);
      if (ctx === undefined && wantLoad && !opts.signal?.aborted) {
        e.loadTriedAt = this.now();
        await this.deps.load(e.source, modelId, opts.signal);
        ctx = await this.deps.loadedContext(e.source, modelId, opts.signal);
      }
      e.checkedAt = this.now();
      if (ctx !== undefined) this.learn(e, modelId, ctx);
    })()
      .catch(() => {})
      .finally(() => {
        if (e.inflight === run) e.inflight = undefined;
      });
    e.inflight = run;
    await run;
  }

  private learn(e: Entry, modelId: string, ctx: number): void {
    const window = e.trained ? Math.min(ctx, e.trained) : ctx;
    const changed = window !== e.window;
    e.window = window;
    e.basis = "loaded";
    if (!changed) return;
    for (const l of this.listeners) {
      try {
        l({ providerId: e.source.providerId, modelId, contextWindow: window });
      } catch {
        // A listener must not break a request.
      }
    }
  }
}
