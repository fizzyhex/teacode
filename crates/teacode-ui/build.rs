fn main() {
    // `main.rs` reads it with `option_env!`: a new commit must rebuild.
    println!("cargo:rerun-if-env-changed=TEACODE_BUILD_COMMIT");
    embed_scenes();
    #[cfg(target_os = "windows")]
    embed_windows_resources();
}

/// Writes `scenes.rs` for src/scene.rs: the new-session scenes in `assets/scenes`, compiled in.
/// One that isn't there is `None` (the home view then keeps the plain backdrop), so the art can
/// change without the code.
fn embed_scenes() {
    use std::path::PathBuf;

    let dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("assets/scenes");
    println!("cargo:rerun-if-changed={}", dir.display());
    let rows: String = ["dawn", "forest", "coast", "evening", "dusk", "night"]
        .iter()
        .map(|name| {
            let path = dir.join(format!("{name}.svg"));
            if path.is_file() {
                format!("    Some(include_bytes!({:?})),\n", path.display().to_string())
            } else {
                println!("cargo:warning=no {name}.svg in assets/scenes: that scene stays blank");
                "    None,\n".to_string()
            }
        })
        .collect();
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("scenes.rs");
    std::fs::write(out, format!("static SCENE_SVGS: [Option<&[u8]>; 6] = [\n{rows}];\n")).expect("failed to write scenes.rs");
}

/// The PE version resource: product name "teacode" and the crate's version, like the
/// daemon's (`packages/daemon/src/mesh/daemon-build.ts`). Code signing (SignPath) wants
/// every signed binary to carry the same product name and version.
#[cfg(target_os = "windows")]
fn version_info(version: &str) -> String {
    let mut nums: Vec<u16> = version
        .split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .take(4)
        .map(|s| s.parse().unwrap_or(0))
        .collect();
    nums.resize(4, 0);
    let nums: Vec<String> = nums.iter().map(|n| n.to_string()).collect();
    let (dotted, version) = (nums.join(","), nums.join("."));
    let version = version.as_str();
    let strings = [
        ("CompanyName", "fizzyhex"),
        ("FileDescription", "teacode"),
        ("FileVersion", version),
        ("InternalName", "teacode-ui"),
        ("LegalCopyright", "Copyright (c) 2026 fizzyhex"),
        ("OriginalFilename", "teacode-ui.exe"),
        ("ProductName", "teacode"),
        ("ProductVersion", version),
    ]
    .iter()
    .map(|(k, v)| format!("      VALUE \"{k}\", \"{v}\"\n"))
    .collect::<String>();
    format!(
        "1 VERSIONINFO\nFILEVERSION {dotted}\nPRODUCTVERSION {dotted}\nFILEOS 0x40004\nFILETYPE 0x1\nBEGIN\n  \
         BLOCK \"StringFileInfo\"\n  BEGIN\n    BLOCK \"040904B0\"\n    BEGIN\n{strings}    END\n  END\n  \
         BLOCK \"VarFileInfo\"\n  BEGIN\n    VALUE \"Translation\", 0x409, 1200\n  END\nEND\n"
    )
}

#[cfg(target_os = "windows")]
fn embed_windows_resources() {
    use std::path::PathBuf;

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let ico = manifest_dir.join("../../assets/icon/teacode.ico");
    println!("cargo:rerun-if-changed={}", ico.display());

    let mut rc = version_info(&std::env::var("CARGO_PKG_VERSION").unwrap());
    if ico.exists() {
        // Forward slashes work cleanly in both rc.exe and llvm-rc without backslash escaping issues.
        let ico_rc = ico.to_string_lossy().replace('\\', "/");
        rc.insert_str(0, &format!("1 ICON \"{ico_rc}\"\n"));
    } else {
        println!(
            "cargo:warning=teacode.ico not found at {}; run `python scripts/icon/make_icon.py`",
            ico.display()
        );
    }

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let rc_path = out_dir.join("teacode.rc");
    std::fs::write(&rc_path, rc).expect("failed to write teacode.rc");

    embed_resource::compile(&rc_path, embed_resource::NONE)
        .manifest_optional()
        .expect("failed to compile Windows resources");
}
