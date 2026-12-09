"""Enamel pin: a die-struck metal outline with raised metal lines dividing flat
hard-enamel fields, a faint dome sheen, sitting on a backing card.

Parts are struck in z-order, back to front: saucer, handle, cup, lip and tea,
string, tag. Each part's field covers the enamel *and* the metal lines of the
parts behind it, then lays its own keyline, so the string and tag sit cleanly
on top of the cup the way a real two-level die would strike them.
"""
import numpy as np

from icon_lib import (CUP, D, HANDLE_HOLE, HANDLE_OUT, INNER, LEAF, RIM, SAUCER_TOP, SAUCER_UNDER, SAUCER_WELL,
                      SHADE_CUT, STEAM, TAG, TEA, Masks, Paint, arc, bez, blur, dilate, hexrgb, shift, value_noise)

# The painted icon lets its tag hang past the cup's edge. A pin can't: the tag
# would land on the die-cut outline and the string would vanish into it. So
# here the string rises out of the tea, crosses the front lip and hangs down
# the cup's face, and the tag lies flat against the cup, inside its outline.
STRING = bez((616, 404), (636, 394), (654, 402), (658, 428), 16) + bez((658, 428), (660, 456), (663, 486), (665, 516), 16)[1:]
_TAG_TOP = (745.2, 520.3)  # top centre of the shared tag, where the staple is


def _hang(pts, scale):
    """The shared tag (or leaf) moved so its top centre meets the string's end, scaled about it."""
    tx, ty = STRING[-1]
    return [(tx + (x - _TAG_TOP[0]) * scale, ty + (y - _TAG_TOP[1]) * scale) for x, y in pts]

VARIANTS = {
    "gold": dict(
        title="Gold + celadon", metal_hi="#f0d78a", metal="#c29a3f", metal_lo="#7a5a1c", cup="#cfe0cc", cup_s="#97b79a",
        rim="#f6f3e8", tea="#4a2b18", tag="#8fe0a3", leaf="#2f6a43", card="#21362b", card2="#1a2b22",
    ),
    "black-nickel": dict(
        title="Black nickel + cream", metal_hi="#8a8a94", metal="#36363c", metal_lo="#141417", cup="#f3eee2", cup_s="#cdc3ad",
        rim="#fffdf6", tea="#6b3b22", tag="#a8ffbb", leaf="#1f5a35", card="#e0ad3c", card2="#c9962c",
    ),
    "silver-cobalt": dict(
        title="Silver + cobalt", metal_hi="#ffffff", metal="#bfc3cb", metal_lo="#737884", cup="#2f5bb0", cup_s="#1f4189",
        rim="#f4f4f6", tea="#5a3020", tag="#ff8a5c", leaf="#7a2a12", card="#eee8dc", card2="#ddd5c4",
    ),
}

HAS_MARK = True


def render(v, small=False, px=2048):
    """The tile, and the free-standing pin on transparency."""
    M = Masks(px)
    k = M.k
    X, Y = M.grid()
    W = 22 if small else 9                     # keyline width
    cupm, rim, inner, tea = M.poly(CUP), M.poly(RIM), M.poly(INNER), M.poly(TEA)
    hole = M.poly(HANDLE_HOLE)
    handle = np.clip(M.poly(HANDLE_OUT) - hole, 0, 1)
    stop = M.poly(SAUCER_TOP)
    saucer = np.clip(stop + M.poly(SAUCER_UNDER), 0, 1)
    tag_pts = _hang(TAG, 1.3 if small else 1.12)
    tag = M.poly(tag_pts)
    leaf_pts = _hang(LEAF, 1.3 if small else 1.12)
    leaf = M.poly(leaf_pts)
    string = M.line(STRING, 26 if small else 11)
    steam = np.maximum.reduce([M.line(s, 44 if small else 30, w1=34 if small else 18) for s in STEAM])

    # The die-cut silhouette, with the handle's hole punched through.
    body = np.clip(saucer + handle + cupm + tag + string, 0, 1)
    pin = np.clip(dilate(body, 34 if small else 22, k) + steam, 0, 1)
    pin = pin * dilate(np.clip(1 - hole, 0, 1), 26 if small else 18, k)

    # Strike the parts back to front.
    E = Paint(px, v["metal"])
    metal = np.zeros((px, px), np.float32)

    def part(region, fields, keylines):
        nonlocal metal
        metal = metal * (1 - region)
        for m, c in fields:
            E.fill(m, c)
        if keylines:
            metal = np.maximum(metal, np.maximum.reduce(keylines))

    part(saucer, [(saucer, v["cup_s"]), (stop, v["cup"])],
         [M.line(SAUCER_TOP, W, closed=True), M.line(arc(512, 760, 352, 88, 0, 180), W)]
         + ([] if small else [M.line(SAUCER_WELL, 6, closed=True) * stop]))
    part(handle, [(handle, v["cup"])], [M.line(HANDLE_OUT, W, closed=True), M.line(HANDLE_HOLE, W, closed=True)])
    face = np.clip(cupm - rim, 0, 1)
    part(cupm, [(face, v["cup"]), (face * M.poly(SHADE_CUT), v["cup_s"])],
         [M.line(CUP, W, closed=True)] + ([] if small else [M.line(SHADE_CUT[:-2], 7) * face]))
    part(rim, [(rim, v["rim"]), (inner, v["rim"]), (tea * inner, v["tea"])],
         [M.line(RIM, W, closed=True), M.line(INNER, W * 0.8, closed=True)]
         + ([] if small else [M.line(TEA, 6, closed=True) * inner]))
    # The string is a raised wire of plain metal, over the lip and down the cup.
    metal = np.maximum(metal, string)
    part(tag, [(tag, v["tag"]), (leaf, v["leaf"])], [M.line(tag_pts, W, closed=True), M.line(leaf_pts, W * 0.6, closed=True)])

    # Anything inside the silhouette but outside every part (the steam, gaps the
    # die fills) is metal too.
    metal = np.clip(np.maximum(metal, pin * (1 - body)), 0, 1) * pin
    enamel_area = np.clip(pin - metal, 0, 1)

    # Metal: a bevel from the gradient of the blurred metal, lit from the upper left.
    gy, gx = np.gradient(blur(metal, 3, k))
    bevel = np.clip(-(gx + gy) * 18 / k, -1, 1)[..., None]
    base, hi, lo = (np.array(hexrgb(v[c]), np.float32) / 255 for c in ("metal", "metal_hi", "metal_lo"))
    sweep = np.clip((X + Y) / (2 * D), 0, 1)[..., None] * 0.35
    mcol = base * (1 - sweep) + lo * sweep
    mcol = np.where(bevel > 0, mcol * (1 - bevel) + hi * bevel, mcol * (1 + bevel) + lo * (-bevel))
    # Enamel: shaded where it meets the metal walls, with a faint dome sheen.
    en = E.a * (1 - 0.18 * blur(metal, 6, k)[..., None])
    if not small:
        en = en + (np.exp(-(((X - Y) + 220) / 110) ** 2) * 0.10 * enamel_area)[..., None]
    comp = mcol * metal[..., None] + en * (1 - metal[..., None])

    # The backing card and the pin's drop shadow.
    P = Paint(px, v["card"])
    if not small:
        P.shade(0.94 + 0.1 * value_noise(px, 4, 61, 1))
    P.fill(np.clip(Y / D, 0, 1) * 0.5, v["card2"])
    sh = shift(blur(pin, 10, k), 8, 16, k)
    P.fill(sh * (1 - pin), "#000000", 0.45)
    P.a = P.a * (1 - pin[..., None]) + comp * pin[..., None]
    alpha = np.clip(pin + sh * 0.45 * (1 - pin), 0, 1)
    Q = Paint(px, "#000000")
    Q.a = comp * pin[..., None] / np.maximum(alpha[..., None], 1e-3)
    return P.image(), Q.image(alpha)
