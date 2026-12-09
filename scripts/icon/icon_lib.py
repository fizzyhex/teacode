"""Shared geometry and raster helpers for the app icon styles (riso, glaze, enamel).

Every style draws the same cup, saucer, handle, string and tag, taken from
make_icon.py, in 1024 design units. Masks are numpy float arrays in 0..1.
"""
import math

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

import make_icon as mi

D = 1024
bez, closed_beziers, arc, wavy, rotate = mi.bez, mi.closed_beziers, mi.arc, mi.wavy, mi.rotate
CX, TOP, BOT, TRX, TRY, BRX, BRY = mi.CX, mi.TOP, mi.BOT, mi.TRX, mi.TRY, mi.BRX, mi.BRY


def ell(cx, cy, rx, ry, n=120):
    return arc(cx, cy, rx, ry, 0, 360, n)[:-1]


# ---- the shapes ----
SAUCER_TOP = ell(512, 744, 360, 90)
SAUCER_UNDER = ell(512, 760, 352, 88)
SAUCER_UNDER2 = ell(512, 768, 340, 80)
SAUCER_WELL = ell(512, 752, 288, 64)
HANDLE_OUT = closed_beziers([
    ((318, 444), (274, 424), (210, 424), (182, 464)),
    ((182, 464), (156, 502), (170, 562), (212, 602)),
    ((212, 602), (246, 634), (288, 646), (344, 634)),
    ((344, 634), (336, 570), (326, 506), (318, 444)),
])
HANDLE_HOLE = closed_beziers([
    ((312, 480), (282, 462), (238, 464), (222, 492)),
    ((222, 492), (208, 518), (222, 558), (254, 582)),
    ((254, 582), (278, 600), (304, 608), (332, 604)),
    ((332, 604), (324, 562), (318, 520), (312, 480)),
])
CUP = arc(CX, TOP, TRX, TRY, 180, 360) + mi.RIGHT_SIDE + arc(CX, BOT, BRX, BRY, 0, 180) + mi.LEFT_SIDE[::-1]
RIM = ell(CX, TOP, TRX, TRY)
INNER = ell(CX, TOP + 2, 194, 42)
TEA = ell(CX, TOP + 20, 182, 34)
STRING = bez((620, 404), (652, 384), (690, 388), (702, 418), 20) + bez((702, 418), (716, 452), (726, 486), (734, 520), 20)[1:]
TAG_C = (740, 563)
TAG = rotate([(700, 520), (780, 520), (780, 606), (700, 606)], TAG_C, -7)
LEAF = rotate(bez((716, 586), (720, 548), (750, 532), (766, 534), 24)
              + bez((766, 534), (764, 562), (744, 588), (716, 586), 24), TAG_C, -7)
LEAF_VEIN = rotate(bez((720, 584), (734, 566), (748, 552), (760, 540), 16), TAG_C, -7)
STEAM = [bez((466, 336), (430, 290), (500, 250), (462, 188)), bez((560, 330), (596, 286), (532, 246), (574, 178))]
# Where the glaze stops above the unglazed foot, with drips.
FOOT_EDGE = []
for _i in range(61):
    _th = math.radians(_i * 3)
    _x = CX + (BRX + 4) * math.cos(_th)
    _drip = sum(16 * math.exp(-((math.degrees(_th) - d) / w) ** 2) for d, w in ((48, 5), (101, 4), (139, 6)))
    FOOT_EDGE.append((_x, BOT + BRY * math.sin(_th) - 30 + 3 * math.sin(_x / 11) + _drip))
LIGHT_CUT = [(250, 380)] + wavy((392, 420), (396, 760), 16, 3) + [(250, 780)]
SHADE_CUT = wavy((606, 420), (590, 770), 18, 4) + [(800, 780), (800, 380)]
DEEP_CUT = wavy((690, 420), (654, 770), 10, 6) + [(800, 780), (800, 380)]


def hexrgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def stroke_pts(pts, w0, w1=None):
    """Polygon outlining a tapered stroke along pts (w0 may also be a width per point)."""
    w1 = w0 if w1 is None else w1
    per_point = isinstance(w0, (list, tuple))
    left, right = [], []
    for i, (x, y) in enumerate(pts):
        a = pts[max(i - 1, 0)]
        b = pts[min(i + 1, len(pts) - 1)]
        dx, dy = b[0] - a[0], b[1] - a[1]
        ln = math.hypot(dx, dy) or 1
        w = (w0[i] if per_point else w0 + (w1 - w0) * i / max(1, len(pts) - 1)) / 2
        left.append((x - dy / ln * w, y + dx / ln * w))
        right.append((x + dy / ln * w, y - dx / ln * w))
    return left + right[::-1]


# The cup group is scaled about the composition centre so it fills the tile
# (build_icons.py sets the scale per size class).
XF = dict(S=1.0, cf=(512.0, 514.0), ct=(512.0, 512.0))


def set_xf(S):
    XF["S"] = S


class Masks:
    """Float masks at px resolution from design-unit shapes, in object space
    (scaled by XF); .raw draws in plain tile space."""

    def __init__(self, px, raw=False):
        self.px = px
        self.S = 1.0 if raw else XF["S"]
        cf, ct = XF["cf"], XF["ct"]
        self.k = px / D * self.S
        self.ox = 0.0 if raw else (ct[0] - cf[0] * self.S) * px / D
        self.oy = 0.0 if raw else (ct[1] - cf[1] * self.S) * px / D
        self._raw = None

    @property
    def raw(self):
        if self.S == 1.0:
            return self
        if self._raw is None:
            self._raw = Masks(self.px, raw=True)
        return self._raw

    def _xy(self, pts):
        return [(x * self.k + self.ox, y * self.k + self.oy) for x, y in pts]

    def poly(self, pts):
        m = Image.new("L", (self.px, self.px), 0)
        ImageDraw.Draw(m).polygon(self._xy(pts), fill=255)
        return np.asarray(m, np.float32) / 255

    def line(self, pts, w, closed=False, w1=None):
        """A stroked polyline w design units wide (tapering to w1, or a width per
        point when w is a list), round ends."""
        if closed:
            pts = list(pts) + [pts[0]]
        m = Image.new("L", (self.px, self.px), 0)
        d = ImageDraw.Draw(m)
        if isinstance(w, (list, tuple)):
            d.polygon(self._xy(stroke_pts(pts, w)), fill=255)
            for (x, y), ww in ((pts[0], w[0]), (pts[-1], w[-1])):
                (x, y), r = self._xy([(x, y)])[0], ww * self.k / 2
                d.ellipse((x - r, y - r, x + r, y + r), fill=255)
        elif w1 is not None:
            d.polygon(self._xy(stroke_pts(pts, w, w1)), fill=255)
        else:
            sc = self._xy(pts)
            ww = max(1, int(round(w * self.k)))
            d.line(sc, fill=255, width=ww, joint="curve")
            r = ww / 2
            for x, y in (sc[0], sc[-1]):
                d.ellipse((x - r, y - r, x + r, y + r), fill=255)
        return np.asarray(m, np.float32) / 255

    def grid(self):
        y, x = np.mgrid[0:self.px, 0:self.px].astype(np.float32)
        return (x - self.ox) / self.k, (y - self.oy) / self.k


def blur(m, r_design, k):
    im = Image.fromarray((np.clip(m, 0, 1) * 255).astype(np.uint8))
    return np.asarray(im.filter(ImageFilter.GaussianBlur(r_design * k)), np.float32) / 255


def dilate(m, r_design, k):
    """Approximate dilation: blur, then threshold low."""
    return np.clip((blur(m, r_design * 0.6, k) - 0.02) * 40, 0, 1)


def erode(m, r_design, k):
    return 1 - dilate(1 - m, r_design, k)


def shift(m, dx, dy, k):
    return np.roll(np.roll(m, int(round(dy * k)), 0), int(round(dx * k)), 1)


def value_noise(px, cell, seed, octaves=3):
    """Smooth fractal noise in 0..1 (seeded, so renders are repeatable)."""
    rng = np.random.default_rng(seed)
    out = np.zeros((px, px), np.float32)
    amp, tot = 1.0, 0.0
    for _ in range(octaves):
        n = max(2, int(px / cell) + 2)
        g = rng.random((n, n)).astype(np.float32)
        im = Image.fromarray((g * 255).astype(np.uint8)).resize((px, px), Image.BICUBIC)
        out += amp * np.asarray(im, np.float32) / 255
        tot += amp
        amp *= 0.5
        cell /= 2
    return out / tot


def rgbf(color):
    return np.array(hexrgb(color), np.float32) / 255 if isinstance(color, str) else np.asarray(color, np.float32)


class Paint:
    """An RGB float canvas you lay colours onto through masks."""

    def __init__(self, px, color):
        self.px = px
        self.a = np.empty((px, px, 3), np.float32)
        self.a[:] = rgbf(color)

    def fill(self, mask, color, alpha=1.0):
        m = (np.clip(mask, 0, 1) * alpha)[..., None]
        self.a = self.a * (1 - m) + rgbf(color) * m

    def shade(self, factor):
        self.a = self.a * (factor[..., None] if factor.ndim == 2 else factor)

    def image(self, alpha=None):
        im = Image.fromarray((np.clip(self.a, 0, 1) * 255).astype(np.uint8), "RGB").convert("RGBA")
        if alpha is not None:
            im.putalpha(Image.fromarray((np.clip(alpha, 0, 1) * 255).astype(np.uint8)))
        return im


def squircle_mask(px, n=5.0):
    """The tile's outline: a superellipse filling the square, antialiased."""
    y, x = np.mgrid[0:px, 0:px].astype(np.float32)
    r = px / 2
    s = np.abs((x + 0.5 - r) / r) ** n + np.abs((y + 0.5 - r) / r) ** n
    return np.clip((1 - s) * px / 12, 0, 1)


def apply_alpha(img, mask):
    a = np.asarray(img.getchannel("A"), np.float32) / 255 * mask
    out = img.copy()
    out.putalpha(Image.fromarray((a * 255).astype(np.uint8)))
    return out
