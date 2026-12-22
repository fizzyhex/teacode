//! Small pictures for the home view (app/reflection.rs), made off the UI thread at the size they
//! are shown. The file itself is only in memory while its small version is made, one at a time.
//!
//! A tilted one has its tilt, its rounded corners and its shadow drawn in, as GPUI can't turn an
//! image; it comes dimmed too, to lie under the full one and be brightened by it.

use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use gpui::RenderImage;
use image::imageops::FilterType;
use image::{DynamicImage, Frame, ImageBuffer, ImageDecoder, ImageReader, RgbaImage};
use smallvec::SmallVec;

/// A larger picture than this is left out rather than decoded.
const MOST_PIXELS: u64 = 120_000_000;
/// How much of a dimmed picture's light is left.
const DIMMED: f32 = 0.58;
/// The shadow's reach in logical pixels, and how dark it starts.
const SHADOW: f32 = 11.0;
const SHADE: f32 = 0.6;

/// A small picture to make. `w`, `h` and `radius` are in device pixels.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Want {
    pub path: PathBuf,
    pub w: u32,
    pub h: u32,
    pub radius: u32,
    /// Lies loose: turned by this many tenths of a degree, with a shadow.
    pub loose: Option<i32>,
    /// Device pixels to a logical one, in hundredths.
    pub scale: u32,
}

/// One made: the picture in full, and dimmed when it is a loose one. Both have the picture in the
/// middle, with the room around it that its corners and shadow take.
#[derive(Clone)]
pub struct Made {
    pub full: Arc<RenderImage>,
    pub dim: Option<Arc<RenderImage>>,
    /// Its size with that room, in device pixels.
    pub size: (u32, u32),
}

fn open(path: &Path) -> Option<impl ImageDecoder> {
    let mut reader = ImageReader::new(BufReader::new(std::fs::File::open(path).ok()?)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(MOST_PIXELS * 4);
    reader.limits(limits);
    let decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    (w > 0 && h > 0 && u64::from(w) * u64::from(h) <= MOST_PIXELS).then_some(decoder)
}

/// Width over height as it is seen, turned the way the camera noted; from the file's header alone.
pub fn aspect(path: &Path) -> Option<f32> {
    use image::metadata::Orientation::*;
    let mut decoder = open(path)?;
    let (w, h) = decoder.dimensions();
    let on_its_side = matches!(decoder.orientation().ok(), Some(Rotate90 | Rotate270 | Rotate90FlipH | Rotate270FlipH));
    Some(if on_its_side { h as f32 / w as f32 } else { w as f32 / h as f32 })
}

/// Makes a small picture. Slow: not on the UI thread.
pub fn make(want: &Want) -> Option<Made> {
    let mut decoder = open(&want.path)?;
    let turned = decoder.orientation().ok();
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(turned) = turned {
        image.apply_orientation(turned);
    }
    let face = covering(image, want.w, want.h);
    let scale = want.scale as f32 / 100.0;
    match want.loose {
        None => {
            let full = lay(&face, 0.0, want.radius as f32, 0.0, scale, 1.0);
            let size = full.dimensions();
            Some(Made { full: render(full)?, dim: None, size })
        }
        Some(tenths) => {
            let tilt = (tenths as f32 / 10.0).to_radians();
            let full = lay(&face, tilt, want.radius as f32, SHADOW * scale, scale, 1.0);
            let dim = lay(&face, tilt, want.radius as f32, SHADOW * scale, scale, DIMMED);
            let size = full.dimensions();
            Some(Made { full: render(full)?, dim: Some(render(dim)?), size })
        }
    }
}

/// The picture filling `w` by `h`: what is over is cut off its sides, or more off its foot than
/// its head, where a page or a screen says what it is.
fn covering(image: DynamicImage, w: u32, h: u32) -> RgbaImage {
    let (iw, ih) = (image.width() as f32, image.height() as f32);
    let k = (w as f32 / iw).max(h as f32 / ih);
    let (fw, fh) = (((iw * k).round() as u32).max(w), ((ih * k).round() as u32).max(h));
    // A quick average down to near the size, then the fine filter.
    let near = if image.width() > fw * 3 { image.thumbnail_exact(fw * 2, fh * 2) } else { image };
    let small = near.resize_exact(fw, fh, FilterType::CatmullRom);
    small.crop_imm((fw - w) / 2, (fh - h) / 5, w, h).into_rgba8()
}

/// The distance from a point to a rounded rectangle's edge, both from its middle; negative inside.
fn edge_distance(x: f32, y: f32, half_w: f32, half_h: f32, r: f32) -> f32 {
    let (dx, dy) = (x.abs() - half_w + r, y.abs() - half_h + r);
    dx.max(0.0).hypot(dy.max(0.0)) + dx.max(dy).min(0.0) - r
}

/// Draws `face` turned by `tilt` on a canvas with room for that and for `shadow`.
fn lay(face: &RgbaImage, tilt: f32, r: f32, shadow: f32, scale: f32, light: f32) -> RgbaImage {
    let (w, h) = (face.width() as f32, face.height() as f32);
    let (sin, cos) = tilt.sin_cos();
    let room = |along: f32, across: f32, size: f32| {
        let extra = ((along * cos.abs() + across * sin.abs() - size) / 2.0 + shadow).ceil().max(0.0);
        (size + extra * 2.0) as u32
    };
    let (cw, ch) = (room(w, h, w), room(h, w, h));
    let sample = |x: f32, y: f32| -> [f32; 4] {
        let (x, y) = (x.clamp(0.0, w - 1.0), y.clamp(0.0, h - 1.0));
        let (x0, y0) = (x as u32, y as u32);
        let (x1, y1) = ((x0 + 1).min(face.width() - 1), (y0 + 1).min(face.height() - 1));
        let (fx, fy) = (x.fract(), y.fract());
        let (a, b, c, d) = (face.get_pixel(x0, y0).0, face.get_pixel(x1, y0).0, face.get_pixel(x0, y1).0, face.get_pixel(x1, y1).0);
        std::array::from_fn(|i| {
            let top = a[i] as f32 * (1.0 - fx) + b[i] as f32 * fx;
            let foot = c[i] as f32 * (1.0 - fx) + d[i] as f32 * fx;
            top * (1.0 - fy) + foot * fy
        })
    };
    ImageBuffer::from_fn(cw, ch, |px, py| {
        let (x, y) = (px as f32 + 0.5 - cw as f32 / 2.0, py as f32 + 0.5 - ch as f32 / 2.0);
        // Into the picture's own axes.
        let (u, v) = (x * cos + y * sin, y * cos - x * sin);
        let d = edge_distance(u, v, w / 2.0, h / 2.0, r);
        let cover = (0.5 - d).clamp(0.0, 1.0);
        let shade = if shadow > 0.0 { SHADE * (1.0 - (d / shadow).clamp(0.0, 1.0)).powi(2) } else { 0.0 };
        if cover <= 0.0 {
            return image::Rgba([0, 0, 0, (shade * 255.0).round() as u8]);
        }
        let c = sample(u + w / 2.0 - 0.5, v + h / 2.0 - 0.5);
        // A see-through picture lies on dark paper; a hairline of light marks the edge of any.
        let line = (1.0 - (d + 0.5 + scale * 0.5).abs() / scale.max(1.0)).clamp(0.0, 1.0) * 0.13;
        let ink = |i: usize| {
            let on_paper = c[i] * c[3] / 255.0 + 20.0 * (1.0 - c[3] / 255.0);
            (on_paper + (255.0 - on_paper) * line) * light
        };
        let alpha = cover + shade * (1.0 - cover);
        let out = |i: usize| (ink(i) * cover / alpha).round().clamp(0.0, 255.0) as u8;
        image::Rgba([out(0), out(1), out(2), (alpha * 255.0).round() as u8])
    })
}

fn render(mut image: RgbaImage) -> Option<Arc<RenderImage>> {
    // GPUI takes BGRA.
    for p in image.pixels_mut() {
        p.0.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(image), 1))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(w: u32, h: u32) -> RgbaImage {
        ImageBuffer::from_pixel(w, h, image::Rgba([200, 100, 50, 255]))
    }

    #[test]
    fn a_picture_fills_its_place_and_keeps_its_head() {
        let mut tall = plain(100, 1000);
        for x in 0..100 {
            for y in 0..200 {
                tall.put_pixel(x, y, image::Rgba([0, 0, 255, 255]));
            }
        }
        let out = covering(DynamicImage::ImageRgba8(tall), 60, 60);
        assert_eq!(out.dimensions(), (60, 60));
        let head = covering(DynamicImage::ImageRgba8(plain(4000, 300)), 90, 60);
        assert_eq!(head.dimensions(), (90, 60));
        assert_eq!(out.get_pixel(30, 2).0[2], 255, "a tall one shows more of its top");
    }

    #[test]
    fn a_tilted_one_has_room_for_its_corners_and_shadow() {
        let straight = lay(&plain(80, 60), 0.0, 6.0, 0.0, 1.0, 1.0);
        assert_eq!(straight.dimensions(), (80, 60));
        assert_eq!(straight.get_pixel(0, 0).0[3], 0, "its corner is round");
        assert_eq!(straight.get_pixel(40, 30).0, [200, 100, 50, 255]);

        let tilted = lay(&plain(80, 60), 5f32.to_radians(), 6.0, 10.0, 1.0, DIMMED);
        let (w, h) = tilted.dimensions();
        assert!(w >= 104 && h >= 86, "{w}x{h}");
        assert_eq!((w % 2, h % 2), (0, 0), "its middle stays the picture's");
        // Nothing is cut off at the canvas's edge.
        let edge = (0..w).flat_map(|x| [(x, 0), (x, h - 1)]).chain((0..h).flat_map(|y| [(0, y), (w - 1, y)]));
        assert!(edge.into_iter().all(|(x, y)| tilted.get_pixel(x, y).0[3] < 12));
        assert_eq!(tilted.get_pixel(w / 2, h / 2).0[0], (200.0 * DIMMED).round() as u8);
    }

    #[test]
    fn what_is_no_picture_is_left_out() {
        let dir = std::env::temp_dir().join(format!("teacode-thumbs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (text, wide) = (dir.join("a.png"), dir.join("wide.png"));
        std::fs::write(&text, "not a picture").unwrap();
        plain(64, 32).save(&wide).unwrap();
        assert_eq!(aspect(&text), None);
        assert_eq!(aspect(&dir.join("gone.png")), None);
        assert_eq!(aspect(&wide), Some(2.0));
        let want = Want { path: wide, w: 20, h: 20, radius: 3, loose: Some(-40), scale: 100 };
        let made = make(&want).unwrap();
        assert!(made.dim.is_some() && made.size.0 > 40);
        assert!(make(&Want { path: text, ..want }).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
