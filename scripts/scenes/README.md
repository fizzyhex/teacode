# New-session scenes

Six vector pictures, one per time of day, drawn by code. `scenes/<name>.ts` is a picture, `kit/` is the shared hand.

```sh
bun scripts/scenes/build.ts dawn          # one scene, or no name for all → crates/teacode-ui/assets/scenes/
bun scripts/scenes/sheet.ts sheet.svg     # one of everything in the kit
cd scripts/scenes/preview && cargo build --release
target/release/scene-preview ../../../crates/teacode-ui/assets/scenes/dawn.svg <out-dir>   # 1500x950, 900x1000, 2200x1100
```

The preview slices groups as the app does, lays a mock greeting and composer over them, and prints size and raster time.
`--bare` leaves the mock off, `--size WxH` picks other panes. Set `CARGO_TARGET_DIR` to share one build.

## The look

A screen print: one hue from near-black to a warm light, hard organic silhouettes, soft mist between them, grain where light
meets dark. The skyline is drawn by hand (a few points per ridge); the kit only adds the texture. If a scene looks dull, move
the points and the light before adding detail.

## Contract, in practice

- viewBox 2400×1350, groups `sky celestial far mid left right ground`. `Scene` writes them in order, one tag per line; the
  preview relies on that.
- A 900×1000 pane shows x 592–1807 of the centred groups, with `left` and `right` moved about 460 inwards over them. Put the sun
  or main subject at x ≤ 1735 and keep the outer 300 units of `right` low, or it covers the subject there.
- x 700–1700, y 200–620 holds pale text. Keep the sky dark until about y 480; the heat belongs in the last 250 units above the horizon.
- The composer hides x 750–1650, y 640–860. Put a second picture under it: the valley at y 860–1130 is well worth drawing.
- End `ground` with `sink(..., VOID, 1150, 1330)`. VOID is the app's background. The app also fades the
  lowest quarter of the pane into the page, so nothing down there should matter.

## Layering recipe (dawn)

1. `sky`: one `vertical` ramp, one wide `radial` of warmth low at the sun, a few `stars`, thin `streaks`, then `grainFill`.
2. `celestial`: `sun` or `crescent`, `birds`.
3. `far`: 2–3 bare ridges (`crag` 0.4–0.5), close to the sky's colour. `light` on those beside the sun.
4. `mid`: 2–3 wooded ridges, trees 13 → 19 → 24 tall, each darker than the last. A `mist` pool before the front one.
5. `left` / `right`: a row of trees in dark mid-tone, `foreground` slope, then the hero shapes in ink.
6. `ground`: the darkest wooded edge, `grainFill`, `sink`.

Each ridge's `bottom` goes ~60 units past the skyline in front of it. More is wasted painting.

## Palette

Write the sky's 6–8 stops first. Then for each ridge pick `top` (skyline) and `mist` (what it dissolves into):
`mist` stays near the horizon colour, a bit duller per layer; `top` steps from about 80% of the horizon's lightness down to
near-black. The nearest wooded ridge should still be lighter than the ink. `mix` and `ramp` work in OKLab; don't interpolate in RGB.

| | sky | horizon | far top | mid top | mist | ink |
|---|---|---|---|---|---|---|
| dawn | `#141419` → `#b34846` | `#fb7a5a` | `#cf5b50` `#75373b` | `#462b30` `#33252a` `#241c20` | `#ff8a68` → `#c4584d` | `#0a0f11` |

### Dither palette

The app draws each scene in square 2 px dots, in a few colours. Pick them by hand: chosen automatically, they turned dawn's sky
grey-green and night's brown. Export them from the scene file, and `build.ts` checks them and writes them darkest first on the SVG's
root as `data-palette="#050505 #0b0a0e …"`. A scene without one still builds.

```ts
export const palette = ["#050505", "#0b0a0e", /* … */ "#ffc873"];
```

At most 24, lower-case `#rrggbb`; 19 or 20 has been enough. Start with VOID and the land, then take the sky's own stops and add a step
wherever two neighbours are far apart, or a band shows. Keep the steps close in the dark, and every dark one tinted with the scene's
hue: a neutral grey there takes over the whole upper sky. Finish with 2–4 accents for the small bright things (sun, moon, lamp,
stars), which otherwise vanish or borrow a wrong colour. Then look at it dithered, with the land down and raised 27% and 37%.

## Kit

- `random`: `rng(seed)`, `fbm`, `noise2`, `smoothstep`, `lerp`. Name seeds after the thing (`"dawn/pines"`) so shapes don't disturb each other. Reroll by renaming.
- `path`: `polygons`, `blobs` (smooth closed), `lines`, `openLines`, `taper` (a gouge or brush mark), all written compactly.
- `colour`: `mix`, `ramp`. `scene`: `Scene` (`path`, `rect`, `add`, `def`, `linear`, `radial`, `vertical`), `falloff`.
- `ridge`: `ridge` (skyline from points), `paintRidge` (gradient, veils, tree row, grain, gouge lines), `foreground`, `skyline`/`body` for your own fills, `through` for any smooth hand-placed line.
- `pine`: `paintPines`; vary `spread`, `ragged`, `lean`. About 7 KB for a big one. Trees under 60 units belong to a `Treeline`.
- `foliage`: `leaf`, `stem`, `sprig`, `branch`, `palmate`, `frond`, `grass`, painted with `paintFoliage` (`smooth = false` for ferns).
- `botany`: plants seen close to. `fern`, `cutLeaf` (a lit half, a shaded half, veins), `Leaves` to paint many by tone, `course` and `limb` for stems and trunks, `sameWay` to fix winding. Import it directly.
- `moss`: mounds of lit tufts. `rim` is how deep the light goes, `ember: 0` keeps the rest black for text, `hidden` saves bytes behind other shapes. Import it directly.
- `cloud`: `cumulus`, heaped and curled; `shade` should be near the sky behind it. `sky`: `sun`, `crescent`, `stars`, `streaks`, `mist`, `sink`.
- `stipple`: `stipple` + `dots` for grain with a shape of its own (rings, edges, dust); `grainFill` for even grain in any shape.
- `rock`: `patch` hangs a slope between two drawn edges; `marks` and `facet` cut along or down it; `stack` for sea rocks. `sea`: `glints`, `foam`. `scrub`: `scrub`, `bush`, `shrub`. `engraved`: clouds with hand-placed heads. `town`: `townRow`, `cypress`, `chimney`. Import these by file.
- For the night-time scenes (import these files directly): `hill` (`paintHill`, a cheaper `paintRidge` with cool grain and drifting cuts), `peak` (snow on hand-drawn spurs, lit on one side), `bank` (climbing cloud with spirals), `moon` (`slimMoon`, `bigMoon`), `starfield` (magnitudes, sparkles, areas kept clear), `observatory`.

## What worked, what didn't

- **Pines** only looked real once boughs were fans of chunky sprays round a dark heart. Single needles turned to fuzz, and mirrored tiers to Christmas trees.
- **Treelines** need a crowded low canopy with a few tall trees above it. Even spacing reads as fence posts.
- **Mist**: a gradient tilted with the hill, plus faint veils following the skyline. A few strong bands look like stacked paper.
- **Grain**: small, irregular and low contrast (opacity 0.2–0.35 dark, 0.17 light). Large even dots look like wallpaper, and sparse dark ones like dirt.
- **Gouge lines**: many, along the slope, at 0.12 opacity. Brighter ones are scratches.
- **Warm light over near-black** goes olive. Light only the pale far ridges.
- **Streaks** stay under about 20 units thick.
- Overlapping shapes in one path must wind the same way round, or they cut holes in each other.

## Budget

Under 400 KB and well under 300 ms at 2560×1440. Bytes go to pines and treelines, time to gradient and pattern fills (about 25 ms for a
full canvas), so keep those to the area that shows. Use `fill-opacity`/`stroke-opacity`, never `opacity`, which adds a layer per
shape. No filters. Each new `grainFill` colour, opacity or level costs a tile, so reuse them. Strokes with joins are slow; dots are fine.
