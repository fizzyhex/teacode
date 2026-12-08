// The maths behind zooming a mermaid diagram (components/DiagramFrame.tsx).
// Mirrored by the desktop's crates/teacode-ui/src/diagram_zoom.rs: keep them in step.
//
// A diagram sits in a frame. At "fit" (zoom 1) it is drawn at its natural size,
// shrunk to the frame's width and to a sensible height, never stretched. Zoom is
// relative to that fit, so 100% always means "fits". The view's x and y say how
// far the diagram's centre sits from the frame's centre, in pixels.

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
/** One + or - press. */
export const ZOOM_STEP = 1.25;
/** Where a double-click or double-tap goes from fit. */
export const DOUBLE_ZOOM = 2;
/** Room around the diagram inside its frame, per side. */
export const FRAME_PAD = 14;
/** The tallest a diagram is drawn at fit (the frame adds its padding). */
export const FIT_MAX_HEIGHT = 400;

export interface View {
  zoom: number;
  x: number;
  y: number;
}

export const FIT: Readonly<View> = Object.freeze({ zoom: 1, x: 0, y: 0 });

/** How the diagram sits in its frame at fit. */
export interface Layout {
  /** The diagram's size at fit. */
  width: number;
  height: number;
  /** The frame's size. */
  frameWidth: number;
  frameHeight: number;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** Near enough to fit that it should read (and behave) as exactly fit. */
function snapToFit(zoom: number): number {
  return Math.abs(zoom - 1) < 0.02 ? 1 : zoom;
}

/** One step in (+1) or out (-1) from `zoom`, clamped to the allowed range. */
export function stepZoom(zoom: number, dir: 1 | -1): number {
  return snapToFit(clampZoom(zoom * ZOOM_STEP ** dir));
}

/** The factor one wheel event asks for: a mouse notch (100px) is one step, a trackpad's pinch is finer. */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return ZOOM_STEP ** -Math.max(-1.5, Math.min(1.5, px / 100));
}

/** The 25%..400% label. */
export function percent(zoom: number): number {
  return Math.round(zoom * 100);
}

/** The scale (of the natural size) that fits a diagram in a frame `frameWidth` wide. */
export function fitScale(width: number, height: number, frameWidth: number): number {
  if (!(width > 0) || !(height > 0)) return 1;
  const room = Math.max(1, frameWidth - 2 * FRAME_PAD);
  return Math.min(1, room / width, FIT_MAX_HEIGHT / height);
}

export function layoutFor(width: number, height: number, frameWidth: number): Layout {
  const s = fitScale(width, height, frameWidth);
  const w = width * s;
  const h = height * s;
  return { width: w, height: h, frameWidth, frameHeight: Math.ceil(h + 2 * FRAME_PAD) };
}

/** How far the diagram's centre may sit from the frame's centre, on one axis. */
function reach(shown: number, frame: number): number {
  return Math.max(0, (shown + 2 * FRAME_PAD - frame) / 2);
}

function clampAxis(offset: number, shown: number, frame: number): number {
  const r = reach(shown, frame);
  return Math.min(r, Math.max(-r, offset));
}

/** Keeps `view` inside what can be seen: a diagram smaller than its frame stays centred. */
export function clampView(view: View, layout: Layout): View {
  const zoom = clampZoom(view.zoom);
  return {
    zoom,
    x: clampAxis(view.x, layout.width * zoom, layout.frameWidth),
    y: clampAxis(view.y, layout.height * zoom, layout.frameHeight),
  };
}

/** Whether the diagram overflows its frame, so a drag can pan it. */
export function canPan(view: View, layout: Layout): boolean {
  return reach(layout.width * view.zoom, layout.frameWidth) > 0.5 || reach(layout.height * view.zoom, layout.frameHeight) > 0.5;
}

/**
 * `view` at `zoom`, with the point under (px, py) staying put. The point is in
 * pixels from the frame's centre.
 */
export function zoomAbout(view: View, zoom: number, px: number, py: number, layout: Layout): View {
  const next = snapToFit(clampZoom(zoom));
  const k = next / view.zoom;
  return clampView({ zoom: next, x: px - (px - view.x) * k, y: py - (py - view.y) * k }, layout);
}

/** The view a double-click or double-tap at (px, py) goes to: 200% from fit, and back to fit from anywhere else. */
export function toggleZoom(view: View, px: number, py: number, layout: Layout): View {
  return view.zoom === 1 ? zoomAbout(view, DOUBLE_ZOOM, px, py, layout) : { ...FIT };
}

/** Moves the view by (dx, dy) pixels, within bounds. */
export function panBy(view: View, dx: number, dy: number, layout: Layout): View {
  return clampView({ zoom: view.zoom, x: view.x + dx, y: view.y + dy }, layout);
}
