"""Renders every app icon option and the shipped defaults.

    python scripts/icon/build_icons.py [option-id ...]
    python scripts/icon/build_icons.py --backed [option-id ...]   (backed PNGs only)

Eleven variants in four directions (riso, glaze, enamel, oil). Riso, glaze and
enamel come in two forms: "detailed" (textured, used from 128px up, with a
separate simplified master for 64px and under) and "simple" (the simplified
drawing at every size). The enamel pins also come as "shape": the free-standing
pin on transparency. The oil painting comes as "shape" (the painting on
transparency) and "detailed" (on a canvas tile), both with a small painting for
64px and under, and has no simple form (style_oil.renders).

Writes assets/icon/app/<id>.ico and <id>-{32,128,256,512}.png for every option,
where <id> is <direction>-<variant>, plus -simple or -shape for those forms.
A shape also gets <id>-backed-{256,512}.png: the shape on an opaque backing,
inside the maskable safe zone, for home screens that would otherwise fill its
transparency (iOS: black) or crop it (Android's adaptive mask).
The default (riso green + orange, detailed) is also written as the files the
apps have always used:

    teacode-icon.png         1024px tile
    teacode-icon-<n>.png     16..512px
    teacode.ico              Windows icon, 16..256px (embedded in teacode-ui.exe)
    teacode-mark.png         1024px, the free-standing mark on transparency: the
                             style's render_mark() if it has one (riso: the cup
                             and saucer before the setting sun), else its shape

The renders use a little random grain, so they are committed rather than
rebuilt on every build. Needs Pillow and numpy.
"""
import os
import sys
import time

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import icon_lib  # noqa: E402
import style_enamel  # noqa: E402
import style_glaze  # noqa: E402
import style_oil  # noqa: E402
import style_riso  # noqa: E402

ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
OUT = os.path.join(ROOT, "assets", "icon")
APP = os.path.join(OUT, "app")

DIRECTIONS = {"riso": style_riso, "glaze": style_glaze, "enamel": style_enamel, "oil": style_oil}
DEFAULT = "riso-green-orange"

# The cup group's scale about the tile centre, for the 1024 master and for the
# separate master behind 64px and under. Both keep the art inside the squircle's
# safe area (and the 80% circle an Android adaptive mask keeps).
SCALE_MASTER, SCALE_SMALL = 1.15, 1.24
SMALL_MAX = 64
ICO_SIZES = [16, 24, 32, 48, 64, 256]
PNG_SIZES = [32, 128, 256, 512]
DEFAULT_SIZES = [16, 24, 32, 48, 64, 128, 256, 512]
# The backed home-screen icon: the shape's size within the square (inside the
# maskable safe zone, a circle 80% across) and what it stands on.
BACKED_FILL = 0.74
BACKED_SIZES = [256, 512]
BACKING = "#f3efe6"


def renders(mod, v):
    """{form: (master 1024, small master 512)}, tiles already cut to the squircle."""
    if hasattr(mod, "renders"):
        return mod.renders(v)
    icon_lib.set_xf(SCALE_MASTER)
    tile, mark = mod.render(v)
    simple, _ = mod.render(v, small=True)
    icon_lib.set_xf(SCALE_SMALL)
    small, small_mark = mod.render(v, small=True, px=512)

    def cut(im, px):
        im = im.resize((px, px), Image.LANCZOS) if im.size[0] != px else im
        return icon_lib.apply_alpha(im.convert("RGBA"), icon_lib.squircle_mask(px))

    small_tile = cut(small, 512)
    out = {"detailed": (cut(tile, 1024), small_tile), "simple": (cut(simple, 1024), small_tile)}
    if mark is not None:
        out["shape"] = (mark.resize((1024, 1024), Image.LANCZOS), small_mark.resize((512, 512), Image.LANCZOS))
    return out


def sized(master, small, px):
    return (small if px <= SMALL_MAX else master).resize((px, px), Image.LANCZOS)


def save_png(im, path):
    im.save(path, optimize=True)


def save_ico(master, small, path, sizes):
    ims = [sized(master, small, s) for s in sizes]
    ims[-1].save(path, sizes=[(s, s) for s in sizes], append_images=ims[:-1])


def save_backed(oid, color):
    """<oid>-backed-<n>.png from the shape's own 512px PNG (so re-running it for an
    option that was not rebuilt leaves that option's files alone)."""
    shape = Image.open(os.path.join(APP, "%s-512.png" % oid)).convert("RGBA")
    for px in BACKED_SIZES:
        out = Image.new("RGBA", (px, px), color)
        art = shape.resize((round(px * BACKED_FILL),) * 2, Image.LANCZOS)
        out.alpha_composite(art, ((px - art.size[0]) // 2,) * 2)
        save_png(out.convert("RGB"), os.path.join(APP, "%s-backed-%d.png" % (oid, px)))


def options():
    for direction, mod in DIRECTIONS.items():
        for name, v in mod.VARIANTS.items():
            yield "%s-%s" % (direction, name), mod, v


def main():
    os.makedirs(APP, exist_ok=True)
    args = sys.argv[1:]
    if args[:1] == ["--backed"]:
        # Only the backed home-screen PNGs, from each shape's committed 512px PNG.
        for base, mod, v in options():
            if os.path.exists(os.path.join(APP, "%s-shape-512.png" % base)) and (not args[1:] or base in args[1:]):
                save_backed(base + "-shape", v.get("ground", BACKING))
                print(base + "-shape backed", flush=True)
        return
    only = set(args)
    for base, mod, v in options():
        if only and base not in only:
            continue
        t = time.time()
        for form, (master, small) in renders(mod, v).items():
            oid = base if form == "detailed" else "%s-%s" % (base, form)
            for px in PNG_SIZES:
                save_png(sized(master, small, px), os.path.join(APP, "%s-%d.png" % (oid, px)))
            save_ico(master, small, os.path.join(APP, oid + ".ico"), ICO_SIZES)
            if form == "shape":
                save_backed(oid, v.get("ground", BACKING))
            if base == DEFAULT and form == "detailed":
                save_png(master, os.path.join(OUT, "teacode-icon.png"))
                for px in DEFAULT_SIZES:
                    save_png(sized(master, small, px), os.path.join(OUT, "teacode-icon-%d.png" % px))
                save_ico(master, small, os.path.join(OUT, "teacode.ico"), [16, 24, 32, 48, 64, 128, 256])
            if base == DEFAULT and form == "shape" and not hasattr(mod, "render_mark"):
                save_png(master, os.path.join(OUT, "teacode-mark.png"))
        if base == DEFAULT and hasattr(mod, "render_mark"):
            icon_lib.set_xf(SCALE_MASTER)
            save_png(mod.render_mark(v), os.path.join(OUT, "teacode-mark.png"))
        print(base, "%.1fs" % (time.time() - t), flush=True)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
