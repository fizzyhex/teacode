"""Risograph: two spot inks, halftone tones, an overprint for a third colour,
misregistration and uneven ink coverage on cream stock."""
import math

import numpy as np

from icon_lib import (BOT, BRX, BRY, CUP, CX, D, DEEP_CUT, FOOT_EDGE, HANDLE_HOLE, HANDLE_OUT, INNER, LEAF,
                      LIGHT_CUT, RIM, SAUCER_TOP, SAUCER_UNDER, SAUCER_UNDER2, SAUCER_WELL, SHADE_CUT, STEAM, STRING,
                      TAG, TEA, TOP, TRX, TRY, Masks, Paint, ell, hexrgb, shift, value_noise)

VARIANTS = {
    "teal-pink": dict(title="Teal + pink", paper="#f3eee2", a="#00838a", b="#ff48b0"),
    "blue-yellow": dict(title="Blue + yellow", paper="#f4f0e6", a="#3d5588", b="#ffe800"),
    "green-orange": dict(title="Green + orange", paper="#efe8d8", a="#407060", b="#ff6c2f"),
}

HAS_MARK = False


def halftone(X, Y, tone, angle, cell):
    a = math.radians(angle)
    u = (X * math.cos(a) + Y * math.sin(a)) / cell * math.tau
    v = (-X * math.sin(a) + Y * math.cos(a)) / cell * math.tau
    d = (np.cos(u) + np.cos(v)) / 2
    out = np.clip((d - (1 - 2 * np.clip(tone, 0, 1))) * 3 + 0.5, 0, 1)  # soft dot edge
    out = np.where(tone > 0.93, 1.0, out)
    return out * (tone > 0.02)


def render(v, small=False, px=2048):
    """The tile (no free-standing mark). `small` drops halftone and texture for tiny sizes."""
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
    B = put(B, M.raw.poly(ell(566, 420, 410, 410, 200)), 0.95)
    for s in STEAM:
        B = B * (1 - (M.line(s, 30, w1=14) if small else M.line(s, 16, w1=3)))
    B = B * (1 - objects)
    # Ink A: the table and the objects' tones.
    table = M.poly([(0, 648), (D, 648), (D, D), (0, D)])
    A = put(A, table * (1 - objects), 0.35)
    if not small:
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

    if small:
        B = shift(B, 3, -2, k)
    else:
        A = halftone(X, Y, A, 15, 11)
        B = halftone(X, Y, B, 75, 11)
        # Uneven drum coverage and paper tooth, then the second drum slips.
        tooth = value_noise(px, 2.5, 43, 1)
        A = A * (0.82 + 0.18 * value_noise(px, 220, 41, 3)) * (tooth > 0.12) * 0.96
        B = B * (0.85 + 0.15 * value_noise(px, 260, 42, 3)) * (tooth > 0.1)
        B = shift(B, 7, -5, k)
    paper = np.array(hexrgb(v["paper"]), np.float32) / 255
    ia = np.array(hexrgb(v["a"]), np.float32) / 255
    ib = np.array(hexrgb(v["b"]), np.float32) / 255
    out = paper[None, None, :] * (1 - A[..., None] * (1 - ia)) * (1 - B[..., None] * (1 - ib))
    if not small:
        out *= (0.97 + 0.05 * value_noise(px, 4, 44, 1))[..., None]   # paper fibre
    P = Paint(px, v["paper"])
    P.a = out
    return P.image(), None
