//! The installer's payload: what `teacode-setup.exe` carries after its own program.
//!
//! The setup is teacode-ui.exe itself with the rest of the app appended
//! (`scripts/release.ts` writes it):
//!
//! ```text
//! [teacode-ui.exe: app_len bytes][payload: payload_len bytes][footer: 48 bytes]
//! ```
//!
//! The payload is one zlib stream of records: `F`, a u16 path length, the
//! path (UTF-8, `/`-separated, relative), a u64 size and the bytes; then `E`.
//! The footer is `app_len`, `payload_len`, the unpacked size (u64 each), the
//! file count (u32), 4 reserved bytes and the 16-byte magic, little-endian.
//! Installing copies the first `app_len` bytes as teacode-ui.exe, so the app
//! and its installer are one build.
//!
//! An Authenticode signature, if the setup is signed, sits after all this (after
//! up to 7 bytes of padding): `data_end` and `read_footer` look past it, and the
//! installed copy gets the setup's signature entry cleared
//! (`clear_dangling_signature`). `scripts/release.ts` strips a signed
//! teacode-ui.exe's own signature before using it as the setup's first part.

use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

pub const MAGIC: &[u8; 16] = b"teacode-payload1";
pub const FOOTER_LEN: u64 = 48;
/// Longest path a record may carry.
const MAX_PATH: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Footer {
    /// teacode-ui.exe: the setup's first `app_len` bytes.
    pub app_len: u64,
    /// The zlib stream right after it.
    pub payload_len: u64,
    /// Sum of the files' sizes (for progress).
    pub unpacked: u64,
    pub files: u32,
}

impl Footer {
    /// (scripts/release.ts writes the real footers; tests use this.)
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn encode(&self) -> [u8; FOOTER_LEN as usize] {
        let mut out = [0u8; FOOTER_LEN as usize];
        out[0..8].copy_from_slice(&self.app_len.to_le_bytes());
        out[8..16].copy_from_slice(&self.payload_len.to_le_bytes());
        out[16..24].copy_from_slice(&self.unpacked.to_le_bytes());
        out[24..28].copy_from_slice(&self.files.to_le_bytes());
        out[32..48].copy_from_slice(MAGIC);
        out
    }

    pub fn decode(raw: &[u8]) -> Option<Footer> {
        if raw.len() != FOOTER_LEN as usize || &raw[32..48] != MAGIC {
            return None;
        }
        let u64_at = |i: usize| u64::from_le_bytes(raw[i..i + 8].try_into().unwrap());
        Some(Footer {
            app_len: u64_at(0),
            payload_len: u64_at(8),
            unpacked: u64_at(16),
            files: u32::from_le_bytes(raw[24..28].try_into().unwrap()),
        })
    }
}

/// The PE security directory (where an Authenticode signature is recorded): the
/// directory entry's file offset and the signature's (offset, size) as recorded,
/// (0, 0) when unsigned. None when `file` isn't a PE image.
pub fn security_dir(file: &mut (impl Read + Seek)) -> io::Result<Option<(u64, u64, u64)>> {
    let read_at = |file: &mut dyn ReadSeek, at: u64, buf: &mut [u8]| -> io::Result<()> {
        file.seek(SeekFrom::Start(at))?;
        file.read_exact(buf)
    };
    let mut b4 = [0u8; 4];
    let mut b2 = [0u8; 2];
    let found = (|| -> io::Result<Option<(u64, u64, u64)>> {
        read_at(file, 0, &mut b2)?;
        if &b2 != b"MZ" {
            return Ok(None);
        }
        read_at(file, 0x3c, &mut b4)?;
        let pe_at = u32::from_le_bytes(b4) as u64;
        read_at(file, pe_at, &mut b4)?;
        if &b4 != b"PE\0\0" {
            return Ok(None);
        }
        let optional = pe_at + 24;
        read_at(file, optional, &mut b2)?;
        // Data directories start at 96 (PE32) or 112 (PE32+); the security one is the fifth.
        let dirs = match u16::from_le_bytes(b2) {
            0x10b => optional + 96,
            0x20b => optional + 112,
            _ => return Ok(None),
        };
        let mut entry = [0u8; 8];
        read_at(file, dirs + 4 * 8, &mut entry)?;
        let at = u32::from_le_bytes(entry[0..4].try_into().unwrap()) as u64;
        let size = u32::from_le_bytes(entry[4..8].try_into().unwrap()) as u64;
        Ok(Some((dirs + 4 * 8, at, size)))
    })();
    Ok(found.unwrap_or(None))
}

/// Where the file's own data ends: before a trailing Authenticode signature
/// (the PE security directory), else the file's length.
pub fn data_end(file: &mut (impl Read + Seek)) -> io::Result<u64> {
    let len = file.seek(SeekFrom::End(0))?;
    Ok(match security_dir(file)? {
        Some((_, at, size)) if at > 0 && size > 0 && at + size == len => at,
        _ => len,
    })
}

/// The installed teacode-ui.exe is the setup's first `app_len` bytes. When the setup
/// was signed, its header records a signature past those bytes: clear that entry so
/// the copy is a plain unsigned image rather than one with a broken signature.
pub fn clear_dangling_signature(exe: &Path) -> io::Result<bool> {
    let mut file = std::fs::OpenOptions::new().read(true).write(true).open(exe)?;
    let len = file.seek(SeekFrom::End(0))?;
    match security_dir(&mut file)? {
        Some((entry_at, at, size)) if (at, size) != (0, 0) && at + size > len => {
            use std::io::Write;
            file.seek(SeekFrom::Start(entry_at))?;
            file.write_all(&[0u8; 8])?;
            Ok(true)
        }
        _ => Ok(false),
    }
}

trait ReadSeek: Read + Seek {}
impl<T: Read + Seek> ReadSeek for T {}

/// The footer of the setup at `path`, when it carries a payload.
pub fn read_footer(path: &Path) -> io::Result<Option<Footer>> {
    let mut file = File::open(path)?;
    let signed_end = data_end(&mut file)?;
    // A signer pads the file to 8 bytes before the signature: look past up to 7 zeros.
    for pad in 0..8u64 {
        let Some(end) = signed_end.checked_sub(pad) else { break };
        if end < FOOTER_LEN {
            break;
        }
        file.seek(SeekFrom::Start(end - FOOTER_LEN))?;
        let mut raw = [0u8; FOOTER_LEN as usize + 7];
        let raw = &mut raw[..FOOTER_LEN as usize + pad as usize];
        file.read_exact(raw)?;
        let (raw, padding) = raw.split_at(FOOTER_LEN as usize);
        if padding.iter().any(|&b| b != 0) {
            break;
        }
        let Some(footer) = Footer::decode(raw) else { continue };
        let consistent = footer.app_len >= 1024
            && footer.app_len.checked_add(footer.payload_len).and_then(|n| n.checked_add(FOOTER_LEN)) == Some(end);
        return Ok(consistent.then_some(footer));
    }
    Ok(None)
}

/// A relative, `/`-separated path with no `..`, root, drive or empty parts.
pub fn safe_relative(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.contains(':')
        && path.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}

/// Reads the payload of the setup at `path`, handing each file to `on_file`
/// with a reader over exactly its bytes. `on_file` must read them all.
pub fn unpack(
    path: &Path,
    footer: &Footer,
    mut on_file: impl FnMut(&str, u64, &mut dyn Read) -> io::Result<()>,
) -> io::Result<u32> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(footer.app_len))?;
    let stream = BufReader::with_capacity(1 << 20, file.take(footer.payload_len));
    unpack_stream(flate2::read::ZlibDecoder::new(stream), &mut on_file)
}

fn bad(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

/// The records of an already-inflated payload.
pub fn unpack_stream(
    mut r: impl Read,
    on_file: &mut dyn FnMut(&str, u64, &mut dyn Read) -> io::Result<()>,
) -> io::Result<u32> {
    let mut count = 0u32;
    loop {
        let mut kind = [0u8; 1];
        r.read_exact(&mut kind)?;
        match kind[0] {
            b'E' => return Ok(count),
            b'F' => {}
            other => return Err(bad(format!("unknown payload record {other:#x}"))),
        }
        let mut b2 = [0u8; 2];
        r.read_exact(&mut b2)?;
        let n = u16::from_le_bytes(b2) as usize;
        if n == 0 || n > MAX_PATH {
            return Err(bad("bad path length in payload"));
        }
        let mut name = vec![0u8; n];
        r.read_exact(&mut name)?;
        let name = String::from_utf8(name).map_err(|_| bad("payload path is not UTF-8"))?;
        if !safe_relative(&name) {
            return Err(bad(format!("unsafe payload path {name:?}")));
        }
        let mut b8 = [0u8; 8];
        r.read_exact(&mut b8)?;
        let size = u64::from_le_bytes(b8);
        let mut body = (&mut r).take(size);
        on_file(&name, size, &mut body)?;
        if body.limit() != 0 {
            // The handler didn't read it all: skip the rest so the next record lines up.
            io::copy(&mut body, &mut io::sink())?;
        }
        count += 1;
    }
}

/// The record stream for `files` (tests; `scripts/release.ts` writes the real one).
#[cfg(test)]
pub fn pack_records(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    for (name, data) in files {
        out.push(b'F');
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(&(data.len() as u64).to_le_bytes());
        out.extend_from_slice(data);
    }
    out.push(b'E');
    out
}

/// A whole setup file: `app` with `files` packed after it (tests).
#[cfg(test)]
pub fn build_setup(app: &[u8], files: &[(&str, &[u8])]) -> Vec<u8> {
    use std::io::Write;
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    z.write_all(&pack_records(files)).unwrap();
    let payload = z.finish().unwrap();
    let footer = Footer {
        app_len: app.len() as u64,
        payload_len: payload.len() as u64,
        unpacked: files.iter().map(|(_, d)| d.len() as u64).sum(),
        files: files.len() as u32,
    };
    let mut out = app.to_vec();
    out.extend_from_slice(&payload);
    out.extend_from_slice(&footer.encode());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("teacode-payload-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn footer_round_trips() {
        let f = Footer { app_len: 5_000_000, payload_len: 123, unpacked: 9_999, files: 7 };
        assert_eq!(Footer::decode(&f.encode()), Some(f));
        let mut bad = f.encode();
        bad[40] ^= 1;
        assert_eq!(Footer::decode(&bad), None);
    }

    #[test]
    fn paths_must_stay_inside() {
        for ok in ["teacode-daemon.exe", "pwa/index.html", "pwa/assets/a.js"] {
            assert!(safe_relative(ok), "{ok}");
        }
        for bad in ["", "/etc/x", "../x", "pwa/../../x", "C:/x", "a\\b", "a//b", "./a"] {
            assert!(!safe_relative(bad), "{bad}");
        }
    }

    #[test]
    fn a_setup_unpacks_and_a_plain_exe_has_no_payload() {
        let dir = scratch("unpack");
        let app = vec![0x4du8; 4096];
        let setup = dir.join("setup.exe");
        std::fs::write(&setup, build_setup(&app, &[("teacode-daemon.exe", b"daemon"), ("pwa/index.html", b"<html>")])).unwrap();
        let footer = read_footer(&setup).unwrap().expect("footer");
        assert_eq!(footer.app_len, 4096);
        assert_eq!(footer.files, 2);
        assert_eq!(footer.unpacked, 12);
        let mut seen = Vec::new();
        let n = unpack(&setup, &footer, |name, size, r| {
            let mut body = Vec::new();
            r.read_to_end(&mut body)?;
            assert_eq!(body.len() as u64, size);
            seen.push((name.to_string(), body));
            Ok(())
        })
        .unwrap();
        assert_eq!(n, 2);
        assert_eq!(seen[0], ("teacode-daemon.exe".to_string(), b"daemon".to_vec()));
        assert_eq!(seen[1], ("pwa/index.html".to_string(), b"<html>".to_vec()));

        let plain = dir.join("plain.exe");
        std::fs::write(&plain, &app).unwrap();
        assert_eq!(read_footer(&plain).unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_handler_that_reads_nothing_still_moves_on() {
        let records = pack_records(&[("a", b"12345"), ("b", b"xy")]);
        let mut names = Vec::new();
        unpack_stream(&records[..], &mut |name, _, _| {
            names.push(name.to_string());
            Ok(())
        })
        .unwrap();
        assert_eq!(names, ["a", "b"]);
    }

    #[test]
    fn an_unsafe_path_is_refused() {
        let records = pack_records(&[("../evil", b"x")]);
        let err = unpack_stream(&records[..], &mut |_, _, _| Ok(())).unwrap_err();
        assert!(err.to_string().contains("unsafe"));
    }

    #[test]
    fn data_end_stops_before_a_trailing_signature() {
        // A minimal PE32+ header whose security directory covers the last 16 bytes.
        let mut pe = vec![0u8; 512];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        pe[64..68].copy_from_slice(b"PE\0\0");
        let optional = 64 + 24;
        pe[optional..optional + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        let sec = optional + 112 + 32;
        pe[sec..sec + 4].copy_from_slice(&496u32.to_le_bytes());
        pe[sec + 4..sec + 8].copy_from_slice(&16u32.to_le_bytes());
        assert_eq!(data_end(&mut std::io::Cursor::new(&pe)).unwrap(), 496);
        // Unsigned: the whole file.
        pe[sec..sec + 8].fill(0);
        assert_eq!(data_end(&mut std::io::Cursor::new(&pe)).unwrap(), 512);
    }

    /// A 4 KiB PE32+ image (unsigned) and the offset of its security directory entry.
    fn tiny_pe() -> (Vec<u8>, usize) {
        let mut pe = vec![0u8; 4096];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        pe[64..68].copy_from_slice(b"PE\0\0");
        let optional = 64 + 24;
        pe[optional..optional + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        (pe, optional + 112 + 32)
    }

    /// What a signer does: pad to 8 bytes, append the signature, record it in the header.
    fn sign(file: &mut Vec<u8>, sec: usize) {
        while file.len() % 8 != 0 {
            file.push(0);
        }
        let at = file.len() as u32;
        file.extend_from_slice(&[0xAB; 40]);
        file[sec..sec + 4].copy_from_slice(&at.to_le_bytes());
        file[sec + 4..sec + 8].copy_from_slice(&40u32.to_le_bytes());
    }

    #[test]
    fn a_signed_setup_still_finds_its_payload_and_installs_a_clean_copy() {
        let dir = scratch("signed");
        let (app, sec) = tiny_pe();
        let mut setup = build_setup(&app, &[("teacode-daemon.exe", b"daemon"), ("pwa/index.html", b"<html>")]);
        if setup.len() % 8 == 0 {
            // Make the signer pad: the case that moves the footer off the data's end.
            setup = build_setup(&app, &[("teacode-daemon.exe", b"daemon!"), ("pwa/index.html", b"<html>")]);
        }
        assert_ne!(setup.len() % 8, 0);
        sign(&mut setup, sec);
        let path = dir.join("setup.exe");
        std::fs::write(&path, &setup).unwrap();
        let footer = read_footer(&path).unwrap().expect("footer past the padding");
        assert_eq!(footer.app_len, 4096);
        assert_eq!(footer.files, 2);
        let n = unpack(&path, &footer, |_, _, r| io::copy(r, &mut io::sink()).map(|_| ())).unwrap();
        assert_eq!(n, 2);

        // The installed copy: the first app_len bytes, whose header still points at the
        // setup's signature.
        let exe = dir.join("teacode-ui.exe");
        std::fs::write(&exe, &setup[..4096]).unwrap();
        assert!(clear_dangling_signature(&exe).unwrap());
        assert_eq!(std::fs::read(&exe).unwrap(), app);
        assert!(!clear_dangling_signature(&exe).unwrap(), "already clean");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn padding_that_isnt_zero_is_not_a_footer() {
        let dir = scratch("junk");
        let (app, _) = tiny_pe();
        let mut setup = build_setup(&app, &[("a", b"1")]);
        setup.push(7);
        let path = dir.join("setup.exe");
        std::fs::write(&path, &setup).unwrap();
        assert_eq!(read_footer(&path).unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
