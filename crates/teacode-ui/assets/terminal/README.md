# Animated Terminal Sprite Assets

Shared vector frames for the animated terminal tile used in both the desktop GPUI client (`crates/teacode-ui`) and the phone PWA (`packages/pwa`).

## Format & Rationale

Each animation frame is an individual `24×24` SVG (`viewBox="0 0 24 24"`) drawn with `currentColor` and `fill-opacity` depth steps:

- **Desktop (GPUI):** Fits the existing flipbook pattern in `crates/teacode-ui/src/icons.rs` (`flipbook_book_icon`). Embed the frames in `ALL_ICONS` with `include_bytes!("../assets/terminal/...")`, render via `svg().path(...).size(px(size_px)).text_color(colors::ACCENT_GREEN())`, and swap frame paths in `.with_animation(...)`. Vectors stay razor-sharp at 12px, 14px, 16px, 32px, and HiDPI scales without SMIL rasterization (`svg_anim.rs`) or overflow clipping.
- **PWA:** `packages/pwa/build.ts` stitches `idle-*.svg` and `running-*.svg` into horizontal spritesheets (`/terminal/idle-sheet.svg` and `/terminal/running-sheet.svg`), replacing `currentColor` with `--accent-green` (`#34d399`), and animates them via GPU-composited `transform: translateX(...)` with CSS `steps(N, end)`.

## States & Timing

| State | Files | Frame count | FPS | Frame duration | Loop duration | Reduced-motion frame |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **Idle** | `idle-0.svg` – `idle-1.svg` | 2 | **1.6 fps** | `625 ms` | `1250 ms` | `idle-0.svg` (cursor lit) |
| **Running** | `running-0.svg` – `running-7.svg` | 8 | **6.0 fps** | `~167 ms` | `1333 ms` | `running-0.svg` (output lines visible) |

Total asset count: **10 frames**.

### Motion Design

- **Idle:** Rounded terminal window frame with a subtle top header strip (`fill-opacity="0.22"`), a crisp `>` prompt chevron, and a soft phosphor block cursor alternating between full brightness (`idle-0`) and dim (`idle-1`, `fill-opacity="0.18"`).
- **Running:** Same window frame with three rows of streaming output lines (`fill-opacity` fading from `1.0` at the active bottom line to `0.72` middle and `0.42` top). A block cursor advances across the bottom line for 3 frames, then all lines scroll upward cleanly on frame 3 and frame 7 (`running-3`, `running-7`), alternating between a shorter (`7.5u`) and longer (`10.0u`) line so the 8-frame cycle loops seamlessly.

## Color & Sizing

- **Accent color:** `colors::ACCENT_GREEN()` (`#34d399`) on desktop; `--accent-green` (`#34d399`) in PWA.
- **Recommended icon size inside a `20×20px` tile:** `14×14px` (matches the visual weight of the `13×13px` provider marks in `SessionStatusCluster`). Reads cleanly from `12px` up to `32px+`.

## Desktop (GPUI) Integration Sketch

```rust
const TERMINAL_IDLE_FRAMES: [&str; 2] = [
    "terminal/idle-0.svg",
    "terminal/idle-1.svg",
];

const TERMINAL_RUNNING_FRAMES: [&str; 8] = [
    "terminal/running-0.svg",
    "terminal/running-1.svg",
    "terminal/running-2.svg",
    "terminal/running-3.svg",
    "terminal/running-4.svg",
    "terminal/running-5.svg",
    "terminal/running-6.svg",
    "terminal/running-7.svg",
];

pub fn terminal_sprite_icon(
    id: impl Into<ElementId>,
    running: bool,
    size_px: f32,
    color: Rgba,
) -> AnyElement {
    let frames: &[&str] = if running { &TERMINAL_RUNNING_FRAMES } else { &TERMINAL_IDLE_FRAMES };
    if crate::theme::reduce_motion() {
        return svg()
            .path(frames[0])
            .size(px(size_px))
            .flex_shrink_0()
            .text_color(color)
            .into_any_element();
    }
    let loop_dur = if running {
        Duration::from_millis(1333)
    } else {
        Duration::from_millis(1250)
    };
    svg()
        .path(frames[0])
        .size(px(size_px))
        .flex_shrink_0()
        .text_color(color)
        .with_animation(id, Animation::new(loop_dur).repeat(), move |el, delta| {
            let idx = ((delta * frames.len() as f32).floor() as usize).min(frames.len() - 1);
            el.path(frames[idx])
        })
        .into_any_element()
}
```
