"""Oil painting: the cup of tea as a thick impasto painting whose paint spews
out past the subject onto transparency.

    python scripts/icon/style_oil.py OUT_DIR [variant ...]   (review renders)

In the picker (via build_icons.py, see renders()):
- "shape" is the painting itself, free-standing on transparency;
- "detailed" is the same painting on a primed-canvas tile, cropped closer so the
  spew runs off the canvas's edge;
- 64px and under, both use a separate small painting: the sun, the cup and the
  saucer in a few broad loaded strokes, no spew, trimmed to fill the icon
  (spatter is noise at those sizes). There is no "simple" form.

How it paints:
- A flat, shaded reference of the usual composition (cup, saucer, handle, tea
  bag, steam, the sun behind) and a stroke-direction field that follows each
  form: round the sun, along the cup's flutes, round the saucer and the rim.
- Brush strokes, coarse to fine and back to front, each traced along the field
  from a seed and stopped at its region's edge. A stroke is a bundle of
  bristles: each carries its own shade, runs dry at its own point (dry-brush
  streaks at the tail) and leaves its own groove. The brush picks up the wet
  paint under it, so colours mix towards a stroke's edges and its tail.
- Every stroke also lays down thickness: grooves across, ridges where paint is
  pushed to the sides, a heap where the loaded brush lands. The height map is
  lit (diffuse, a glossy specular, crevice shadow) for the impasto.
- Then the spew: strokes flung outward from the sun's rim and the saucer, flicks
  off the steam, runs of thinned paint dripping off the saucer, and splatter;
  thinner and drier the further they go. Alpha is the paint itself, so the
  edges are ragged and fade into the transparent background. No tile.

Seeded, so a render is repeatable. Needs Pillow and numpy.
"""
import math
import os
import sys

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import icon_lib  # noqa: E402
from icon_lib import (BOT, BRX, CUP, CX, D, HANDLE_HOLE, HANDLE_OUT, INNER, LEAF, RIM, SAUCER_TOP,  # noqa: E402
                      SAUCER_UNDER, SAUCER_UNDER2, STRING, TAG, TEA, TOP, TRX, TRY, Masks, ell, hexrgb, value_noise)
from style_riso import STEAM, STEAM_SMALL  # noqa: E402

VARIANTS = {
    # The riso palette: hunter green, orange, cream.
    "green-orange": dict(
        title="Green + orange",
        green=("#86ad8c", "#4c7a5c", "#2f5a41", "#18301f"),    # light, base, shade, deep
        sun=("#ffb27a", "#ff7a3a", "#e8551f", "#b8380f"),
        cream=("#fbf6ea", "#efe6d2", "#d6c8a8"),
        tea=("#4a2c18", "#2a170b", "#b8642c"),
        ground="#efe8d8",                                      # the primed canvas (the riso paper)
    ),
    # Alternate: Prussian blue cup before a yellow-ochre sun.
    "prussian-ochre": dict(
        title="Prussian blue + ochre",
        green=("#7d9cc0", "#355d8c", "#1f3c64", "#0f1f38"),
        sun=("#f7d27a", "#e3a93a", "#c58620", "#8f5a12"),
        cream=("#fbf7ee", "#efe8d8", "#cfc4ab"),
        tea=("#3e2614", "#22140a", "#a8692e"),
        ground="#f4f0e6",
    ),
}

RES = 1536                       # painted larger, delivered at 1024
SCALE = 0.78                     # the subject's size, leaving room for the spew
TILE_SCALE = 1.0                 # the subject's size on the canvas tile (the spew runs off it)
SMALL_RES, SMALL_SCALE = 1024, 0.95   # the small painting, trimmed and delivered at 512
SUN_C, SUN_R = (556, 430), 350   # design units, object space
SAUCER_C, SAUCER_R = (512, 752), (360, 90)
HANDLE_C = (262, 532)
LIGHT = np.array([-0.55, -0.62, 0.56], np.float32)   # from the top left


def rgb(h):
    return np.array(hexrgb(h), np.float32) / 255


def lerp(a, b, t):
    return a + (b - a) * t


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


class Canvas:
    def __init__(self, px):
        self.px = px
        self.rgb = np.zeros((px, px, 3), np.float32)
        self.a = np.zeros((px, px), np.float32)
        self.h = np.zeros((px, px), np.float32)


def stroke(cv, pts, width, color, rng, dry=0.35, mix=0.35, thick=1.0, opacity=1.0, blob=0.6, hardness=1.0):
    """One bristle-brush stroke along pts (pixel coords), width in px."""
    pts = np.asarray(pts, np.float32)
    if len(pts) < 2:
        return
    seg = pts[1:] - pts[:-1]
    seglen = np.hypot(seg[:, 0], seg[:, 1])
    keep = seglen > 1e-3
    if not keep.any():
        return
    pts = np.concatenate([pts[:1], pts[1:][keep]])
    seg, seglen = pts[1:] - pts[:-1], seglen[keep]
    cum = np.concatenate([[0], np.cumsum(seglen)]).astype(np.float32)
    L = float(cum[-1])
    pad = width * 0.75 + 2
    x0, y0 = np.floor(pts.min(0) - pad).astype(int)
    x1, y1 = np.ceil(pts.max(0) + pad).astype(int)
    x0, y0, x1, y1 = max(x0, 0), max(y0, 0), min(x1, cv.px), min(y1, cv.px)
    if x1 <= x0 or y1 <= y0:
        return
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    P = np.stack([xx, yy], -1)[..., None, :]                # h,w,1,2
    A = pts[:-1][None, None]                               # 1,1,k,2
    S = seg[None, None]
    t = np.clip(((P - A) * S).sum(-1) / (seglen ** 2), 0, 1)
    Q = A + S * t[..., None]
    d = np.hypot(*(P - Q).transpose(3, 0, 1, 2))
    i = d.argmin(-1)
    take = lambda arr: np.take_along_axis(arr, i[..., None], -1)[..., 0]  # noqa: E731
    dist = take(d)
    tt = take(t)
    cross = (S[..., 0] * (P[..., 1] - A[..., 1]) - S[..., 1] * (P[..., 0] - A[..., 0]))
    sgn = np.sign(take(cross))
    u = cum[i] + tt * seglen[i]
    s = u / max(L, 1)
    v = sgn * dist

    # Half width: a rounded landing, a slight swell, a tapering lift-off.
    land = np.sqrt(np.clip(u / (width * 0.45), 0, 1))
    lift = np.clip((L - u) / (width * 0.9), 0, 1) ** 0.6
    nedge = max(4, int(L / (width * 0.35)))
    edge_noise = np.interp(u, np.linspace(0, L, nedge), rng.random(nedge)).astype(np.float32)
    hw = width / 2 * (0.2 + 0.8 * land) * (0.35 + 0.65 * lift) * (0.88 + 0.2 * edge_noise)
    q = v / np.maximum(hw, 0.5)                             # -1..1 across the brush
    endcap = dist <= hw + 1   # past the ends the nearest point clamps: round caps
    cover = smoothstep(1.05, 0.8 if hardness >= 1 else 0.5, np.abs(q)) * endcap

    # Bristles: load, shade and groove per bristle across the brush.
    nb = int(np.clip(width / 2.2, 6, 40))
    qb = (q + 1) / 2 * (nb - 1)
    load = np.interp(qb, np.arange(nb), rng.random(nb)).astype(np.float32)
    tint = np.interp(qb, np.arange(nb), rng.normal(0, 1, nb)).astype(np.float32)
    groove = 0.5 + 0.5 * np.sin(qb * math.pi * 2 + rng.random() * 6)
    # Dry-brush: each bristle runs out at its own point along the stroke.
    runout = 1 - dry * (s ** 1.6) * 1.6
    paint = smoothstep(-0.02, 0.05, runout - (1 - load) * dry * 1.4)   # oil is opaque: there or not
    a = np.clip(cover * paint * opacity, 0, 1)
    if a.max() <= 0.01:
        return

    sub_rgb = cv.rgb[y0:y1, x0:x1]
    sub_a = cv.a[y0:y1, x0:x1][..., None]
    col = np.asarray(color, np.float32)[None, None] * (1 + 0.07 * tint[..., None])
    col = col + 0.025 * (tint[..., None] * np.array([0.6, -0.2, -0.5], np.float32))
    # Wet-in-wet: the brush picks up what is under it, more at the edges and the tail.
    m = np.clip(mix * (0.35 * np.abs(q) ** 2 + 0.65 * s), 0, 0.85)[..., None] * sub_a
    col = lerp(col, sub_rgb, m)
    a3 = a[..., None]
    cv.rgb[y0:y1, x0:x1] = sub_rgb * (1 - a3) + col * a3
    cv.a[y0:y1, x0:x1] = sub_a[..., 0] + a * (1 - sub_a[..., 0])

    # Thickness: grooves, ridges pushed to the sides, a heap where it landed.
    ridge = np.exp(-((np.abs(q) - 0.86) / 0.13) ** 2)
    heap = blob * np.exp(-(u / (width * 0.7)) ** 2) * (1 - q ** 2)
    hgt = thick * width * 0.05 * (0.55 + 0.25 * groove + 0.2 * load + 0.55 * ridge + heap) * paint
    sub_h = cv.h[y0:y1, x0:x1]
    cv.h[y0:y1, x0:x1] = sub_h * (1 - a * 0.75) + hgt * a


def dab(cv, x, y, r, color, rng, elong=1.0, ang=0.0, thick=1.0):
    """A splatter drop: an elongated bead of paint, domed."""
    pad = r * elong + 2
    x0, y0, x1, y1 = int(max(x - pad, 0)), int(max(y - pad, 0)), int(min(x + pad + 1, cv.px)), int(min(y + pad + 1, cv.px))
    if x1 <= x0 or y1 <= y0:
        return
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    dx, dy = xx - x, yy - y
    ca, sa = math.cos(ang), math.sin(ang)
    pu = (dx * ca + dy * sa) / (r * elong)
    pv = (-dx * sa + dy * ca) / r
    rr = np.sqrt(pu ** 2 + pv ** 2)
    a = smoothstep(1.0, 0.75, rr)
    if a.max() <= 0:
        return
    col = np.asarray(color, np.float32) * (1 + rng.normal(0, 0.04))
    a3 = a[..., None]
    cv.rgb[y0:y1, x0:x1] = cv.rgb[y0:y1, x0:x1] * (1 - a3) + col * a3
    cv.a[y0:y1, x0:x1] = cv.a[y0:y1, x0:x1] + a * (1 - cv.a[y0:y1, x0:x1])
    dome = np.sqrt(np.clip(1 - rr ** 2, 0, 1)) * r * 0.4 * thick
    cv.h[y0:y1, x0:x1] = np.maximum(cv.h[y0:y1, x0:x1] * (1 - a * 0.8), dome * a)


class Scene:
    """The reference: region labels, colours and stroke directions at RES."""

    def __init__(self, v, px=RES, scale=SCALE):
        icon_lib.set_xf(scale)
        M = self.M = Masks(px)
        self.px, self.k = px, M.k
        X, Y = M.grid()
        G, S, C, T = ([rgb(h) for h in v[key]] for key in ("green", "sun", "cream", "tea"))
        self.G, self.S, self.C, self.T = G, S, C, T
        cupm, rim, inner, tea = M.poly(CUP), M.poly(RIM), M.poly(icon_lib.INNER), M.poly(TEA)
        handle = np.clip(M.poly(HANDLE_OUT) - M.poly(HANDLE_HOLE), 0, 1) * (1 - cupm)
        stop = M.poly(SAUCER_TOP)
        saucer = np.clip(stop + M.poly(SAUCER_UNDER) + M.poly(SAUCER_UNDER2), 0, 1)
        sun = M.poly(ell(*SUN_C, SUN_R, SUN_R, 200))
        tag, leaf = M.poly(TAG), M.poly(LEAF)
        steam = np.zeros_like(sun)
        for pts, w, _ in STEAM:
            steam = np.maximum(steam, M.line(pts, w * 1.1, w1=w * 0.3))
        lab = np.zeros((px, px), np.int8)
        for i, m in enumerate([sun, saucer, handle, cupm, rim, inner, tea, tag], 1):
            lab[m > 0.5] = i
        self.lab = lab
        # Where the steam shows: it rises out of the tea, in front of the far rim but
        # behind the front lip (as in style_riso): over the background, the opening
        # and the rim above the cup's centre line.
        objects = np.clip(saucer + handle + cupm + tag, 0, 1)
        above = M.poly([(-D, -D), (2 * D, -D), (2 * D, TOP), (-D, TOP)])
        show = np.clip((1 - objects) + inner + rim * above, 0, 1)
        self.masks = dict(sun=sun, saucer=saucer, stop=stop, handle=handle, cup=cupm, rim=rim, inner=inner,
                          tea=tea, tag=tag, leaf=leaf, steam=steam, show=show)

        n1 = value_noise(px, 90, 7, 3)
        ref = np.zeros((px, px, 3), np.float32)

        def put(mask, col):
            ref[:] = ref * (1 - mask[..., None]) + col * mask[..., None]

        # The sun: lit at the top left, deeper towards the rim and behind the cup.
        dsun = np.hypot(X - SUN_C[0] + 90, Y - SUN_C[1] + 110) / SUN_R
        put(sun, lerp(S[0], S[1], np.clip(dsun * 1.1, 0, 1)[..., None]))
        put(sun * smoothstep(0.75, 1.0, np.hypot(X - SUN_C[0], Y - SUN_C[1]) / SUN_R), S[2])
        # The saucer: cream top, a green cast shadow under the cup, a green rim below.
        put(saucer, lerp(G[2], G[3], smoothstep(700, 830, Y)[..., None]))
        put(stop, lerp(C[0], C[2], np.clip((X - 300) / 520, 0, 1)[..., None]))
        shadow = Masks(px).poly([(x + 40, y + 18) for x, y in CUP]) * stop * (1 - cupm)
        put(shadow * 0.85, G[1])
        put(M.poly(ell(512, 752, 288, 64)) * stop * 0.35, C[2])
        # The handle and the cup: lit from the left, a cream highlight, deep on the right.
        put(handle, lerp(G[0], G[2], np.clip((Y - 440) / 200, 0, 1)[..., None]))
        hx = np.clip((X - (CX - TRX)) / (2 * TRX), 0, 1)
        body = np.where((hx < 0.28)[..., None], lerp(G[0], G[1], (hx / 0.28)[..., None]),
                        lerp(G[1], G[3], np.clip((hx - 0.28) / 0.72, 0, 1)[..., None] ** 1.2))
        put(cupm, body)
        put(cupm * np.exp(-((hx - 0.17) / 0.045) ** 2), C[1])          # the highlight streak
        put(cupm * smoothstep(BOT - 70, BOT + 20, Y) * 0.6, G[3])      # foot in shadow
        put(cupm * smoothstep(0.86, 0.99, hx) * 0.55, S[2])           # the sun's glow on the far side
        put(rim, C[0])
        put(inner, lerp(G[2], G[1], np.clip((X - CX + 100) / 300, 0, 1)[..., None]))
        put(tea * inner, T[0])
        put(tea * inner * np.exp(-(((X - CX - 70) / 60) ** 2 + ((Y - TOP - 14) / 10) ** 2)), T[2])
        put(tag, C[1])
        put(leaf, G[1])
        ref *= (0.94 + 0.12 * n1)[..., None]
        self.ref = ref

        # Stroke directions (unit vectors), per region.
        def norm(dx, dy):
            ln = np.hypot(dx, dy) + 1e-6
            return dx / ln, dy / ln

        ang_noise = (value_noise(px, 140, 9, 2) - 0.5) * 0.9
        DX = np.zeros((px, px), np.float32)
        DY = np.ones((px, px), np.float32)

        def setdir(region, dx, dy):
            dx, dy = norm(dx, dy)
            m = lab == region
            DX[m], DY[m] = dx[m], dy[m]

        setdir(0, -(Y - SUN_C[1]), X - SUN_C[0])                     # outside: round the sun
        setdir(1, -(Y - SUN_C[1]), X - SUN_C[0])
        ex, ey = (X - SAUCER_C[0]) / SAUCER_R[0], (Y - SAUCER_C[1]) / SAUCER_R[1]
        setdir(2, -ey * SAUCER_R[0], ex * SAUCER_R[1])
        setdir(3, -(Y - HANDLE_C[1]), X - HANDLE_C[0])
        half = lerp(TRX, BRX, np.clip((Y - TOP) / (BOT - TOP), 0, 1))
        frac = np.clip((X - CX) / half, -1, 1)
        setdir(4, frac * (BRX - TRX), np.full_like(X, BOT - TOP))      # along the flutes
        rx, ry = (X - CX) / TRX, (Y - TOP) / TRY
        for r in (5, 6, 7):
            setdir(r, -ry * TRX, rx * TRY)
        setdir(8, np.full_like(X, 0.12), np.ones_like(X))
        ca, sa = np.cos(ang_noise), np.sin(ang_noise)
        self.DX, self.DY = DX * ca - DY * sa, DX * sa + DY * ca

    def to_px(self, x, y):
        M = self.M
        return x * M.k + M.ox, y * M.k + M.oy

    def trace(self, x, y, length, step, region=None, sign=1.0, wobble=0.0, rng=None, bleed=0.0):
        pts = [(x, y)]
        pdx = pdy = None
        travelled = 0.0
        while travelled < length:
            ix, iy = int(x), int(y)
            if not (0 <= ix < self.px and 0 <= iy < self.px):
                break
            if region is not None and self.lab[iy, ix] != region and travelled > step and (rng is None or rng.random() > bleed):
                break
            dx, dy = self.DX[iy, ix] * sign, self.DY[iy, ix] * sign
            if pdx is not None and dx * pdx + dy * pdy < 0:
                dx, dy = -dx, -dy
            if wobble and rng is not None:
                a = rng.normal(0, wobble)
                dx, dy = dx * math.cos(a) - dy * math.sin(a), dx * math.sin(a) + dy * math.cos(a)
            if pdx is not None:   # brushes turn smoothly
                dx, dy = 0.6 * dx + 0.4 * pdx, 0.6 * dy + 0.4 * pdy
                ln = math.hypot(dx, dy) or 1
                dx, dy = dx / ln, dy / ln
            x, y = x + dx * step, y + dy * step
            pts.append((x, y))
            pdx, pdy = dx, dy
            travelled += step
        return pts

    def color(self, x, y, rng, jitter=0.05):
        ix, iy = int(np.clip(x, 0, self.px - 1)), int(np.clip(y, 0, self.px - 1))
        return self.ref[iy, ix] * (1 + rng.normal(0, jitter)) + rng.normal(0, jitter * 0.4, 3)


def paint_region(cv, sc, rng, region, mask, layers, extra_mask=None):
    """Coarse-to-fine strokes over one region, seeded on a jittered grid."""
    px = sc.px
    for width_d, spacing, length_d, dry, opacity in layers:
        w = width_d * sc.k
        sp = max(2.0, spacing * w)
        ys, xs = np.mgrid[sp / 2:px:sp, sp / 2:px:sp]
        seeds = np.stack([xs.ravel(), ys.ravel()], 1) + rng.uniform(-sp / 2, sp / 2, (xs.size, 2))
        rng.shuffle(seeds)
        for x, y in seeds:
            ix, iy = int(np.clip(x, 0, px - 1)), int(np.clip(y, 0, px - 1))
            m = mask[iy, ix] if extra_mask is None else mask[iy, ix] * extra_mask[iy, ix]
            if m < 0.5:
                continue
            L = length_d * sc.k * rng.uniform(0.6, 1.3)
            sign = 1.0 if rng.random() < 0.5 else -1.0
            pts = sc.trace(x, y, L, max(1.5, w * 0.35), region=region, sign=sign, wobble=0.06, rng=rng, bleed=0.15)
            if len(pts) < 3:
                pts = sc.trace(x, y, L, max(1.5, w * 0.35), region=region, sign=-sign, wobble=0.06, rng=rng, bleed=0.15)
            if len(pts) < 2:
                continue
            stroke(cv, pts, w * rng.uniform(0.8, 1.15), sc.color(x, y, rng), rng, dry=dry, mix=0.4, opacity=opacity)


def paint(v, seed=11, small=False):
    """The painting. `small` is the master for 64px and under: broad strokes, two
    bold wisps, no spew."""
    rng = np.random.default_rng(seed)
    sc = Scene(v, SMALL_RES, SMALL_SCALE) if small else Scene(v)
    cv = Canvas(sc.px)
    m = sc.masks
    k = sc.k
    G, S, C, T = sc.G, sc.S, sc.C, sc.T

    # ---- the spew behind: paint flung off the sun, before the sun itself ----
    def fling(n, r_in, width, length, dry, swirl_max):
        for _ in range(n):
            th = rng.uniform(0, math.tau)
            r0 = SUN_R * rng.uniform(*r_in)
            x, y = sc.to_px(SUN_C[0] + r0 * math.cos(th), SUN_C[1] + r0 * math.sin(th))
            turn = rng.uniform(-swirl_max, swirl_max)
            dx, dy = math.cos(th + turn), math.sin(th + turn)
            w = rng.uniform(*width) * k
            L = rng.uniform(*length) * k
            step = max(2.0, w * 0.3)
            pts = [(x, y)]
            bend = rng.normal(0, 0.035)
            for _j in range(int(L / step) + 2):
                a = bend + rng.normal(0, 0.03)
                dx, dy = dx * math.cos(a) - dy * math.sin(a), dx * math.sin(a) + dy * math.cos(a)
                x, y = x + dx * step, y + dy * step
                pts.append((x, y))
            col = S[rng.choice(4, p=[0.08, 0.42, 0.35, 0.15])] if rng.random() < 0.9 else (C[1] if rng.random() < 0.6 else G[1])
            stroke(cv, pts, w, col * (1 + rng.normal(0, 0.04)), rng, dry=rng.uniform(*dry), mix=0.3,
                   opacity=rng.uniform(0.8, 1.0), thick=1.0)

    if not small:
        fling(40, (0.7, 0.92), (30, 64), (200, 360), (0.45, 0.8), 0.7)    # broad smears, splitting at the tail
        fling(55, (0.85, 1.0), (5, 14), (60, 200), (0.6, 0.95), 0.5)      # fine flicks

    if small:
        return paint_small(cv, sc, rng)

    # ---- the sun, the saucer, the handle, the cup, back to front ----
    paint_region(cv, sc, rng, 1, m["sun"], [(70, 0.7, 300, 0.25, 1.0), (34, 0.8, 170, 0.4, 0.95), (16, 1.6, 90, 0.55, 0.9)])
    paint_region(cv, sc, rng, 2, m["saucer"], [(40, 0.7, 240, 0.2, 1.0), (18, 0.9, 130, 0.35, 0.95), (9, 1.6, 70, 0.5, 0.9)])
    paint_region(cv, sc, rng, 3, m["handle"], [(30, 0.6, 160, 0.2, 1.0), (13, 0.8, 80, 0.35, 0.95)])
    paint_region(cv, sc, rng, 4, m["cup"], [(46, 0.6, 260, 0.2, 1.0), (22, 0.75, 180, 0.3, 0.95), (10, 1.2, 110, 0.45, 0.9)])
    # The cup's highlight in loaded, fat strokes of near-white.
    for _ in range(9):
        xd = rng.uniform(CX - TRX * 0.72, CX - TRX * 0.52)
        x, y = sc.to_px(xd, TOP + rng.uniform(40, 120))
        pts = sc.trace(x, y, rng.uniform(140, 260) * k, 4, region=4, sign=1.0, wobble=0.04, rng=rng)
        stroke(cv, pts, rng.uniform(10, 20) * k, C[0] * (1 + rng.normal(0, 0.03)), rng, dry=0.5, mix=0.25, thick=1.5, blob=1.0)
    paint_region(cv, sc, rng, 5, m["rim"], [(22, 0.6, 160, 0.15, 1.0), (10, 0.8, 90, 0.3, 1.0)], extra_mask=1 - m["inner"])
    paint_region(cv, sc, rng, 6, m["inner"], [(24, 0.6, 160, 0.2, 1.0), (11, 0.9, 90, 0.3, 0.95)], extra_mask=1 - m["tea"])
    paint_region(cv, sc, rng, 7, m["tea"], [(22, 0.6, 180, 0.15, 1.0), (10, 0.9, 100, 0.25, 0.95)])
    # A rim line, the tag and the leaf, the string.
    rim_px = [sc.to_px(CX + TRX * math.cos(t), TOP + TRY * math.sin(t)) for t in np.linspace(math.pi * 0.98, math.pi * 2.02, 40)]
    stroke(cv, rim_px, 9 * k, C[0], rng, dry=0.3, mix=0.15, thick=1.3)
    rim_px = [sc.to_px(CX + TRX * math.cos(t), TOP + TRY * math.sin(t)) for t in np.linspace(-0.05, math.pi + 0.05, 40)]
    stroke(cv, rim_px, 10 * k, C[0], rng, dry=0.25, mix=0.15, thick=1.3)
    paint_region(cv, sc, rng, 8, m["tag"], [(14, 0.6, 70, 0.15, 1.0)])
    lc = np.mean(icon_lib.LEAF, 0)
    for j in range(3):
        a, b = icon_lib.LEAF[4 + j * 6], icon_lib.LEAF[30 + j * 4]
        stroke(cv, [sc.to_px(*a), sc.to_px(*lc), sc.to_px(*b)], 9 * k, G[1 + j % 2], rng, dry=0.2, mix=0.1, thick=1.2)
    stroke(cv, [sc.to_px(*p) for p in STRING], 6 * k, C[1], rng, dry=0.25, mix=0.1, thick=1.0, blob=0.2)

    # ---- the steam: long loaded strokes up each curve, flicking off the top ----
    def wisps():
        for pts, w, _ in STEAM:
            P = [sc.to_px(*p) for p in pts]
            for j in range(3):
                off = rng.normal(0, w * 0.25 * k, 2)
                Q = [(x + off[0], y + off[1]) for x, y in P]
                t0 = int(rng.uniform(0, 0.15) * len(Q))
                stroke(cv, Q[t0:], w * k * rng.uniform(0.9, 1.5), C[rng.integers(0, 2)] * (1 + rng.normal(0, 0.02)), rng,
                       dry=rng.uniform(0.5, 0.8), mix=0.45, thick=0.7, opacity=rng.uniform(0.82, 0.95), blob=0.3)

    in_front_of_far_rim(cv, m["show"], wisps)

    # ---- the spew in front: the saucer swept outward, drips, splatter ----
    for side in (-1, 1):
        for _ in range(16):
            yd = rng.uniform(724, 800)
            x, y = sc.to_px(SAUCER_C[0] + side * SAUCER_R[0] * rng.uniform(0.7, 0.95), yd)
            L = rng.uniform(80, 260) * k
            w = rng.uniform(8, 26) * k
            slope = rng.uniform(-0.25, 0.4)
            Q = [(x + side * L * t, y + (slope * L * t + 30 * k * t * t)) for t in np.linspace(0, 1, 16)]
            col = sc.color(x - side * 10 * k, y, rng) if rng.random() < 0.7 else S[rng.integers(1, 3)]
            stroke(cv, Q, w, col, rng, dry=rng.uniform(0.6, 0.95), mix=0.35, opacity=rng.uniform(0.8, 1), thick=0.9)
    for _ in range(7):   # runs of thinned paint off the saucer's lip
        xd = rng.uniform(250, 780)
        yd = SAUCER_C[1] + SAUCER_R[1] * math.sqrt(max(0.0, 1 - ((xd - SAUCER_C[0]) / SAUCER_R[0]) ** 2)) + 10
        x, y = sc.to_px(xd, yd - 8)
        L = rng.uniform(40, 170) * k
        w = rng.uniform(7, 16) * k
        Q = [(x + math.sin(t * 3) * 2 * k, y + L * t) for t in np.linspace(0, 1, 14)]
        col = sc.color(x, y - 12 * k, rng) if rng.random() < 0.6 else (S[1] if rng.random() < 0.5 else G[2])
        stroke(cv, Q, w, col, rng, dry=0.05, mix=0.2, thick=0.8, blob=0.1)
        dab(cv, Q[-1][0], Q[-1][1] + w * 0.15, w * 0.62, col, rng, elong=1.15, ang=math.pi / 2, thick=1.1)
    for _ in range(170):   # splatter, cast outward from the subject
        if rng.random() < 0.65:
            th = rng.uniform(0, math.tau)
            ox, oy = SUN_C[0] + SUN_R * math.cos(th), SUN_C[1] + SUN_R * math.sin(th)
            col = S[rng.integers(0, 4)] if rng.random() < 0.9 else C[1]
        else:
            th = rng.uniform(-0.5, 0.7) + (0 if rng.random() < 0.5 else math.pi)
            ox, oy = SAUCER_C[0] + SAUCER_R[0] * math.cos(th), SAUCER_C[1] + SAUCER_R[1] * math.sin(th)
            col = G[rng.integers(1, 4)] if rng.random() < 0.6 else C[1]
        dist = rng.exponential(70) + 20
        x, y = sc.to_px(ox + dist * math.cos(th), oy + dist * math.sin(th))
        ix, iy = int(np.clip(x, 0, sc.px - 1)), int(np.clip(y, 0, sc.px - 1))
        if sc.lab[iy, ix] != 0 and rng.random() < 0.85:
            continue
        r = 0.8 + rng.exponential(2.6) * k
        dab(cv, x, y, r, col, rng, elong=1 + min(1.6, dist / 90), ang=th, thick=0.55)

    return cv, sc



def in_front_of_far_rim(cv, show, paint_steam):
    """Runs paint_steam, keeping only what lands where the steam shows (the tea, the
    far rim, the background), so the front lip stays in front of it."""
    before = cv.rgb.copy(), cv.a.copy(), cv.h.copy()
    paint_steam()
    keep = show[..., None]
    cv.rgb[:] = before[0] + (cv.rgb - before[0]) * keep
    cv.a[:] = before[1] + (cv.a - before[1]) * show
    cv.h[:] = before[2] + (cv.h - before[2]) * show


def paint_small(cv, sc, rng):
    """The small painting: the same scene in a few broad, loaded strokes, so the sun,
    the green cup and the cream saucer and rim still read at 16px."""
    m, k = sc.masks, sc.k
    G, C = sc.G, sc.C
    paint_region(cv, sc, rng, 1, m["sun"], [(120, 0.7, 340, 0.15, 1.0), (60, 0.9, 220, 0.3, 0.95)])
    paint_region(cv, sc, rng, 2, m["saucer"], [(70, 0.7, 280, 0.15, 1.0), (36, 0.9, 160, 0.25, 0.95)])
    paint_region(cv, sc, rng, 3, m["handle"], [(46, 0.6, 180, 0.15, 1.0)])
    paint_region(cv, sc, rng, 4, m["cup"], [(76, 0.6, 300, 0.15, 1.0), (40, 0.8, 200, 0.25, 0.95)])
    for _ in range(4):   # the highlight: a few fat strokes of near-white
        xd = rng.uniform(CX - TRX * 0.7, CX - TRX * 0.55)
        x, y = sc.to_px(xd, TOP + rng.uniform(50, 110))
        pts = sc.trace(x, y, rng.uniform(200, 280) * k, 5, region=4, sign=1.0, wobble=0.03, rng=rng)
        stroke(cv, pts, rng.uniform(24, 32) * k, C[0] * (1 + rng.normal(0, 0.03)), rng, dry=0.3, mix=0.2, thick=1.3, blob=1.0)
    paint_region(cv, sc, rng, 5, m["rim"], [(34, 0.6, 180, 0.1, 1.0)], extra_mask=1 - m["inner"])
    paint_region(cv, sc, rng, 6, m["inner"], [(36, 0.6, 180, 0.15, 1.0)], extra_mask=1 - m["tea"])
    paint_region(cv, sc, rng, 7, m["tea"], [(34, 0.6, 200, 0.1, 1.0)])
    for t0, t1, w in ((math.pi * 0.98, math.pi * 2.02, 20), (-0.05, math.pi + 0.05, 22)):   # a bold cream rim
        rim_px = [sc.to_px(CX + TRX * math.cos(t), TOP + TRY * math.sin(t)) for t in np.linspace(t0, t1, 40)]
        stroke(cv, rim_px, w * k, C[0], rng, dry=0.15, mix=0.1, thick=1.2)
    paint_region(cv, sc, rng, 8, m["tag"], [(26, 0.6, 80, 0.1, 1.0)])
    lc = np.mean(icon_lib.LEAF, 0)
    a, b = icon_lib.LEAF[4], icon_lib.LEAF[30]
    stroke(cv, [sc.to_px(*a), sc.to_px(*lc), sc.to_px(*b)], 18 * k, G[1], rng, dry=0.1, mix=0.1, thick=1.0)
    stroke(cv, [sc.to_px(*p) for p in STRING], 12 * k, C[1], rng, dry=0.1, mix=0.1, thick=0.8, blob=0.2)

    def wisps():
        for pts, w, _ in STEAM_SMALL:
            P = [sc.to_px(*p) for p in pts]
            for _j in range(2):
                off = rng.normal(0, 3 * k, 2)
                Q = [(x + off[0], y + off[1]) for x, y in P]
                stroke(cv, Q, w * 0.5 * k * rng.uniform(0.9, 1.1), C[0] * (1 + rng.normal(0, 0.02)), rng,
                       dry=0.35, mix=0.3, thick=0.7, opacity=0.95, blob=0.3)

    in_front_of_far_rim(cv, m["show"], wisps)
    return cv, sc


def gblur(a, sigma):
    """Gaussian blur of a float array (separable, by kernel)."""
    r = max(1, int(sigma * 3))
    x = np.arange(-r, r + 1, dtype=np.float32)
    g = np.exp(-x ** 2 / (2 * sigma ** 2))
    g /= g.sum()
    p = np.pad(a, r, mode="edge")
    p = sum(g[i] * p[i:i + a.shape[0], :] for i in range(2 * r + 1))
    return sum(g[i] * p[:, i:i + a.shape[1]] for i in range(2 * r + 1))


def light(cv, gloss=0.42):
    """Lights the paint's height map: diffuse, crevice shadow and a glossy specular."""
    h = cv.h
    hs = gblur(h, 0.7)
    gy, gx = np.gradient(hs)
    n = np.stack([-gx * 2.6, -gy * 2.6, np.ones_like(hs)], -1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    L = LIGHT / np.linalg.norm(LIGHT)
    diff = np.clip((n * L).sum(-1), 0, 1)
    flat = float(L[2])
    shade = 0.82 + 0.5 * (diff - flat)
    H = L + np.array([0, 0, 1], np.float32)
    H /= np.linalg.norm(H)
    spec = np.clip((n * H).sum(-1), 0, 1) ** 28 * gloss
    spec *= smoothstep(0.2, 1.2, np.hypot(gx, gy) * 3)   # only on the relief, not flat paint
    blur = gblur(hs, 4)
    occl = np.clip(1 - np.clip(blur - hs, 0, None) * 0.12, 0.7, 1)
    out = cv.rgb * (shade * occl)[..., None] + spec[..., None] * np.array([1.0, 0.97, 0.9], np.float32)
    return np.clip(out, 0, 1)


def render(v, seed=11, small=False):
    """The painting on transparency, RES px (SMALL_RES for `small`)."""
    cv, _ = paint(v, seed, small)
    out = light(cv, gloss=0.3 if small else 0.42)
    a = np.clip(cv.a, 0, 1)
    im = Image.fromarray((out * 255).astype(np.uint8), "RGB").convert("RGBA")
    im.putalpha(Image.fromarray((a * 255).astype(np.uint8)))
    return im


def trim_fit(im, px, fill=0.96):
    """The art trimmed to its paint and centred in a px square, its longer side fill * px."""
    box = im.getchannel("A").point(lambda a: 255 if a > 24 else 0).getbbox()
    art = im.crop(box)
    f = px * fill / max(art.size)
    art = art.resize((max(1, round(art.size[0] * f)), max(1, round(art.size[1] * f))), Image.LANCZOS)
    out = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    out.alpha_composite(art, ((px - art.size[0]) // 2, (px - art.size[1]) // 2))
    return out


def canvas_ground(px, color, weave=True):
    """Primed canvas: the ground colour with a faint linen weave and unevenness."""
    y, x = np.mgrid[0:px, 0:px].astype(np.float32)
    base = rgb(color)
    tone = 1 + 0.025 * (value_noise(px, px / 6, 51, 3) - 0.5)
    if weave:
        period = px / 170
        w = np.sin(x / period * math.pi) ** 2 * 0.5 + np.sin(y / period * math.pi) ** 2 * 0.5
        tone = tone * (1 - 0.035 * w * (0.6 + 0.4 * value_noise(px, 6, 52, 1)))
    out = np.clip(base[None, None] * tone[..., None], 0, 1)
    return Image.fromarray((out * 255).astype(np.uint8), "RGB").convert("RGBA")


def renders(v):
    """{form: (master 1024, small master 512)} for build_icons.py: "shape" on
    transparency, "detailed" on a canvas tile (cut to the squircle)."""
    full = render(v)
    shape = full.resize((1024, 1024), Image.LANCZOS)
    small = trim_fit(render(v, small=True), 512)
    # The tile: closer in on the subject, its centre where the other styles have it.
    side = round(RES * SCALE / TILE_SCALE)
    c = RES / 2
    crop = full.crop((round(c - side / 2), round(c - side / 2), round(c + side / 2), round(c + side / 2)))
    tile = canvas_ground(1024, v["ground"])
    tile.alpha_composite(crop.resize((1024, 1024), Image.LANCZOS))
    small_tile = canvas_ground(512, v["ground"], weave=False)
    small_tile.alpha_composite(trim_fit(small, 512, 0.84))

    def cut(im):
        return icon_lib.apply_alpha(im, icon_lib.squircle_mask(im.size[0]))

    return {"detailed": (cut(tile), cut(small_tile)), "shape": (shape, small)}


def previews(im, path_base):
    px = im.size[0]
    y, x = np.mgrid[0:px, 0:px]
    chk = np.where(((x // 32) + (y // 32)) % 2 == 0, 236, 200).astype(np.uint8)
    backs = {"light": Image.new("RGBA", im.size, "#f3efe6"), "dark": Image.new("RGBA", im.size, "#17191c"),
             "checker": Image.fromarray(np.stack([chk] * 3, -1)).convert("RGBA")}
    for name, b in backs.items():
        b.alpha_composite(im)
        b.convert("RGB").save("%s-on-%s.png" % (path_base, name))


def main():
    out = sys.argv[1]
    names = sys.argv[2:] or list(VARIANTS)
    os.makedirs(out, exist_ok=True)
    for n in names:
        im = render(VARIANTS[n]).resize((1024, 1024), Image.LANCZOS)
        base = os.path.join(out, "oil-%s" % n)
        im.save(base + "-1024.png", optimize=True)
        small = im.resize((256, 256), Image.LANCZOS)
        small.save(base + "-256.png", optimize=True)
        previews(im, base)
        previews(small, base + "-256")
        print("wrote", base, flush=True)


if __name__ == "__main__":
    main()
