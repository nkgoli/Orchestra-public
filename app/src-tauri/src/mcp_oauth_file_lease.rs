//! A private account-store file lease. No credential bytes or arbitrary filesystem operations cross this helper.
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub fn run(arguments: &[std::ffi::OsString]) -> i32 {
    let [root, account] = arguments else {
        return 64;
    };
    let root = PathBuf::from(root);
    let Some(account) = account.to_str() else {
        return 64;
    };
    if !root.is_absolute() || !valid_account(account) {
        return 64;
    }
    match hold(&root, account) {
        Ok(()) => 0,
        Err(()) => 1,
    }
}

fn valid_account(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}

#[cfg(windows)]
fn hold(root: &Path, account: &str) -> Result<(), ()> {
    let pins = acquire(root, account)?;
    std::io::stdout()
        .write_all(b"{\"protocol\":\"orchestra.mcp-oauth-lease.v1\",\"ready\":true}\n")
        .map_err(|_| ())?;
    std::io::stdout().flush().map_err(|_| ())?;
    // EOF also releases custody after an adapter crash; no stale PID lock repair.
    let mut bytes = [0_u8; 1];
    loop {
        match std::io::stdin().read(&mut bytes) {
            Ok(0) => break,
            Ok(_) => (),
            Err(_) => return Err(()),
        }
    }
    drop(pins);
    Ok(())
}

#[cfg(windows)]
fn acquire(root: &Path, account: &str) -> Result<Vec<std::fs::File>, ()> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    // Pin each directory against rename/reparse substitution for the entire lease.
    let mut pins = Vec::new();
    for ancestor in root.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let directory = OpenOptions::new()
            .read(true)
            .share_mode(3)
            .custom_flags(0x02000000 | 0x00200000)
            .open(ancestor)
            .map_err(|_| ())?;
        let metadata = directory.metadata().map_err(|_| ())?;
        if !metadata.is_dir() || metadata.file_attributes() & 0x400 != 0 {
            return Err(());
        }
        pins.push(directory);
    }
    let account_file = root.join(format!("{account}.lock"));
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .custom_flags(0x00200000)
        .open(account_file)
        .map_err(|_| ())?;
    let metadata = file.metadata().map_err(|_| ())?;
    if !metadata.is_file() || metadata.file_attributes() & 0x400 != 0 {
        return Err(());
    }
    pins.push(file);
    Ok(pins)
}

#[cfg(not(windows))]
fn hold(_root: &Path, _account: &str) -> Result<(), ()> {
    Err(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nfr_sec_001_account_names_cannot_escape_the_fixed_store() {
        assert!(valid_account("00000000-0000-4000-8000-000000000001"));
        for invalid in [
            "../account",
            "account",
            "00000000-0000-4000-8000-00000000000/",
            "00000000-0000-4000-8000-00000000000Z",
        ] {
            assert!(!valid_account(invalid));
        }
    }
    #[cfg(windows)]
    #[test]
    fn nfr_sec_001_native_custody_is_exclusive_and_pins_the_directory_until_release() {
        let root =
            std::env::temp_dir().join(format!("orchestra-oauth-lease-test-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let account = "00000000-0000-4000-8000-000000000001";
        let lease = acquire(&root, account).unwrap();
        assert!(acquire(&root, account).is_err());
        assert!(std::fs::rename(&root, root.with_extension("moved")).is_err());
        drop(lease);
        drop(acquire(&root, account).unwrap());
        std::fs::remove_dir_all(root).unwrap();
    }
}
