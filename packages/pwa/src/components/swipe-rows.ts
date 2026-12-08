// Swipe actions on the sessions list's rows, iOS Mail style: drag a row left
// to reveal Rename and Delete, keep going to delete it outright. The row
// follows the finger 1:1 and settles on a spring that starts at the finger's
// speed; only transform and opacity move, set straight on the elements from
// requestAnimationFrame (the CSP allows script-set style properties).
//
// The DOM it expects (SessionsList renders it):
//   li[data-swipe-id]                  one per row that may be swiped
//     .swipe-actions > [data-swipe-action="rename"|"delete"] > .swipe-action-label
//     .swipe-surface                   the row itself, which slides
//     [data-swipe-more]                keyboard / mouse way to open the actions
// State lives in data attributes on the li (Preact never owns those):
// data-swipe-live (dragging or animating), data-swipe-open, data-swipe-committed.

import {
  ACTION_WIDTH,
  COMMIT_SPRING,
  ROW_SPRING,
  VelocityTracker,
  actionEdges,
  dragOffset,
  isCommitted,
  lockDirection,
  openOffset,
  releaseTarget,
  springSettled,
  springStep,
  type SpringState,
} from "../lib/swipe.ts";

export interface SwipeCallbacks {
  /** A row opened (its actions showing) or every row closed. */
  onOpenChange(id: string | null): void;
  onRename(id: string): void;
  /** The row has gone; `now` when the page is going away mid-animation. */
  onDelete(id: string, now: boolean): void;
  /** A swipe took the gesture over (cancel the row's long-press). */
  onSwipeStart(): void;
}

interface Row {
  id: string;
  li: HTMLElement;
  surface: HTMLElement;
  actions: HTMLElement[];
  labels: HTMLElement[];
  width: number;
  offset: SpringState;
  commit: SpringState;
  committed: boolean;
  raf: number | null;
  /** What the row is heading to, for the animation loop. */
  target: number;
  onSettle: (() => void) | null;
}

interface Gesture {
  row: Row;
  pointerId: number;
  x0: number;
  y0: number;
  start: number;
  dir: "x" | "y" | null;
  tracker: VelocityTracker;
}

const reducedMotion = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A swallowed click must follow its gesture within this long. */
const CLICK_SWALLOW_MS = 600;
/** How long the row takes to fold away once it has slid off. */
const COLLAPSE_MS = 260;
const FADE_MS = 140;

export class SwipeRows {
  private rows = new WeakMap<HTMLElement, Row>();
  private open: Row | null = null;
  private gesture: Gesture | null = null;
  private swallowUntil = 0;
  private leaving = new Map<string, Row>();
  private readonly unbind: () => void;

  constructor(
    private readonly root: HTMLElement,
    private readonly scroller: HTMLElement,
    private readonly cb: SwipeCallbacks,
  ) {
    const opts = { passive: true } as const;
    root.addEventListener("pointerdown", this.onDown);
    root.addEventListener("pointermove", this.onMove, opts);
    root.addEventListener("pointerup", this.onUp);
    root.addEventListener("pointercancel", this.onCancel);
    root.addEventListener("click", this.onClick, true);
    scroller.addEventListener("scroll", this.onScroll, opts);
    document.addEventListener("pointerdown", this.onDocDown, true);
    document.addEventListener("keydown", this.onKey, true);
    window.addEventListener("pagehide", this.onHide);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.unbind = () => {
      root.removeEventListener("pointerdown", this.onDown);
      root.removeEventListener("pointermove", this.onMove);
      root.removeEventListener("pointerup", this.onUp);
      root.removeEventListener("pointercancel", this.onCancel);
      root.removeEventListener("click", this.onClick, true);
      scroller.removeEventListener("scroll", this.onScroll);
      document.removeEventListener("pointerdown", this.onDocDown, true);
      document.removeEventListener("keydown", this.onKey, true);
      window.removeEventListener("pagehide", this.onHide);
      document.removeEventListener("visibilitychange", this.onVisibility);
    };
  }

  destroy(): void {
    this.unbind();
    // A row still sliding away is a delete the user asked for.
    this.flushLeaving();
  }

  // -------------------------------------------------------------------------
  // Public actions (the "more" button, keyboard)
  // -------------------------------------------------------------------------

  /** Open `li`'s actions (or close them if open), as a swipe would. */
  toggle(li: HTMLElement): void {
    const row = this.rowFor(li);
    if (!row) return;
    if (this.open === row) {
      this.settle(row, 0, 0);
      return;
    }
    if (this.open) this.settle(this.open, 0, 0);
    row.width = li.getBoundingClientRect().width;
    this.settle(row, openOffset(row.actions.length, row.width), 0);
  }

  closeAll(): void {
    if (this.open) this.settle(this.open, 0, 0);
  }

  /** An Undo brought `li` back: it unfolds, then the row slides back over its actions. */
  playRestore(li: HTMLElement): void {
    const row = this.rowFor(li);
    if (!row) return;
    row.width = li.getBoundingClientRect().width;
    if (reducedMotion()) {
      this.render(row);
      li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: "ease-out" });
      return;
    }
    row.committed = true;
    row.commit = { x: 1, v: 0 };
    row.offset = { x: row.width, v: 0 };
    li.dataset.swipeLive = "";
    li.dataset.swipeCommitted = "";
    this.render(row);
    const h = li.getBoundingClientRect().height;
    li.style.overflow = "hidden";
    const grow = li.animate(
      [
        { height: "0px", marginBottom: "-2px" },
        { height: `${h}px`, marginBottom: "0px" },
      ],
      { duration: COLLAPSE_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    grow.onfinish = () => {
      li.style.overflow = "";
      row.committed = false;
      delete li.dataset.swipeCommitted;
      this.settle(row, 0, 0);
    };
  }

  // -------------------------------------------------------------------------
  // Pointer handling
  // -------------------------------------------------------------------------

  private onDown = (e: PointerEvent): void => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    const target = e.target as Element | null;
    // The revealed buttons and the "more" button are pressed, not dragged.
    if (target?.closest("[data-swipe-action],[data-swipe-more]")) return;
    const li = target?.closest<HTMLElement>("li[data-swipe-id]");
    const row = li ? this.rowFor(li) : null;
    if (this.open && this.open !== row) {
      // A press anywhere else first closes the open row, and is not a tap on its own row.
      this.settle(this.open, 0, 0);
      this.swallowUntil = performance.now() + CLICK_SWALLOW_MS;
    }
    if (!row || li!.dataset.swipeOff !== undefined) return;
    if (this.leaving.has(row.id)) return;
    // Caught mid-flight: the row stops where it is, under the finger.
    this.stop(row);
    row.width = li!.getBoundingClientRect().width;
    const tracker = new VelocityTracker();
    tracker.add(e.timeStamp, e.clientX);
    this.gesture = { row, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, start: row.offset.x, dir: null, tracker };
  };

  private onMove = (e: PointerEvent): void => {
    const g = this.gesture;
    if (!g || e.pointerId !== g.pointerId) return;
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;
    g.tracker.add(e.timeStamp, e.clientX);
    if (g.dir === null) {
      g.dir = lockDirection(dx, dy, g.start > 0);
      if (g.dir === "y") {
        // A scroll: the list has it, and an open row closes as it moves.
        this.gesture = null;
        if (g.row.offset.x !== 0) this.settle(g.row, 0, 0);
        return;
      }
      if (g.dir === null) return;
      // Ours from here: no scroll, no long-press, no tap.
      try {
        g.row.surface.setPointerCapture(e.pointerId);
      } catch {
        // The pointer is already gone; the next event ends the gesture.
      }
      g.row.li.dataset.swipeLive = "";
      this.cb.onSwipeStart();
      if (this.open && this.open !== g.row) this.settle(this.open, 0, 0);
    }
    const row = g.row;
    row.offset = { x: dragOffset(g.start - dx, row.width), v: 0 };
    this.updateCommit(row);
    this.render(row);
    if (row.commit.x !== (row.committed ? 1 : 0)) this.animate(row);
  };

  private onUp = (e: PointerEvent): void => {
    const g = this.gesture;
    if (!g || e.pointerId !== g.pointerId) return;
    this.gesture = null;
    if (g.dir !== "x") {
      // A tap on the open row closes it (and does not open the session).
      if (this.open === g.row) {
        this.settle(g.row, 0, 0);
        this.swallowUntil = performance.now() + CLICK_SWALLOW_MS;
      }
      return;
    }
    this.swallowUntil = performance.now() + CLICK_SWALLOW_MS;
    const row = g.row;
    // Leftwards is positive here; the finger's x falls as the row opens.
    const velocity = -g.tracker.velocity(e.timeStamp);
    const target = releaseTarget({ offset: row.offset.x, velocity, width: row.width, committed: row.committed });
    if (target === "delete") this.remove(row, velocity);
    else this.settle(row, target === "open" ? openOffset(row.actions.length, row.width) : 0, velocity);
  };

  private onCancel = (e: PointerEvent): void => {
    const g = this.gesture;
    if (!g || e.pointerId !== g.pointerId) return;
    this.gesture = null;
    if (g.dir !== "x") return;
    // The browser took the gesture: settle where it was, but never delete on it.
    const row = g.row;
    row.committed = false;
    const target = releaseTarget({ offset: row.offset.x, velocity: 0, width: row.width, committed: false });
    this.settle(row, target === "open" ? openOffset(row.actions.length, row.width) : 0, 0);
  };

  private onClick = (e: MouseEvent): void => {
    const target = e.target as Element | null;
    const action = target?.closest<HTMLElement>("[data-swipe-action]");
    if (action) {
      e.preventDefault();
      e.stopPropagation();
      const li = action.closest<HTMLElement>("li[data-swipe-id]");
      const row = li ? this.rowFor(li) : null;
      if (!row) return;
      if (action.dataset.swipeAction === "delete") {
        this.remove(row, 0);
      } else {
        this.settle(row, 0, 0);
        this.cb.onRename(row.id);
      }
      return;
    }
    if (performance.now() < this.swallowUntil && !target?.closest("[data-swipe-more]")) {
      this.swallowUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  private onScroll = (): void => {
    if (this.open && !this.gesture) this.settle(this.open, 0, 0);
  };

  private onDocDown = (e: PointerEvent): void => {
    if (!this.open) return;
    if (this.root.contains(e.target as Node)) return;
    this.settle(this.open, 0, 0);
  };

  private onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || !this.open) return;
    const row = this.open;
    e.stopPropagation();
    this.settle(row, 0, 0);
    row.surface.focus();
  };

  private onHide = (): void => this.flushLeaving();
  private onVisibility = (): void => {
    if (document.visibilityState === "hidden") this.flushLeaving();
  };

  private flushLeaving(): void {
    for (const row of this.leaving.values()) this.cb.onDelete(row.id, true);
    this.leaving.clear();
  }

  // -------------------------------------------------------------------------
  // Motion
  // -------------------------------------------------------------------------

  private rowFor(li: HTMLElement): Row | null {
    const id = li.dataset.swipeId;
    if (!id) return null;
    const known = this.rows.get(li);
    if (known && known.id === id) return known;
    const surface = li.querySelector<HTMLElement>(".swipe-surface");
    const actions = [...li.querySelectorAll<HTMLElement>("[data-swipe-action]")];
    if (!surface || actions.length === 0) return null;
    const row: Row = {
      id,
      li,
      surface,
      actions,
      labels: actions.map((a) => a.querySelector<HTMLElement>(".swipe-action-label") ?? a),
      width: li.getBoundingClientRect().width,
      offset: { x: 0, v: 0 },
      commit: { x: 0, v: 0 },
      committed: false,
      raf: null,
      target: 0,
      onSettle: null,
    };
    this.rows.set(li, row);
    return row;
  }

  /** Enter or leave the "will delete" state, with a tick on the way in. */
  private updateCommit(row: Row): void {
    const next = isCommitted(row.offset.x, row.width, row.committed);
    if (next === row.committed) return;
    row.committed = next;
    if (next) {
      row.li.dataset.swipeCommitted = "";
      navigator.vibrate?.(10);
    } else {
      delete row.li.dataset.swipeCommitted;
    }
  }

  /** Spring the row to `offset` (0 = closed), starting at `velocity` px/s leftwards. */
  private settle(row: Row, offset: number, velocity: number, onSettle: (() => void) | null = null): void {
    if (offset === 0 || this.open !== row) row.committed = false;
    if (!row.committed) delete row.li.dataset.swipeCommitted;
    const opening = offset > 0;
    this.setOpen(row, opening);
    row.target = offset;
    row.offset = { x: row.offset.x, v: velocity };
    row.onSettle = onSettle;
    if (reducedMotion()) {
      row.offset = { x: offset, v: 0 };
      row.commit = { x: row.committed ? 1 : 0, v: 0 };
      this.finish(row);
      return;
    }
    row.li.dataset.swipeLive = "";
    this.animate(row);
  }

  private setOpen(row: Row, open: boolean): void {
    if (open) {
      if (this.open !== row) {
        this.open = row;
        row.li.dataset.swipeOpen = "";
        this.cb.onOpenChange(row.id);
      }
    } else if (this.open === row) {
      this.open = null;
      delete row.li.dataset.swipeOpen;
      this.cb.onOpenChange(null);
    }
  }

  private animate(row: Row): void {
    if (row.raf !== null) return;
    let last = performance.now();
    const frame = (now: number) => {
      row.raf = null;
      const dt = Math.min(0.064, Math.max(0, (now - last) / 1000));
      last = now;
      const dragging = this.gesture?.row === row && this.gesture.dir === "x";
      if (!dragging) row.offset = springStep(row.offset, row.target, dt, ROW_SPRING);
      const commitTarget = row.committed ? 1 : 0;
      row.commit = springStep(row.commit, commitTarget, dt, COMMIT_SPRING);
      this.render(row);
      const offsetDone = dragging || springSettled(row.offset, row.target) || this.passedExit(row);
      const commitDone = springSettled(row.commit, commitTarget, 0.01);
      if (offsetDone && commitDone) {
        if (!dragging) this.finish(row);
        else row.commit = { x: commitTarget, v: 0 };
        return;
      }
      row.raf = requestAnimationFrame(frame);
    };
    row.raf = requestAnimationFrame(frame);
  }

  /** A row leaving for good is done once it is off the edge; no need to wait for it to rest. */
  private passedExit(row: Row): boolean {
    return this.leaving.has(row.id) && row.offset.x >= row.target - 1;
  }

  private stop(row: Row): void {
    if (row.raf !== null) cancelAnimationFrame(row.raf);
    row.raf = null;
    row.onSettle = null;
  }

  private finish(row: Row): void {
    const done = row.onSettle;
    this.stop(row);
    if (!this.leaving.has(row.id)) row.offset = { x: row.target, v: 0 };
    row.commit = { x: row.committed ? 1 : 0, v: 0 };
    this.render(row);
    if (row.target === 0 && !this.leaving.has(row.id)) delete row.li.dataset.swipeLive;
    done?.();
  }

  /** Delete: the row slides off to the left, then folds away and the rows below close up. */
  private remove(row: Row, velocity: number): void {
    if (this.leaving.has(row.id)) return;
    this.leaving.set(row.id, row);
    this.setOpen(row, false);
    row.committed = true;
    row.li.dataset.swipeCommitted = "";
    row.li.dataset.swipeLive = "";
    const fold = () => {
      const li = row.li;
      const done = () => {
        if (!this.leaving.delete(row.id)) return;
        this.cb.onDelete(row.id, false);
      };
      if (reducedMotion()) {
        li.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, easing: "ease-out", fill: "forwards" }).onfinish =
          done;
        return;
      }
      const h = li.getBoundingClientRect().height;
      // The rows below slide up over nothing: what is left of this one is cut off as it folds.
      li.style.overflow = "hidden";
      li.animate(
        [
          { height: `${h}px`, marginBottom: "0px", opacity: 1 },
          { height: "0px", marginBottom: "-2px", opacity: 0 },
        ],
        { duration: COLLAPSE_MS, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" },
      ).onfinish = done;
    };
    // Off past the far edge, so nothing of the row is left showing.
    const exit = row.width + 24;
    if (reducedMotion()) {
      row.offset = { x: exit, v: 0 };
      row.commit = { x: 1, v: 0 };
      this.render(row);
      fold();
      return;
    }
    row.target = exit;
    row.offset = { x: row.offset.x, v: Math.max(velocity, 900) };
    row.onSettle = fold;
    this.animate(row);
  }

  // -------------------------------------------------------------------------
  // Paint: transform and opacity only
  // -------------------------------------------------------------------------

  private render(row: Row): void {
    const off = row.offset.x;
    row.surface.style.transform = off === 0 ? "" : `translate3d(${(-off).toFixed(2)}px, 0, 0)`;
    const n = row.actions.length;
    const commit = Math.max(0, Math.min(1, row.commit.x));
    const edges = actionEdges(off, n, commit);
    for (let i = 0; i < n; i++) {
      const edge = edges[i]!;
      row.actions[i]!.style.transform = edge <= 0 ? "" : `translate3d(${(-edge).toFixed(2)}px, 0, 0)`;
      // The part of this action not covered by the one after it.
      const visible = i < n - 1 ? edge - edges[i + 1]! : edge;
      const centred = Math.max(0, (visible - ACTION_WIDTH) / 2);
      const isLast = i === n - 1;
      // Delete's label rides the row's edge once committed (where the finger is).
      const x = isLast ? centred * (1 - commit) : centred;
      const fade = Math.max(0, Math.min(1, (visible - 22) / 34));
      const label = row.labels[i]!;
      label.style.transform = x === 0 ? "" : `translate3d(${x.toFixed(2)}px, 0, 0)`;
      label.style.opacity = isLast ? String(Math.max(fade, commit)) : String(fade);
    }
  }
}
