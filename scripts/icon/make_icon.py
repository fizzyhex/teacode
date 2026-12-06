"""Draws the teacode app icon: a speckled, fluted stoneware cup of tea on a
saucer, a teabag tag hanging over the rim, in flat cel tones with
hand-cut shadows and a little glaze and wood texture.

Needs only Pillow. Run from anywhere:

    python scripts/icon/make_icon.py

Writes assets/icon/:
    teacode-icon.png         1024px, dark tile (default)
    teacode-icon-light.png   1024px, light tile
    teacode-mark.png         1024px, the cup alone on transparency
    teacode-icon-<n>.png     dark tile at 16..512px (small sizes drop texture)
    teacode.ico              Windows icon, 16..256px
"""

import math
import os
import random

from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = os.path.normpath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT = os.path.join(ROOT, "assets", "icon")
D = 1024  # design units

# Glaze: a pale celadon, nudged toward the app's leaf accent (#a8ffbb).
GLAZE = dict(spec="#f6faf2", light="#e4ecdf", base="#cbd8c7", shade="#a3b2a1", deep="#7f8f80")
LIP = "#eef3e9"
IRON = "#4b3a2d"          # speckles and the glaze's iron edge
CLAY = dict(light="#c9a27a", base="#ad845d", shade="#8a6546")
TEA = dict(base="#3a2414", shade="#24160c", gleam="#8a5a33", inside="#8e9c8d", inside_lit="#b9c6b5")
LEAF = dict(light="#c8f7d2", base="#8fe0a3", shade="#5fae75", mark="#3c7a4e")
STRING = "#eadfc6"

THEMES = {
    "dark": dict(wall_top="#1d2721", wall_bot="#111813", glow="#34463a",
                 wood="#3a2a1e", wood_near="#271b13", grain_dark="#1f150e", grain_light="#4f3a29",
                 steam=(255, 255, 255, 46)),
    "light": dict(wall_top="#f1ebe0", wall_bot="#e1d8c8", glow="#fffaf0",
                  wood="#b8916a", wood_near="#9a7552", grain_dark="#7d5c3f", grain_light="#cfa983",
                  steam=(120, 140, 125, 60)),
}


def rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def mix_hex(a, b, t):
    """Colour a moved toward b by t, as a hex string."""
    ca, cb = rgb(a), rgb(b)
    return "#%02x%02x%02x" % tuple(round(x + (y - x) * t) for x, y in zip(ca, cb))


class Canvas:
    def __init__(self, px):
        self.px = px
        self.k = px / D
        self.img = Image.new("RGBA", (px, px), (0, 0, 0, 0))

    # --- masks (design units in, canvas pixels out) ---
    def blank(self):
        return Image.new("L", (self.px, self.px), 0)

    def poly(self, pts, value=255):
        m = self.blank()
        ImageDraw.Draw(m).polygon([(x * self.k, y * self.k) for x, y in pts], fill=value)
        return m

    def ellipse(self, cx, cy, rx, ry, value=255):
        m = self.blank()
        k = self.k
        ImageDraw.Draw(m).ellipse(((cx - rx) * k, (cy - ry) * k, (cx + rx) * k, (cy + ry) * k), fill=value)
        return m

    def paint(self, mask, color, alpha=1.0):
        if alpha < 1:
            mask = mask.point(lambda v: int(v * alpha))
        c = rgb(color) + (255,) if isinstance(color, str) else color
        if len(c) == 4 and c[3] < 255:
            mask = mask.point(lambda v, a=c[3]: v * a // 255)
            c = c[:3] + (255,)
        self.img.paste(c, (0, 0), mask)


def mul(*ms):
    out = ms[0]
    for m in ms[1:]:
        out = ImageChops.multiply(out, m)
    return out


def sub(a, b):
    return ImageChops.subtract(a, b)


def add(*ms):
    out = ms[0]
    for m in ms[1:]:
        out = ImageChops.lighter(out, m)
    return out


# --- geometry ---
def arc(cx, cy, rx, ry, a0, a1, n=72):
    return [(cx + rx * math.cos(math.radians(a0 + (a1 - a0) * i / n)),
             cy + ry * math.sin(math.radians(a0 + (a1 - a0) * i / n))) for i in range(n + 1)]


def bez(p0, p1, p2, p3, n=40):
    pts = []
    for i in range(n + 1):
        t = i / n
        u = 1 - t
        pts.append((u ** 3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t ** 3 * p3[0],
                    u ** 3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t ** 3 * p3[1]))
    return pts


def closed_beziers(segments, n=44):
    """Concatenate a closed loop of cubic Bezier segments [(p0, p1, p2, p3), ...]."""
    pts = []
    for i, (p0, p1, p2, p3) in enumerate(segments):
        seg = bez(p0, p1, p2, p3, n)
        pts.extend(seg if i == 0 else seg[1:])
    return pts


def wavy(p0, p1, amp, seed, n=48):
    """A hand-cut line: p0 to p1 with a few overlapping wobbles across it."""
    (x0, y0), (x1, y1) = p0, p1
    dx, dy = x1 - x0, y1 - y0
    ln = math.hypot(dx, dy)
    nx, ny = -dy / ln, dx / ln
    r = random.Random(seed)
    waves = [(r.uniform(1.2, 3.4), r.uniform(0, math.tau), r.uniform(0.4, 1.0)) for _ in range(3)]
    pts = []
    for i in range(n + 1):
        t = i / n
        o = amp * sum(a * math.sin(f * math.tau * t + ph) for f, ph, a in waves) / 2.0
        o *= math.sin(math.pi * t) ** 0.35  # pinned at the ends
        pts.append((x0 + dx * t + nx * o, y0 + dy * t + ny * o))
    return pts


def stroke(c, pts, w0, w1):
    """A tapered brush stroke along pts, from width w0 to w1."""
    left, right = [], []
    for i, (x, y) in enumerate(pts):
        a = pts[max(i - 1, 0)]
        b = pts[min(i + 1, len(pts) - 1)]
        dx, dy = b[0] - a[0], b[1] - a[1]
        ln = math.hypot(dx, dy) or 1
        w = (w0 + (w1 - w0) * i / (len(pts) - 1)) / 2
        left.append((x - dy / ln * w, y + dx / ln * w))
        right.append((x + dy / ln * w, y - dx / ln * w))
    return c.poly(left + right[::-1])


# Cup: rim ellipse (512,392) 214x50, foot ellipse (512,716) 160x36.
CX, TOP, BOT = 512, 392, 716
TRX, TRY, BRX, BRY = 214, 50, 160, 36
LEFT_SIDE = bez((298, 392), (295, 505), (322, 645), (352, 716))
RIGHT_SIDE = [(2 * CX - x, y) for x, y in LEFT_SIDE]


def side_x(y, right):
    """The cup's edge at height y."""
    pts = RIGHT_SIDE if right else LEFT_SIDE
    return min(pts, key=lambda p: abs(p[1] - y))[0]


def draw_background(c, t, detail):
    k = c.k
    tile = c.blank()
    ImageDraw.Draw(tile).rounded_rectangle((0, 0, c.px - 1, c.px - 1), radius=int(228 * k), fill=255)

    # The wall: a soft vertical gradient with a glow behind the cup.
    bg = Image.new("RGBA", (c.px, c.px))
    top, bot = rgb(t["wall_top"]), rgb(t["wall_bot"])
    grad = Image.linear_gradient("L").resize((c.px, c.px))
    bg.paste(Image.composite(Image.new("RGBA", (c.px, c.px), bot + (255,)),
                             Image.new("RGBA", (c.px, c.px), top + (255,)), grad))
    c.img.paste(bg, (0, 0), tile)
    glow = c.ellipse(430, 380, 380, 330).filter(ImageFilter.GaussianBlur(140 * k))
    c.paint(mul(glow, tile), t["glow"], 0.55)

    # The table: planks running away from us.
    horizon = 648
    table = mul(c.poly([(0, horizon), (D, horizon), (D, D), (0, D)]), tile)
    c.paint(table, t["wood"])
    near = mul(c.poly([(0, horizon), (D, horizon), (D, D), (0, D)]),
               Image.linear_gradient("L").resize((c.px, c.px)).point(lambda v: max(0, v - 160) * 2))
    c.paint(mul(near, tile), t["wood_near"])
    vp = (512, -900)
    if detail:
        r = random.Random(11)
        grain = [c.blank(), c.blank()]  # dark, light
        for _ in range(70):
            xb = r.uniform(-300, 1324)
            y0 = r.uniform(horizon, D)
            y1 = min(D, y0 + r.uniform(60, 260))
            f0 = (y0 - vp[1]) / (D - vp[1])
            f1 = (y1 - vp[1]) / (D - vp[1])
            p0 = (vp[0] + (xb - vp[0]) * f0, y0)
            p1 = (vp[0] + (xb - vp[0]) * f1, y1)
            i = 0 if r.random() < 0.6 else 1
            grain[i] = add(grain[i], stroke(c, wavy(p0, p1, 3, r.random(), 24), 0.6, r.uniform(1.5, 3.5)))
        c.paint(mul(grain[0], table), t["grain_dark"], 0.55)
        c.paint(mul(grain[1], table), t["grain_light"], 0.35)
    seams = c.blank()
    for xb in (40, 330, 694, 984):
        f = (horizon - vp[1]) / (D - vp[1])
        seams = add(seams, stroke(c, [(vp[0] + (xb - vp[0]) * f, horizon), (xb, D)], 1.5, 5))
    c.paint(mul(seams, table), t["grain_dark"], 0.9)
    # The table's back edge catches a sliver of light.
    c.paint(mul(c.poly([(0, horizon - 3), (D, horizon - 3), (D, horizon + 2), (0, horizon + 2)]), tile),
            t["grain_light"], 0.6)
    return tile


def draw_cup(c, detail, steam_color):
    r = random.Random(5)

    # --- saucer, sitting on the table ---
    # Light comes from the upper left, so shadows fall down and to the right,
    # each one starting where its object touches what is under it.
    c.paint(c.ellipse(520, 770, 380, 100).filter(ImageFilter.GaussianBlur(12 * c.k)), "#000000", 0.35)
    c.paint(add(c.ellipse(538, 774, 352, 88), c.ellipse(538, 782, 340, 80)), "#000000", 0.4)
    under = c.ellipse(512, 760, 352, 88)
    top = c.ellipse(512, 744, 360, 90)
    well = c.ellipse(512, 752, 288, 64)
    c.paint(add(under, c.ellipse(512, 768, 340, 80)), GLAZE["deep"])
    c.paint(top, GLAZE["base"])
    c.paint(sub(top, c.ellipse(520, 752, 356, 88)), GLAZE["spec"])           # lit far rim
    c.paint(sub(top, c.ellipse(500, 738, 356, 88)), GLAZE["shade"])          # near rim turning away
    c.paint(well, GLAZE["shade"], 0.55)
    c.paint(sub(well, c.ellipse(506, 746, 286, 64)), GLAZE["light"])         # far slope of the well
    ring = sub(top, well)
    if detail:
        flutes = c.blank()
        for i in range(48):
            a = math.radians(i * 7.5 + 3)
            p0 = (512 + 292 * math.cos(a), 752 + 66 * math.sin(a))
            p1 = (512 + 352 * math.cos(a + 0.05), 744 + 86 * math.sin(a + 0.05))
            flutes = add(flutes, stroke(c, [p0, p1], 1.2, 4.5))
        c.paint(mul(flutes, ring), GLAZE["deep"], 0.35)
    # The cup's shadow, swept from its foot down and to the right, plus a tight
    # dark ring where the foot meets the saucer.
    cast = c.blank()
    for i in range(9):
        cast = add(cast, c.ellipse(CX + 62 * i / 8, BOT + 2 + 12 * i / 8, BRX, BRY))
    cast = mul(cast, top)
    c.paint(cast, GLAZE["deep"], 0.55)
    c.paint(mul(c.ellipse(CX + 4, BOT + 4, BRX + 10, BRY + 6), top), "#000000", 0.22)

    # --- handle (behind the cup) ---
    # A hand-pulled stoneware ear-handle: arches gently off the upper wall into
    # a fuller shoulder, swells widest above mid-height, and tapers as it sweeps
    # inward to tuck cleanly into the cup's lower wall.
    outer = c.poly(closed_beziers([
        ((318, 444), (274, 424), (210, 424), (182, 464)),
        ((182, 464), (156, 502), (170, 562), (212, 602)),
        ((212, 602), (246, 634), (288, 646), (344, 634)),
        ((344, 634), (336, 570), (326, 506), (318, 444)),
    ]))
    hole = c.poly(closed_beziers([
        ((312, 480), (282, 462), (238, 464), (222, 492)),
        ((222, 492), (208, 518), (222, 558), (254, 582)),
        ((254, 582), (278, 600), (304, 608), (332, 604)),
        ((332, 604), (324, 562), (318, 520), (312, 480)),
    ]))
    floor = c.poly(closed_beziers([  # where the face turns into the hole
        ((314, 474), (278, 454), (228, 456), (210, 488)),
        ((210, 488), (194, 518), (210, 564), (246, 591)),
        ((246, 591), (272, 610), (302, 616), (335, 610)),
        ((335, 610), (326, 564), (320, 518), (314, 474)),
    ]))
    loop = sub(outer, hole)
    inner_wall = sub(floor, hole)
    hface = sub(loop, inner_wall)
    c.paint(loop, GLAZE["base"])
    # Upper shoulder & crest lit plane (light from upper-left).
    c.paint(mul(hface, sub(outer, ImageChops.offset(outer, int(5 * c.k), int(12 * c.k)))), GLAZE["light"])
    c.paint(mul(hface, c.poly([(140, 400), (340, 400)] + wavy((340, 505), (140, 535), 6, 21))), GLAZE["light"], 0.4)
    # The inner wall faces away from the light; its lower end catches a little bounce light.
    c.paint(inner_wall, GLAZE["shade"])
    c.paint(mul(inner_wall, c.poly([(150, 380), (360, 380)] + wavy((360, 508), (150, 498), 6, 13))), GLAZE["deep"])
    c.paint(mul(inner_wall, c.poly(wavy((150, 576), (360, 588), 6, 14) + [(360, 700), (150, 700)])), GLAZE["light"], 0.8)
    # The face rolls away from the light along its lower outer sweep and underside tuck.
    c.paint(mul(hface, sub(outer, ImageChops.offset(outer, int(9 * c.k), int(-11 * c.k))),
                c.poly(wavy((150, 490), (345, 646), 7, 15) + [(150, 700)])), GLAZE["shade"])
    c.paint(mul(hface, sub(outer, ImageChops.offset(outer, int(4 * c.k), int(-16 * c.k))),
                c.poly([(180, 592), (350, 592), (350, 680), (180, 680)])), GLAZE["deep"], 0.65)
    # Glazed specular ridge hugging the upper-left crest.
    c.paint(mul(hface, stroke(c, bez((284, 443), (238, 432), (192, 446), (179, 490), 40), 3, 8.0)), GLAZE["spec"], 0.92)
    c.paint(mul(hface, stroke(c, bez((179, 490), (173, 512), (179, 536), (191, 558), 24), 6.5, 1.2)), GLAZE["spec"], 0.72)

    # --- cup ---
    outline = (arc(CX, TOP, TRX, TRY, 180, 360) + RIGHT_SIDE + arc(CX, BOT, BRX, BRY, 0, 180) + LEFT_SIDE[::-1])
    cup = c.poly(outline)
    rim = c.ellipse(CX, TOP, TRX, TRY)
    face = sub(cup, rim)
    c.paint(cup, GLAZE["base"])

    # Flutes: shallow grooves running down the body, foreshortened toward the edges.
    if detail:
        grooves, ridges = c.blank(), c.blank()
        for i in range(30):
            th = math.radians(8 + i * (164 / 29))
            sx = math.sin(th)
            jit = r.uniform(-1.5, 1.5)
            pt = (CX + TRX * math.cos(th) + jit, TOP + TRY * sx + 6)
            pb = (CX + BRX * math.cos(th), BOT + BRY * sx - 20)
            g = stroke(c, wavy(pt, pb, 2.2, r.random(), 24), 2 + 6 * sx, 1.5 + 4 * sx)
            dim = 0.35 + 0.65 * (1 - (math.cos(th) + 1) / 2)  # stronger on the shadow side
            grooves = add(grooves, g.point(lambda v, d=dim: int(v * d)))
            off = math.radians(2.2)
            ptr = (CX + TRX * math.cos(th + off), TOP + TRY * sx + 6)
            pbr = (CX + BRX * math.cos(th + off), BOT + BRY * sx - 20)
            ridges = add(ridges, stroke(c, wavy(ptr, pbr, 2, r.random(), 24), 1 + 3 * sx, 1 + 2 * sx)
                         .point(lambda v, d=dim: int(v * (1.2 - d))))
        c.paint(mul(grooves, face), GLAZE["deep"], 0.45)
        c.paint(mul(ridges, face), GLAZE["spec"], 0.55)

    # Cel light and shadow, cut by hand.
    light = c.poly([(250, 380)] + wavy((392, 420), (396, 760), 16, 3) + [(250, 780)])
    shade = c.poly(wavy((606, 420), (590, 770), 18, 4) + [(800, 780), (800, 380)])
    deep = c.poly(wavy((690, 420), (654, 770), 10, 6) + [(800, 780), (800, 380)])
    c.paint(mul(face, light), GLAZE["light"], 0.85)
    c.paint(mul(face, shade), GLAZE["shade"], 0.9)
    c.paint(mul(face, deep), GLAZE["deep"], 0.9)
    under_lip = arc(CX, TOP, TRX, TRY, 0, 180, 48)
    # The lip throws a ragged shadow just under itself.
    shadow_band = c.poly(under_lip + [(x, y + 22 + 5 * math.sin(x / 23)) for x, y in under_lip[::-1]])
    c.paint(mul(face, shadow_band), GLAZE["shade"], 0.6)
    # The handle's shadow falls on the body just right of where it joins.
    c.paint(mul(face, ImageChops.offset(sub(loop, cup), int(14 * c.k), int(12 * c.k))), GLAZE["shade"], 0.75)
    # Long specular streaks on the lit side.
    c.paint(mul(face, stroke(c, bez((338, 446), (334, 520), (342, 600), (356, 664)), 9, 2)), GLAZE["spec"])
    c.paint(mul(face, stroke(c, bez((366, 452), (364, 500), (366, 540), (370, 566)), 4, 1)), GLAZE["spec"], 0.8)

    # Unglazed clay foot, the glaze running down over it in drips.
    edge = []
    for i in range(61):
        th = math.radians(i * 3)
        x = CX + (BRX + 4) * math.cos(th)
        drip = sum(16 * math.exp(-((math.degrees(th) - d) / w) ** 2) for d, w in ((48, 5), (101, 4), (139, 6)))
        edge.append((x, BOT + BRY * math.sin(th) - 30 + 3 * math.sin(x / 11) + drip))
    foot = mul(face, c.poly(edge + [(300, 820), (720, 820)]))
    c.paint(foot, CLAY["base"])
    c.paint(mul(foot, light), CLAY["light"])
    c.paint(mul(foot, shade), CLAY["shade"])

    # Lip, inside and tea.
    inner = c.ellipse(CX, TOP + 2, 194, 42)
    c.paint(rim, LIP)
    c.paint(sub(rim, c.ellipse(CX - 4, TOP - 2, 212, 49)), GLAZE["shade"], 0.8)   # lip rolling away at the front right
    c.paint(sub(rim, c.ellipse(CX, TOP, 209, 47)), IRON, 0.45)                     # iron showing at the edge
    c.paint(inner, TEA["inside"])
    c.paint(mul(inner, c.poly(wavy((560, 340), (700, 410), 8, 7) + [(720, 340)])), TEA["inside_lit"])
    tea = mul(c.ellipse(CX, TOP + 20, 182, 34), inner)
    c.paint(tea, TEA["base"])
    c.paint(sub(tea, c.ellipse(CX + 4, TOP + 28, 182, 34)), TEA["shade"])
    c.paint(mul(tea, stroke(c, bez((392, 420), (420, 404), (466, 396), (508, 396)), 2, 7)), TEA["gleam"], 0.8)
    c.paint(mul(tea, stroke(c, bez((526, 395), (540, 394), (552, 394), (562, 395)), 4, 1)), TEA["gleam"], 0.6)

    # Speckles in the glaze.
    if detail:
        ceramic = add(face, sub(rim, inner), loop, sub(top, cast))
        specks = c.blank()
        d = ImageDraw.Draw(specks)
        for _ in range(1100):
            x, y = r.uniform(150, 880), r.uniform(330, 860)
            rad = (0.5 + 2.6 * r.random() ** 5) * c.k
            d.ellipse((x * c.k - rad, y * c.k - rad, x * c.k + rad, y * c.k + rad), fill=int(255 * r.uniform(0.45, 0.95)))
        c.paint(mul(specks, sub(ceramic, foot)), IRON)

    # --- teabag string and tag over the right rim ---
    # It rises out of the tea: under the surface it fades into the liquid,
    # just above it it is soaked dark, and a small meniscus rings the entry.
    entry = (620, 404)
    # Below the surface, bent a touch by the water and fading into it.
    sunk = bez((entry[0] - 1, entry[1] + 1.5), (613, 409), (606, 413), (598, 418), 40)
    fade = c.blank()
    for i in range(len(sunk) - 1):
        a = (1 - i / (len(sunk) - 1)) ** 1.6
        fade = add(fade, stroke(c, [sunk[i], sunk[i + 1]], 4.2, 4.2).point(lambda v, a=a: int(v * a)))
    c.paint(mul(fade, tea), mix_hex(TEA["base"], STRING, 0.38))
    string = bez(entry, (652, 384), (690, 388), (702, 418), 20) + bez((702, 418), (716, 452), (726, 486), (734, 520), 20)[1:]
    c.paint(add(stroke(c, string[:5], 3.5, 5), stroke(c, string[4:], 5, 4)), STRING)
    # Soaked with tea where it leaves the surface, drying further up.
    wet = c.blank()
    for i in range(10):
        a = (1 - i / 10) ** 1.3
        wet = add(wet, stroke(c, [string[i], string[i + 1]], 3.5 + 0.4 * min(i, 4), 3.9 + 0.4 * min(i, 4)).point(lambda v, a=a: int(v * a)))
    c.paint(wet, mix_hex(STRING, TEA["gleam"], 0.8))
    # The surface closes over the string, with a faint meniscus round it.
    c.paint(mul(tea, c.ellipse(entry[0] + 0.5, entry[1] + 1.6, 5.5, 2.2)), TEA["base"])
    c.paint(mul(tea, sub(c.ellipse(entry[0], entry[1] + 0.6, 9, 2.8), c.ellipse(entry[0], entry[1] - 0.2, 6.5, 1.8))),
            TEA["gleam"], 0.45)
    c.paint(stroke(c, [(p[0] + 2.5, p[1] + 1) for p in string[18:]], 2, 2), GLAZE["deep"], 0.6)

    tag_pts = rotate([(700, 520), (780, 520), (780, 606), (700, 606)], (740, 563), -7)
    tag = c.blank()
    ImageDraw.Draw(tag).polygon([(x * c.k, y * c.k) for x, y in tag_pts], fill=255)
    tag = tag.filter(ImageFilter.GaussianBlur(5 * c.k)).point(lambda v: 255 if v > 128 else 0)  # rounded corners
    c.paint(tag, LEAF["base"])
    c.paint(mul(tag, c.poly(rotate(wavy((690, 556), (790, 520), 6, 8) + [(790, 500), (690, 500)], (740, 563), -7))), LEAF["light"])
    c.paint(mul(tag, c.poly(rotate(wavy((700, 612), (792, 560), 5, 9) + [(800, 620)], (740, 563), -7))), LEAF["shade"])
    # A leaf on the tag.
    leaf = c.poly(rotate(bez((716, 586), (720, 548), (750, 532), (766, 534), 24)
                         + bez((766, 534), (764, 562), (744, 588), (716, 586), 24), (740, 563), -7))
    c.paint(leaf, LEAF["mark"])
    c.paint(stroke(c, rotate(bez((720, 584), (734, 566), (748, 552), (760, 540), 16), (740, 563), -7), 3, 1), LEAF["base"])
    # Staple.
    c.paint(c.poly(rotate([(733, 517), (747, 517), (747, 526), (733, 526)], (740, 563), -7)), "#b9bcb5")

    # --- steam ---
    if detail and steam_color:
        for pts, w in ((bez((466, 336), (430, 290), (500, 250), (462, 188)), 14),
                       (bez((560, 330), (596, 286), (532, 246), (574, 178)), 11)):
            c.paint(stroke(c, pts, w, 1), steam_color)


def rotate(pts, centre, deg):
    a = math.radians(deg)
    cx, cy = centre
    return [(cx + (x - cx) * math.cos(a) - (y - cy) * math.sin(a),
             cy + (x - cx) * math.sin(a) + (y - cy) * math.cos(a)) for x, y in pts]


def grain(c, tile, amount):
    noise = Image.effect_noise((c.px, c.px), 40).convert("RGBA")
    rgb_img = c.img.convert("RGB")
    mixed = Image.blend(rgb_img, noise.convert("RGB"), amount)
    out = c.img.copy()
    out.paste(mixed, (0, 0), tile)
    c.img = out


def render(px, theme="dark", tiled=True, detail=True, ss=3):
    c = Canvas(px * ss)
    t = THEMES[theme]
    tile = draw_background(c, t, detail) if tiled else None
    draw_cup(c, detail, t["steam"] if tiled else None)
    if tiled:
        # Vignette and a little film grain, kept inside the tile.
        vig = Image.radial_gradient("L").resize((c.px, c.px)).point(lambda v: max(0, v - 120) * 2)
        c.paint(mul(vig, tile), "#000000", 0.35 if theme == "dark" else 0.15)
        if detail:
            grain(c, tile, 0.035)
        a = c.img.getchannel("A")
        c.img.putalpha(mul(a, tile))
    return c.img.resize((px, px), Image.LANCZOS)


def main():
    os.makedirs(OUT, exist_ok=True)
    big = render(1024)
    big.save(os.path.join(OUT, "teacode-icon.png"))
    render(1024, "light").save(os.path.join(OUT, "teacode-icon-light.png"))
    render(1024, tiled=False).save(os.path.join(OUT, "teacode-mark.png"))
    sizes = [16, 24, 32, 48, 64, 128, 256, 512]
    ico = []
    for s in sizes:
        im = big.resize((s, s), Image.LANCZOS) if s >= 128 else render(s, detail=False, ss=max(4, 256 // s))
        im.save(os.path.join(OUT, "teacode-icon-%d.png" % s))
        if s <= 256:
            ico.append(im)
    ico[-1].save(os.path.join(OUT, "teacode.ico"), sizes=[(s, s) for s in sizes if s <= 256],
                 append_images=ico[:-1])
    print("wrote", OUT)


if __name__ == "__main__":
    main()
