"""Risograph: two spot inks, halftone tones, an overprint for a third colour,
misregistration and uneven ink coverage on cream stock."""
import math

import numpy as np

from icon_lib import (BOT, BRX, BRY, CUP, CX, D, DEEP_CUT, FOOT_EDGE, HANDLE_HOLE, HANDLE_OUT, INNER, LEAF,
                      LIGHT_CUT, RIM, SAUCER_TOP, SAUCER_UNDER, SAUCER_UNDER2, SAUCER_WELL, SHADE_CUT, STRING,
                      TAG, TEA, TOP, TRX, TRY, Masks, Paint, bez, ell, hexrgb, shift, value_noise)

VARIANTS = {
    "teal-pink": dict(title="Teal + pink", paper="#f3eee2", a="#00838a", b="#ff48b0"),
    "blue-yellow": dict(title="Blue + yellow", paper="#f4f0e6", a="#3d5588", b="#ffe800"),
    "green-orange": dict(title="Green + orange", paper="#efe8d8", a="#407060", b="#ff6c2f"),
}

HAS_MARK = False

def spline(*pts, n=24):
    """A Catmull-Rom curve through pts (ends held), n points per span."""
    P = [pts[0]] + list(pts) + [pts[-1]]
    out = []
    for i in range(1, len(P) - 2):
        p0, p1, p2, p3 = (np.array(q, np.float32) for q in P[i - 1:i + 3])
        for j in range(n):
            t = j / n
            c = 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t
                       + (-p0 + 3 * p1 - 3 * p2 + p3) * t ** 3)
            out.append((float(c[0]), float(c[1])))
    out.append(tuple(pts[-1]))
    return out


# The steam: three wavy S-curves of different weights rising off the tea, thin
# where they leave it, fullest a third of the way up, tapering to a point; the
# left one breaks. (points, widest width, [(t0, t1) pieces]) in design units.
STEAM = [
    (spline((468, 404), (462, 350), (444, 312), (470, 274), (446, 236), (462, 196)), 22, [(0.0, 0.56), (0.66, 1.0)]),
    (spline((516, 410), (522, 352), (496, 306), (536, 258), (500, 208), (532, 152)), 32, [(0.0, 1.0)]),
    (spline((574, 402), (584, 344), (606, 304), (578, 264), (604, 222), (588, 190)), 20, [(0.0, 1.0)]),
]
# The small master (64px and under, rendered at 512px): two bold wisps, unbroken,
# with a gentler wave.
STEAM_SMALL = [
    (spline((476, 408), (470, 356), (452, 304), (482, 252), (458, 180)), 70, [(0.0, 1.0)]),
    (spline((566, 404), (572, 350), (592, 298), (562, 246), (586, 174)), 70, [(0.0, 1.0)]),
]


def steam_profile(t):
    """Width along a wisp: thin off the tea, fullest a third of the way up, then a point."""
    return np.where(t < 0.32, 0.15 + 0.85 * np.sin(t / 0.32 * math.pi / 2),
                    1 - 0.95 * (np.clip(t - 0.32, 0, None) / 0.68) ** 1.15)


def steam_mask(M, tiny):
    out = np.zeros((M.px, M.px), np.float32)
    for pts, w, pieces in (STEAM_SMALL if tiny else STEAM):
        n = len(pts) - 1
        for t0, t1 in pieces:
            i0, i1 = int(round(t0 * n)), int(round(t1 * n))
            seg = pts[i0:i1 + 1]
            ws = w * steam_profile(np.linspace(t0, t1, len(seg)))
            # A broken piece starts with a soft round end, not a blunt cut.
            if t0 > 0:
                ws = ws * np.clip(np.linspace(0, 1, len(seg)) * 4 + 0.35, 0, 1)
            out = np.maximum(out, M.line(seg, list(ws)))
    return out


def halftone(X, Y, tone, angle, cell):
    a = math.radians(angle)
    u = (X * math.cos(a) + Y * math.sin(a)) / cell * math.tau
    v = (-X * math.sin(a) + Y * math.cos(a)) / cell * math.tau
    d = (np.cos(u) + np.cos(v)) / 2
    out = np.clip((d - (1 - 2 * np.clip(tone, 0, 1))) * 3 + 0.5, 0, 1)  # soft dot edge
    out = np.where(tone > 0.93, 1.0, out)
    return out * (tone > 0.02)


def render(v, small=False, px=2048, mark=False):
    """The tile. `small` drops halftone and texture for tiny sizes. The picker has
    no free-standing riso form, so this returns (tile, None); `mark=True` instead
    returns the free-standing mark (see render_mark) as the tile, RGBA."""
    M = Masks(px)
    k = M.k
    X, Y = M.grid()
    A = np.zeros((px, px), np.float32)   # ink A coverage
    B = np.zeros((px, px), np.float32)   # ink B coverage

    cupm, rim, inner, tea = M.poly(CUP), M.poly(RIM), M.poly(INNER), M.poly(TEA)
    handle_out = M.poly(HANDLE_OUT)
    handle = np.clip(handle_out - M.poly(HANDLE_HOLE), 0, 1) * (1 - cupm)
    stop, sunder = M.poly(SAUCER_TOP), np.clip(M.poly(SAUCER_UNDER) + M.poly(SAUCER_UNDER2), 0, 1)
    saucer = np.clip(stop + sunder, 0, 1)
    face = np.clip(cupm - rim, 0, 1)
    tag = M.poly(TAG)
    leaf = M.poly(LEAF)
    objects = np.clip(saucer + handle + cupm + tag, 0, 1)

    def put(L, mask, tone):
        return L * (1 - mask) + tone * mask

    # Ink B: the disc behind, knocked out by the objects and the steam.
    disc = M.raw.poly(ell(566, 420, 410, 410, 200))
    table = M.poly([(0, 648), (D, 648), (D, D), (0, D)])
    if mark:
        disc = disc * (1 - table)   # the sun sets behind the table's edge
    B = put(B, disc, 0.95)
    tiny = small and px <= 512   # the small master, not the Simple form at full size
    steam = steam_mask(M, tiny)
    B = B * (1 - steam) * (1 - objects)
    # Ink A: the table and the objects' tones.
    A = put(A, table * (1 - objects), 0.0 if mark else 0.35)
    if not small and not mark:
        for xb in (40, 330, 694, 984):   # plank seams
            A = np.maximum(A, M.line([(512 + (xb - 512) * 0.82, 648), (xb, D)], 5) * table * (1 - objects) * 0.9)
    A = put(A, sunder * (1 - stop), 0.75)
    A = put(A, stop, 0.18)
    A = put(A, M.poly(SAUCER_WELL) * stop, 0.32)
    A = put(A, shift(cupm, 34, 14, k) * stop * (1 - cupm), 0.55)   # the cup's cast shadow
    A = put(A, handle, 0.25)
    A = put(A, handle * shift(1 - handle_out, 6, 10, k), 0.0)
    A = put(A, handle * shift(handle_out, 0, -12, k) * (1 - handle_out)
            + handle * M.poly([(150, 560), (360, 560), (360, 700), (150, 700)]), 0.6)
    A = put(A, face, 0.3)
    A = put(A, face * M.poly(LIGHT_CUT), 0.0)
    A = put(A, face * M.poly(SHADE_CUT), 0.62)
    A = put(A, face * M.poly(DEEP_CUT), 0.85)
    A = put(A, face * M.poly(FOOT_EDGE + [(300, 820), (720, 820)]), 0.95)
    if not small:
        # Fluting as solid ink lines over the tone.
        for i in range(14):
            th = math.radians(14 + i * (152 / 13))
            pt = (CX + TRX * math.cos(th), TOP + TRY * math.sin(th) + 20)
            pb = (CX + BRX * math.cos(th), BOT + BRY * math.sin(th) - 40)
            A = np.maximum(A, M.line([pt, pb], 3.5 + 4 * math.sin(th)) * face * 0.96)
    # The steam's shadow: the same wisps printed solid in ink A, set down and
    # to the left, so each cream wisp has a dark (A over B) edge on one side.
    sx, sy = (-20, 14) if tiny else (-11, 8) if small else (-9, 7)
    A = put(A, rim, 0.0)
    A = put(A, inner, 0.5)
    A = put(A, tea * inner, 0.98)
    B = put(B, tea * inner, 0.98)        # the overprint: a third colour
    # The string knocks out to paper through both inks; the tag is paper with
    # an ink A keyline and leaf.
    ko = M.line(STRING, 18 if small else 7)
    A, B = A * (1 - ko), B * (1 - ko)
    A = put(A, tag, 0.0)
    B = B * (1 - tag)
    A = np.maximum(A, M.line(TAG, 18 if small else 7, closed=True) * 0.98)
    A = put(A, leaf, 0.98)
    A = np.maximum(A, M.line(RIM, 14 if small else 5, closed=True) * 0.98)   # the rim's key line
    # The steam rises out of the tea, in front of the back of the rim but behind
    # the front lip: it shows over the background, the opening and the far rim.
    above = M.poly([(0, 0), (D, 0), (D, TOP), (0, TOP)])
    show = np.clip((1 - objects) + inner + rim * above, 0, 1)
    A = np.maximum(A, shift(steam, sx, sy, k) * (1 - steam) * show * 0.98)
    st = steam * show
    A, B = A * (1 - st), B * (1 - st)

    if small:
        B = shift(B, 3, -2, k)
        disc = shift(disc, 3, -2, k)
    else:
        A = halftone(X, Y, A, 15, 11)
        B = halftone(X, Y, B, 75, 11)
        # Uneven drum coverage and paper tooth, then the second drum slips.
        tooth = value_noise(px, 2.5, 43, 1)
        A = A * (0.82 + 0.18 * value_noise(px, 220, 41, 3)) * (tooth > 0.12) * 0.96
        B = B * (0.85 + 0.15 * value_noise(px, 260, 42, 3)) * (tooth > 0.1)
        B = shift(B, 7, -5, k)
        disc = shift(disc, 7, -5, k)
    paper = np.array(hexrgb(v["paper"]), np.float32) / 255
    ia = np.array(hexrgb(v["a"]), np.float32) / 255
    ib = np.array(hexrgb(v["b"]), np.float32) / 255
    out = paper[None, None, :] * (1 - A[..., None] * (1 - ia)) * (1 - B[..., None] * (1 - ib))
    if not small:
        out *= (0.97 + 0.05 * value_noise(px, 4, 44, 1))[..., None]   # paper fibre
    P = Paint(px, v["paper"])
    P.a = out
    if mark:
        return P.image(alpha=np.maximum(disc, objects)), None
    return P.image(), None


def render_mark(v, px=1024):
    """The free-standing mark: the cup on its saucer in front of the sun, which sets
    behind the table's edge; no tile, no table, on transparency, trimmed and
    centred with a little margin."""
    from PIL import Image
    im, _ = render(v, px=2 * px, mark=True)
    box = im.getchannel("A").point(lambda a: 255 if a > 8 else 0).getbbox()
    art = im.crop(box)
    side = max(art.size)
    scale = px * 0.94 / side
    art = art.resize((max(1, round(art.size[0] * scale)), max(1, round(art.size[1] * scale))), Image.LANCZOS)
    out = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    out.paste(art, ((px - art.size[0]) // 2, (px - art.size[1]) // 2))
    return out
