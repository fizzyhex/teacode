//! The user's local time zone, without a tz crate.
//!
//! Timestamps from the daemon are UTC (`...Z`). Anything the user reads (message times, the
//! `/clear` divider, schedule times, the calendar's "today") goes through here so it shows their
//! wall clock. The OS answers "what is the UTC offset at this instant" (so DST is right for the
//! instant asked about, not just for now); everything else is plain arithmetic.

use crate::prompt_link::{civil_from_days, days_from_civil};
use std::time::{SystemTime, UNIX_EPOCH};

/// Seconds east of UTC the local zone is at the given instant (`+3600` for CET in winter).
/// `0` when the OS can't say.
pub fn utc_offset_secs(unix: i64) -> i64 {
    #[cfg(test)]
    if let Some(off) = test_offset::get() {
        return off;
    }
    if let Some(off) = automation_offset() {
        return off;
    }
    system_utc_offset_secs(unix)
}

/// Dev-only: an automation run (`TEACODE_AUTOMATION`) may pretend the zone is
/// `TEACODE_AUTOMATION_UTC_OFFSET_MIN` minutes east of UTC, so a capture can show local time
/// differing from UTC on a machine that happens to sit on UTC.
fn automation_offset() -> Option<i64> {
    static OFFSET: std::sync::OnceLock<Option<i64>> = std::sync::OnceLock::new();
    *OFFSET.get_or_init(|| {
        std::env::var_os("TEACODE_AUTOMATION")?;
        let minutes: i64 = std::env::var("TEACODE_AUTOMATION_UTC_OFFSET_MIN").ok()?.trim().parse().ok()?;
        Some(minutes * 60)
    })
}

/// The local wall clock at an instant, as if it were UTC: shift, then read with UTC arithmetic.
pub fn to_local_wall(unix: i64) -> i64 {
    unix + utc_offset_secs(unix)
}

/// The instant at which the local wall clock reads `wall` (a wall time encoded as if it were UTC).
/// Settles on the offset in force at the answer, so a time after a DST jump is read with the new
/// offset; a time the clock skips or repeats gets one of the two readings.
pub fn wall_to_unix(wall: i64) -> i64 {
    let guess = wall - utc_offset_secs(wall);
    wall - utc_offset_secs(guess)
}

/// Now, in seconds since the epoch.
pub fn now_unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// `(year, month 1..=12, day 1..=31, hour, minute, weekday 0=Sun..6=Sat)` of a wall time.
pub fn civil_of_wall(wall: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = wall.div_euclid(86_400);
    let rem = wall.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    (y, m, d, (rem / 3600) as u32, ((rem % 3600) / 60) as u32, (days + 4).rem_euclid(7) as u32)
}

/// A wall time from its parts.
pub fn wall_of_civil(y: i64, m: u32, d: u32, h: u32, mi: u32) -> i64 {
    days_from_civil(y, m, d) * 86_400 + i64::from(h) * 3600 + i64::from(mi) * 60
}

#[cfg(windows)]
fn system_utc_offset_secs(unix: i64) -> i64 {
    use windows::Win32::Foundation::SYSTEMTIME;
    use windows::Win32::System::Time::SystemTimeToTzSpecificLocalTime;

    let (y, m, d, h, mi, wd) = civil_of_wall(unix);
    // SYSTEMTIME covers 1601..=30827.
    if !(1601..=30_827).contains(&y) {
        return 0;
    }
    let utc = SYSTEMTIME {
        wYear: y as u16,
        wMonth: m as u16,
        wDayOfWeek: wd as u16,
        wDay: d as u16,
        wHour: h as u16,
        wMinute: mi as u16,
        wSecond: unix.rem_euclid(60) as u16,
        wMilliseconds: 0,
    };
    let mut local = SYSTEMTIME::default();
    // `None`: the zone Windows has configured for the user (with its DST rules).
    if unsafe { SystemTimeToTzSpecificLocalTime(None, &utc, &mut local) }.is_err() {
        return 0;
    }
    let local_wall = wall_of_civil(i64::from(local.wYear), u32::from(local.wMonth), u32::from(local.wDay), u32::from(local.wHour), u32::from(local.wMinute))
        + i64::from(local.wSecond);
    local_wall - unix
}

#[cfg(not(windows))]
fn system_utc_offset_secs(unix: i64) -> i64 {
    // The C library is already linked by std; this is `struct tm` as glibc, musl, macOS and the BSDs lay it out.
    #[repr(C)]
    struct Tm {
        tm_sec: i32,
        tm_min: i32,
        tm_hour: i32,
        tm_mday: i32,
        tm_mon: i32,
        tm_year: i32,
        tm_wday: i32,
        tm_yday: i32,
        tm_isdst: i32,
        tm_gmtoff: std::ffi::c_long,
        tm_zone: *const std::ffi::c_char,
    }
    extern "C" {
        fn localtime_r(time: *const i64, out: *mut Tm) -> *mut Tm;
    }
    let mut tm = Tm {
        tm_sec: 0,
        tm_min: 0,
        tm_hour: 0,
        tm_mday: 0,
        tm_mon: 0,
        tm_year: 0,
        tm_wday: 0,
        tm_yday: 0,
        tm_isdst: 0,
        tm_gmtoff: 0,
        tm_zone: std::ptr::null(),
    };
    let t: i64 = unix;
    if unsafe { localtime_r(&t, &mut tm) }.is_null() {
        return 0;
    }
    tm.tm_gmtoff as i64
}

/// Tests pin the zone per thread, so they don't depend on the machine's and can't disturb each other.
#[cfg(test)]
pub mod test_offset {
    use std::cell::Cell;

    thread_local! {
        static OFFSET: Cell<Option<i64>> = const { Cell::new(None) };
    }

    pub fn get() -> Option<i64> {
        OFFSET.with(Cell::get)
    }

    /// Runs `f` as if the local zone were `secs` east of UTC.
    pub fn with<R>(secs: i64, f: impl FnOnce() -> R) -> R {
        let prev = OFFSET.with(|c| c.replace(Some(secs)));
        let out = f();
        OFFSET.with(|c| c.set(prev));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_wall_follows_the_pinned_offset() {
        let t = 1_796_731_200; // 2026-12-08T12:00:00Z
        assert_eq!(civil_of_wall(t).3, 12);
        test_offset::with(5 * 3600 + 1800, || {
            assert_eq!(civil_of_wall(to_local_wall(t)).3, 17);
            assert_eq!(civil_of_wall(to_local_wall(t)).4, 30);
        });
        test_offset::with(-8 * 3600, || {
            assert_eq!(civil_of_wall(to_local_wall(t)).3, 4);
        });
    }

    #[test]
    fn wall_to_unix_inverts_to_local_wall() {
        let t = 1_796_731_200;
        for off in [0, 3600, -8 * 3600, 5 * 3600 + 1800, 13 * 3600] {
            test_offset::with(off, || assert_eq!(wall_to_unix(to_local_wall(t)), t));
        }
    }

    #[test]
    fn the_system_offset_is_plausible() {
        // Real zones run from UTC-12 to UTC+14; this also proves the OS call doesn't fail or crash.
        let off = system_utc_offset_secs(now_unix());
        assert!((-12 * 3600..=14 * 3600).contains(&off), "offset {off}");
        // Same answer as asking through the public entry point.
        assert_eq!(utc_offset_secs(now_unix()), off);
    }

    #[test]
    fn system_offsets_are_whole_minutes() {
        // Whole-minute offsets only: no real zone uses seconds.
        for t in [0, 951_782_400, 1_796_731_200, 1_782_000_000] {
            assert_eq!(system_utc_offset_secs(t) % 60, 0, "at {t}");
        }
    }
}
