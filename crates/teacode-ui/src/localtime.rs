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

/// Seconds an automation run has moved the clock by (see [`now_wall`]).
static AUTOMATION_SHIFT: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// The local wall clock now. Dev-only: an automation run may start it at another time of day
/// (`TEACODE_AUTOMATION_CLOCK=06:12`, or its `clock` command); it still runs on from there.
pub fn now_wall() -> i64 {
    static FROM_ENV: std::sync::Once = std::sync::Once::new();
    FROM_ENV.call_once(|| {
        if std::env::var_os("TEACODE_AUTOMATION").is_some() {
            if let Ok(at) = std::env::var("TEACODE_AUTOMATION_CLOCK") {
                automation_set_clock(&at);
            }
        }
    });
    to_local_wall(now_unix()) + AUTOMATION_SHIFT.load(std::sync::atomic::Ordering::Relaxed)
}

/// Moves [`now_wall`] to `HH:MM` or `HH:MM:SS` today; `false` when it isn't a time.
pub fn automation_set_clock(at: &str) -> bool {
    let parts: Vec<i64> = at.trim().split(':').filter_map(|p| p.parse().ok()).collect();
    let (h, m, s) = match parts[..] {
        [h, m] => (h, m, 0),
        [h, m, s] => (h, m, s),
        _ => return false,
    };
    let wall = to_local_wall(now_unix());
    let shift = h * 3600 + m * 60 + s - wall.rem_euclid(86_400);
    AUTOMATION_SHIFT.store(shift, std::sync::atomic::Ordering::Relaxed);
    true
}

/// How the user reads a clock: their OS's short time format, and whether a date names the month
/// before the day.
#[derive(Clone, Debug, PartialEq)]
pub struct ClockFormat {
    /// As Windows writes it: `H`/`HH` (24-hour), `h`/`hh` (12-hour), `mm`, `tt` (AM or PM).
    time: String,
    am: String,
    pm: String,
    month_first: bool,
}

impl ClockFormat {
    #[cfg(any(test, not(windows)))]
    pub fn new(time: &str, month_first: bool) -> Self {
        Self { time: time.into(), am: "AM".into(), pm: "PM".into(), month_first }
    }

    /// The user's setting now (cheap to ask, so a change shows at the next minute).
    pub fn system() -> Self {
        system_clock_format()
    }

    /// `16:42` or `4:42 PM`.
    pub fn time(&self, wall: i64) -> String {
        let (_, _, _, h, mi, _) = civil_of_wall(wall);
        let h12 = if h % 12 == 0 { 12 } else { h % 12 };
        let mut out = String::new();
        let mut chars = self.time.chars().peekable();
        while let Some(c) = chars.next() {
            // Quoted text stands for itself (`HH'h'mm`).
            if c == '\'' {
                out.extend(chars.by_ref().take_while(|c| *c != '\''));
                continue;
            }
            if !matches!(c, 'h' | 'H' | 'm' | 't') {
                out.push(c);
                continue;
            }
            let mut n = 1;
            while chars.next_if_eq(&c).is_some() {
                n += 1;
            }
            let number = |v: u32| if n > 1 { format!("{v:02}") } else { v.to_string() };
            match c {
                'H' => out.push_str(&number(h)),
                'h' => out.push_str(&number(h12)),
                'm' => out.push_str(&number(mi)),
                _ => {
                    let mark = if h < 12 { &self.am } else { &self.pm };
                    out.extend(mark.chars().take(if n > 1 { usize::MAX } else { 1 }));
                }
            }
        }
        out.trim().to_string()
    }

    /// `Tuesday 22 December` or `Tuesday, December 22`.
    pub fn date(&self, wall: i64) -> String {
        const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
        const MONTHS: [&str; 12] =
            ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        let (_, m, d, _, _, wd) = civil_of_wall(wall);
        let (day, month) = (DAYS[wd as usize], MONTHS[(m - 1) as usize]);
        if self.month_first {
            format!("{day}, {month} {d}")
        } else {
            format!("{day} {d} {month}")
        }
    }

    /// `22 Dec` or `Dec 22`.
    pub fn short_date(&self, wall: i64) -> String {
        const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        let (_, m, d, ..) = civil_of_wall(wall);
        let month = MONTHS[(m - 1) as usize];
        if self.month_first { format!("{month} {d}") } else { format!("{d} {month}") }
    }
}

#[cfg(windows)]
fn system_clock_format() -> ClockFormat {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetLocaleInfoEx(locale: *const u16, kind: u32, out: *mut u16, len: i32) -> i32;
    }
    // LOCALE_SSHORTTIME, LOCALE_SSHORTDATE, LOCALE_SAM, LOCALE_SPM, for the user's own settings (a null name).
    let read = |kind: u32| {
        let mut buf = [0u16; 96];
        let n = unsafe { GetLocaleInfoEx(std::ptr::null(), kind, buf.as_mut_ptr(), buf.len() as i32) };
        (n > 1).then(|| String::from_utf16_lossy(&buf[..n as usize - 1]))
    };
    let date = read(0x1F).unwrap_or_default();
    ClockFormat {
        time: read(0x79).filter(|t| t.contains(['h', 'H'])).unwrap_or_else(|| "HH:mm".into()),
        am: read(0x28).unwrap_or_else(|| "AM".into()),
        pm: read(0x29).unwrap_or_else(|| "PM".into()),
        month_first: matches!((date.find('M'), date.find('d')), (Some(m), Some(d)) if m < d),
    }
}

#[cfg(not(windows))]
fn system_clock_format() -> ClockFormat {
    // `en_US.UTF-8`: the few regions that read a 12-hour clock.
    let locale = ["LC_ALL", "LC_TIME", "LANG"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty())).unwrap_or_default();
    let region = locale.split(['.', '@']).next().and_then(|l| l.split_once('_')).map_or("", |(_, r)| r);
    let twelve = ["US", "CA", "AU", "NZ", "PH", "IN", "PK", "EG", "SA"].contains(&region);
    ClockFormat::new(if twelve { "h:mm tt" } else { "HH:mm" }, matches!(region, "US" | "PH"))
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
    fn a_clock_reads_as_the_user_set_it() {
        let at = |h, m| wall_of_civil(2026, 12, 22, h, m);
        let day = ClockFormat::new("HH:mm", false);
        assert_eq!((day.time(at(6, 5)), day.time(at(16, 42)), day.time(at(0, 0))), ("06:05".into(), "16:42".into(), "00:00".into()));
        let half = ClockFormat::new("h:mm tt", true);
        assert_eq!((half.time(at(0, 7)), half.time(at(12, 0)), half.time(at(16, 42))), ("12:07 AM".into(), "12:00 PM".into(), "4:42 PM".into()));
        // Short, quoted and without an AM/PM name.
        assert_eq!(ClockFormat::new("H'h'mm", false).time(at(9, 3)), "9h03");
        assert_eq!(ClockFormat { am: String::new(), pm: String::new(), ..ClockFormat::new("h:mm tt", false) }.time(at(9, 3)), "9:03");
        assert_eq!(day.date(at(1, 0)), "Tuesday 22 December");
        assert_eq!(half.date(at(1, 0)), "Tuesday, December 22");
        assert_eq!((day.short_date(at(1, 0)), half.short_date(at(1, 0))), ("22 Dec".into(), "Dec 22".into()));
    }

    #[test]
    fn the_systems_clock_format_reads_a_time() {
        let shown = ClockFormat::system().time(wall_of_civil(2026, 12, 22, 16, 42));
        assert!(shown.contains("42") && (shown.contains("16") || shown.contains('4')), "{shown}");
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
