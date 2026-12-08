fn main() {
    // `main.rs` reads it with `option_env!`: a new commit must rebuild.
    println!("cargo:rerun-if-env-changed=TEACODE_BUILD_COMMIT");
    #[cfg(target_os = "windows")]
    embed_windows_icon();
}

#[cfg(target_os = "windows")]
fn embed_windows_icon() {
    use std::path::PathBuf;

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let ico = manifest_dir.join("../../assets/icon/teacode.ico");
    println!("cargo:rerun-if-changed={}", ico.display());

    if !ico.exists() {
        println!(
            "cargo:warning=teacode.ico not found at {}; run `python scripts/icon/make_icon.py`",
            ico.display()
        );
        return;
    }

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let rc_path = out_dir.join("teacode.rc");
    // Forward slashes work cleanly in both rc.exe and llvm-rc without backslash escaping issues.
    let ico_rc = ico.to_string_lossy().replace('\\', "/");
    std::fs::write(&rc_path, format!("1 ICON \"{ico_rc}\"\n"))
        .expect("failed to write teacode.rc");

    embed_resource::compile(&rc_path, embed_resource::NONE)
        .manifest_optional()
        .expect("failed to compile Windows icon resource");
}
