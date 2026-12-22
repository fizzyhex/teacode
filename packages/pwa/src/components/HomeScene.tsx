import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { greetingFor, greetingText } from "../lib/greeting.ts";
import { DOT, NATURAL_SKYLINE, drawScene, shadeOver, wordsAt, type DrawnScene } from "../lib/scene.ts";
import { minute, scene } from "../state/theme.ts";

/** Bare ground between the skyline and the composer. */
const GROUND = 12;
/** Where the skyline is with no composer to stand under it, as a share of the pane's height. */
const OPEN_SKYLINE = 0.74;
/** With less sky than this (the keyboard is up on a small phone) the greeting makes way. */
const LEAST_SKY = 150;
/** Between a resize and drawing the scene again for the new size; the old one is enlarged meanwhile. */
const REDRAW_AFTER_MS = 180;
/** How long a scene takes to appear over the one before it, and all of it to go (styles.css). */
const SHOT_IN_MS = 1400;
const LEAVE_MS = 540;

interface Shot {
  drawn: DrawnScene;
  el: HTMLDivElement;
  /** The page's colour from the land's lower edge down, where the back would show under raised land. */
  floor: HTMLDivElement;
  /** The pane it was drawn for. */
  width: number;
  height: number;
}

/**
 * A new session's backdrop: the landscape of the hour, the time and a greeting. It fills the pane
 * behind everything else, and its land stands on the composer: as that grows, or the keyboard
 * lifts it, the land rises with it. While a message is being written a shade comes up behind the
 * composer, taller for a longer draft. It all fades once the conversation starts.
 */
export function HomeScene({ on, sessionId, hint }: { on: boolean; sessionId: string; hint?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const wordsRef = useRef<HTMLDivElement | null>(null);
  const shadeRef = useRef<HTMLDivElement | null>(null);
  const shots = useRef<Shot[]>([]);
  /** Kept a moment longer than `on`, to fade. */
  const [present, setPresent] = useState(on);
  const [arrived, setArrived] = useState(false);
  const now = scene.value;

  useEffect(() => {
    if (on) {
      setPresent(true);
      const frame = requestAnimationFrame(() => setArrived(true));
      return () => cancelAnimationFrame(frame);
    }
    setArrived(false);
    const timer = setTimeout(() => setPresent(false), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [on]);

  useLayoutEffect(() => {
    const layer = ref.current;
    const pane = layer?.parentElement;
    if (!present || !layer || !pane) return;
    let gone = false;
    let redraw: ReturnType<typeof setTimeout> | undefined;
    let asked = "";

    const measure = () => {
      const box = pane.getBoundingClientRect();
      const dock = pane.querySelector<HTMLElement>(":scope > .session-dock");
      const header = pane.querySelector<HTMLElement>(":scope > .session-header");
      const composer = dock?.querySelector<HTMLElement>(".composer-wrap");
      return {
        width: Math.round(box.width),
        height: Math.round(box.height),
        skyline: dock ? Math.round(dock.getBoundingClientRect().top - box.top) - GROUND : Math.round(box.height * OPEN_SKYLINE),
        top: header ? header.getBoundingClientRect().bottom - box.top : 0,
        composer: composer?.offsetHeight ?? 0,
        words: composer?.clientWidth ?? Math.min(box.width, 640),
      };
    };

    const arrange = () => {
      const m = measure();
      for (const { drawn, floor, width, height } of shots.current) {
        // One drawn for a smaller pane covers this one meanwhile.
        const k = Math.max(1, m.width / width, m.height / height);
        const x = Math.round((m.width - width * k) / 2);
        const put = (el: HTMLCanvasElement, y: number) => {
          el.style.transform = `translate(${x}px, ${Math.round(y)}px)${k > 1 ? ` scale(${k})` : ""}`;
        };
        // Both stand on the pane's bottom, so the keyboard lifts the whole picture.
        put(drawn.back, m.height - height * k);
        const land = m.skyline - drawn.skyline * k;
        put(drawn.land, land);
        floor.style.top = `${Math.floor(land + drawn.land.height * DOT * k) - 1}px`;
      }
      const sky = m.skyline - m.top;
      const shade = shadeRef.current;
      if (shade) {
        const { above, below } = shadeOver(m.composer, sky);
        shade.style.transform = `translateY(${m.skyline - above}px) scaleY(${(above + below) / 100})`;
      }
      const words = wordsRef.current;
      if (words) {
        words.style.transform = `translateY(${Math.round(m.top + sky * wordsAt(now, m.width, m.height))}px) translateY(-50%)`;
        words.classList.toggle("is-crowded", sky < LEAST_SKY);
      }
    };

    const draw = async () => {
      const m = measure();
      if (m.width < 2 || m.height < 2) return;
      const key = `${now} ${m.width} ${m.height}`;
      if (key === asked) return;
      asked = key;
      try {
        // As tall as puts the land's own skyline where the composer wants it; what's below the pane is cut off.
        const tall = Math.max(m.height, Math.round(m.skyline / NATURAL_SKYLINE[now]));
        const drawn = await drawScene(now, m.width, tall, m.words);
        if (gone || asked !== key) return;
        const el = document.createElement("div");
        el.className = "home-shot";
        for (const canvas of [drawn.back, drawn.land]) {
          canvas.style.width = `${canvas.width * DOT}px`;
          canvas.style.height = `${canvas.height * DOT}px`;
          el.append(canvas);
        }
        const floor = document.createElement("div");
        floor.className = "home-floor";
        el.append(floor);
        const before = shots.current;
        // The same scene for another size takes over quickly.
        if (before.at(-1)?.drawn.scene === now) el.classList.add("is-redrawn");
        layer.querySelector(".home-shots")?.append(el);
        shots.current = [...before, { drawn, el, floor, width: m.width, height: m.height }];
        arrange();
        setTimeout(() => {
          for (const s of before) s.el.remove();
          shots.current = shots.current.filter((s) => !before.includes(s));
        }, SHOT_IN_MS);
      } catch {
        // Offline before this scene was ever fetched: the page stays dark, the greeting shows.
        if (asked === key) asked = "";
      }
    };

    const last = shots.current.at(-1);
    const observer = new ResizeObserver(() => {
      arrange();
      const m = measure();
      const shown = shots.current.at(-1);
      // The keyboard only takes away height: nothing to draw for that.
      if (shown && m.width === shown.width && m.height <= shown.height) return;
      clearTimeout(redraw);
      redraw = setTimeout(draw, shown ? REDRAW_AFTER_MS : 0);
    });
    observer.observe(pane);
    const dock = pane.querySelector<HTMLElement>(":scope > .session-dock");
    if (dock) observer.observe(dock);
    arrange();
    if (!last || last.drawn.scene !== now) void draw();
    return () => {
      gone = true;
      clearTimeout(redraw);
      observer.disconnect();
    };
    // Going from no session to a new one brings a composer to stand on.
  }, [present, now, Boolean(hint)]);

  useEffect(() => {
    if (present) return;
    for (const s of shots.current) s.el.remove();
    shots.current = [];
  }, [present]);

  if (!present) return null;
  const at = new Date(minute.value * 60_000);
  const text = greetingText(greetingFor(sessionId), now);
  return (
    <div ref={ref} class={arrived ? "home-scene is-on" : "home-scene"}>
      <div class="home-shots" aria-hidden="true" />
      <div ref={shadeRef} class="home-shade" aria-hidden="true" />
      <div ref={wordsRef} class="home-words">
        <div class="home-words-inner" key={`${sessionId} ${text}`}>
          <p class="home-clock">
            <span>{at.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}</span>
            <time>{at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time>
          </p>
          <p class="home-greeting">{text}</p>
          {hint && <p class="home-hint">{hint}</p>}
        </div>
      </div>
    </div>
  );
}
