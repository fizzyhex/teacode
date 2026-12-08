//! The tray's "an agent is done" flash: the icon alternates with a badged
//! variant every half second until the user comes back (opens the window or
//! the tray menu), or for 30 seconds, after which the badge stays. With
//! reduce motion (or Windows' quiet modes) it goes straight to the badge.

use std::time::{Duration, Instant};

pub const PERIOD: Duration = Duration::from_millis(500);
pub const FLASH_FOR: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Flash {
    #[default]
    Idle,
    Flashing { since: Instant },
    Badged,
}

/// Which icon the tray shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayFrame {
    Normal,
    Badge,
}

impl Flash {
    /// An agent finished: start flashing, or (calm) just badge.
    pub fn start(&mut self, now: Instant, calm: bool) {
        *self = match *self {
            // Already flashing: keep the rhythm; don't restart the 30 seconds.
            Flash::Flashing { since } if !calm => Flash::Flashing { since },
            _ if calm => Flash::Badged,
            _ => Flash::Flashing { since: now },
        };
    }

    /// The user is back: no more badge.
    pub fn stop(&mut self) {
        *self = Flash::Idle;
    }

    /// Advances time: the frame to show now (and settles into the badge after the timeout).
    pub fn frame(&mut self, now: Instant, calm: bool) -> TrayFrame {
        match *self {
            Flash::Idle => TrayFrame::Normal,
            Flash::Badged => TrayFrame::Badge,
            Flash::Flashing { since } => {
                let t = now.saturating_duration_since(since);
                if calm || t >= FLASH_FOR {
                    *self = Flash::Badged;
                    return TrayFrame::Badge;
                }
                if (t.as_millis() / PERIOD.as_millis()) % 2 == 0 {
                    TrayFrame::Badge
                } else {
                    TrayFrame::Normal
                }
            }
        }
    }
}

/// The badged icon: `rgba` (square, `size`×`size`) with a filled dot and a
/// thin dark ring at the bottom right, so it reads on light and dark taskbars.
pub fn badge_rgba(rgba: &[u8], size: u32, dot: [u8; 3]) -> Vec<u8> {
    let mut out = rgba.to_vec();
    let s = size as f32;
    let r = s * 0.24;
    let ring = (s * 0.06).max(1.0);
    let (cx, cy) = (s - r - 0.5, s - r - 0.5);
    for y in 0..size {
        for x in 0..size {
            let (fx, fy) = (x as f32 + 0.5, y as f32 + 0.5);
            let d = ((fx - cx).powi(2) + (fy - cy).powi(2)).sqrt();
            if d > r + 0.5 {
                continue;
            }
            // Soft edge over the last half pixel.
            let a = (r + 0.5 - d).clamp(0.0, 1.0);
            let color = if d > r - ring { [24u8, 24, 24] } else { dot };
            let i = ((y * size + x) * 4) as usize;
            for c in 0..3 {
                out[i + c] = (out[i + c] as f32 * (1.0 - a) + color[c] as f32 * a).round() as u8;
            }
            out[i + 3] = (out[i + 3] as f32 * (1.0 - a) + 255.0 * a).round() as u8;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flashes_then_settles() {
        let t0 = Instant::now();
        let mut f = Flash::default();
        assert_eq!(f.frame(t0, false), TrayFrame::Normal);
        f.start(t0, false);
        assert_eq!(f.frame(t0, false), TrayFrame::Badge);
        assert_eq!(f.frame(t0 + PERIOD, false), TrayFrame::Normal);
        assert_eq!(f.frame(t0 + PERIOD * 2, false), TrayFrame::Badge);
        // A second finish doesn't restart the timeout.
        f.start(t0 + Duration::from_secs(20), false);
        assert_eq!(f.frame(t0 + FLASH_FOR, false), TrayFrame::Badge);
        assert_eq!(f, Flash::Badged);
        assert_eq!(f.frame(t0 + FLASH_FOR + PERIOD, false), TrayFrame::Badge);
        f.stop();
        assert_eq!(f.frame(t0 + FLASH_FOR * 2, false), TrayFrame::Normal);
    }

    #[test]
    fn calm_goes_straight_to_the_badge() {
        let t0 = Instant::now();
        let mut f = Flash::default();
        f.start(t0, true);
        assert_eq!(f, Flash::Badged);
        for i in 0..4 {
            assert_eq!(f.frame(t0 + PERIOD * i, true), TrayFrame::Badge);
        }
        // Reduce motion turned on mid-flash settles at once.
        let mut f = Flash::default();
        f.start(t0, false);
        assert_eq!(f.frame(t0 + PERIOD, true), TrayFrame::Badge);
        assert_eq!(f, Flash::Badged);
    }

    #[test]
    fn badge_paints_the_corner_only() {
        let size = 16;
        let src = vec![0u8; (size * size * 4) as usize];
        let out = badge_rgba(&src, size, [255, 0, 0]);
        let px = |x: u32, y: u32| &out[((y * size + x) * 4) as usize..((y * size + x) * 4 + 4) as usize];
        assert_eq!(px(0, 0), &[0, 0, 0, 0]);
        let c = px(12, 12);
        assert_eq!(c[3], 255);
        assert!(c[0] > 200 && c[1] < 40, "{c:?}");
    }
}
