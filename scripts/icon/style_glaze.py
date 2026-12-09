"""Ceramic glaze: make_icon.py's painted stoneware cup, re-glazed. The cup is
drawn on its own layer and scaled onto the tile like the other styles."""
from contextlib import contextmanager

from PIL import Image

import make_icon as mi
from icon_lib import XF

LEAF = dict(light="#c8f7d2", base="#8fe0a3", shade="#5fae75", mark="#3c7a4e")

VARIANTS = {
    "tenmoku": dict(
        title="Tenmoku",
        glaze=dict(spec="#e9d7b6", light="#5d3c26", base="#2f1e14", shade="#20140d", deep="#120b07"),
        lip="#a3602e", iron="#d7a865", clay=dict(light="#c9a27a", base="#ad845d", shade="#8a6546"),
        tea=dict(base="#3a2414", shade="#24160c", gleam="#8a5a33", inside="#3e2a1c", inside_lit="#6e4c31"),
        leaf=LEAF,
        theme=dict(wall_top="#ece2cf", wall_bot="#d8cbb2", glow="#fff8ea", wood="#9c7552", wood_near="#7f5c3f",
                   grain_dark="#5e4229", grain_light="#c09a72", steam=(110, 90, 70, 70)),
    ),
    "oribe": dict(
        title="Oribe",
        glaze=dict(spec="#e9f2dc", light="#82b072", base="#4f8a58", shade="#366b42", deep="#22482c"),
        lip="#efe5cc", iron="#2a2a1a", clay=dict(light="#d7b48c", base="#b98f66", shade="#946b49"),
        tea=dict(base="#3a2414", shade="#24160c", gleam="#8a5a33", inside="#e6dcc2", inside_lit="#f4ecd8"),
        leaf=dict(light="#f6ecd2", base="#e8d8b2", shade="#c9b48a", mark="#7a4a2a"),
        theme=dict(wall_top="#24201c", wall_bot="#161310", glow="#3a332a", wood="#3a2a1e", wood_near="#271b13",
                   grain_dark="#1f150e", grain_light="#4f3a29", steam=(255, 245, 225, 46)),
    ),
    "shino": dict(
        title="Shino",
        glaze=dict(spec="#fffaf2", light="#f4e7d7", base="#e7cdb3", shade="#cc9d7b", deep="#a8704c"),
        lip="#f8f0e5", iron="#b4562b", clay=dict(light="#d9935f", base="#bf7444", shade="#965432"),
        tea=dict(base="#3a2414", shade="#24160c", gleam="#8a5a33", inside="#d9b99c", inside_lit="#f1dcc6"),
        leaf=LEAF,
        theme=dict(wall_top="#232831", wall_bot="#14171c", glow="#3a4150", wood="#2f2925", wood_near="#1f1b18",
                   grain_dark="#15120f", grain_light="#463d36", steam=(255, 255, 255, 46)),
    ),
}

HAS_MARK = False


@contextmanager
def glazed(v):
    """make_icon.py's palette swapped for v's while drawing, restored after."""
    saved = dict(GLAZE=dict(mi.GLAZE), LIP=mi.LIP, IRON=mi.IRON, CLAY=dict(mi.CLAY), TEA=dict(mi.TEA), LEAF=dict(mi.LEAF))
    try:
        for name, key in (("GLAZE", "glaze"), ("CLAY", "clay"), ("TEA", "tea"), ("LEAF", "leaf")):
            getattr(mi, name).clear()
            getattr(mi, name).update(v[key])
        mi.LIP, mi.IRON = v["lip"], v["iron"]
        yield
    finally:
        for name in ("GLAZE", "CLAY", "TEA", "LEAF"):
            getattr(mi, name).clear()
            getattr(mi, name).update(saved[name])
        mi.LIP, mi.IRON = saved["LIP"], saved["IRON"]


def _render(v, px, detail, ss):
    n = px * ss
    c = mi.Canvas(n)
    t = v["theme"]
    tile = mi.draw_background(c, t, detail)
    cup = mi.Canvas(n)
    with glazed(v):
        mi.draw_cup(cup, detail, t["steam"])
    S = XF["S"]
    big = cup.img.resize((round(n * S), round(n * S)), Image.LANCZOS)
    ox = round(XF["ct"][0] / 1024 * n - XF["cf"][0] / 1024 * n * S)
    oy = round(XF["ct"][1] / 1024 * n - XF["cf"][1] / 1024 * n * S)
    layer = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    layer.paste(big, (ox, oy))
    c.img = Image.alpha_composite(c.img, layer)
    vig = Image.radial_gradient("L").resize((n, n)).point(lambda a: max(0, a - 120) * 2)
    c.paint(mi.mul(vig, tile), "#000000", 0.15)
    if detail:
        mi.grain(c, tile, 0.035)
    return c.img.resize((px, px), Image.LANCZOS)


def render(v, small=False, px=2048):
    """The tile (no free-standing mark). `small` drops texture, flutes and speckle."""
    return _render(v, px // 2, not small, 2), None
