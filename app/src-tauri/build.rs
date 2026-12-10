//! Build-time Tauri integration and rebuild triggers for embedded release trust roots.

/// Rerun Tauri’s build step when any configured release certificate fingerprint changes.
fn main() {
    println!("cargo:rerun-if-env-changed=ORCHESTRA_RELEASE_ROOT_SHA256");
    println!("cargo:rerun-if-env-changed=ORCHESTRA_RELEASE_STABLE_CERT_SHA256");
    println!("cargo:rerun-if-env-changed=ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256");
    tauri_build::build()
}
