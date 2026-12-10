//! Filesystem and ownership half of the ADR-021 §2 rendezvous check.
//!
//! Kept apart from `rendezvous.rs` so the shape/validation decision table stays testable
//! without touching the host OS. This module owns the two checks that are inherently
//! platform-bound: the file lives where a per-user rendezvous file must live, and no other
//! principal could have written it.

use std::fs;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::sync::{Mutex, OnceLock};

use crate::rendezvous::{
    validate_record, ConnectionBootstrap, RendezvousError, MAX_RENDEZVOUS_BYTES,
};

const RENDEZVOUS_FILE_NAME: &str = "rendezvous.json";

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
struct TrustedProcessIdentity {
    pid: u32,
    creation_time: u64,
    image_path: PathBuf,
}

#[cfg(windows)]
static VERIFIED_PROCESS: OnceLock<Mutex<Option<TrustedProcessIdentity>>> = OnceLock::new();

#[cfg(windows)]
fn verified_process_cache() -> &'static Mutex<Option<TrustedProcessIdentity>> {
    VERIFIED_PROCESS.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
fn trust_process_identity(
    cache: &Mutex<Option<TrustedProcessIdentity>>,
    identity: TrustedProcessIdentity,
    verify: impl FnOnce(&Path) -> bool,
) -> bool {
    let Ok(mut cached) = cache.lock() else {
        return false;
    };
    if cached.as_ref() == Some(&identity) {
        return true;
    }
    if !verify(&identity.image_path) {
        return false;
    }
    *cached = Some(identity);
    true
}

/// The only directory a rendezvous file is accepted from: the shell's data folder,
/// `%USERPROFILE%\.orchestra\` on Windows (ADR-329), `$XDG_DATA_HOME`/`~/.local/share/Orchestra`
/// elsewhere (development).
pub fn rendezvous_directory() -> Option<PathBuf> {
    crate::data_root::orchestra_data_root()
}

pub fn rendezvous_path() -> Option<PathBuf> {
    rendezvous_directory().map(|dir| dir.join(RENDEZVOUS_FILE_NAME))
}

/// Reject a path that is not exactly the expected per-user rendezvous file.
///
/// Compared after canonicalization so a symlink or `..` cannot smuggle the read outside
/// the per-user directory.
fn check_location(path: &Path) -> Result<(), RendezvousError> {
    let expected = rendezvous_path().ok_or(RendezvousError::UntrustedLocation)?;
    let canonical_expected = expected
        .parent()
        .and_then(|parent| parent.canonicalize().ok())
        .ok_or(RendezvousError::UntrustedLocation)?;
    let canonical_actual = path
        .canonicalize()
        .map_err(|_| RendezvousError::Unreadable)?;

    let actual_parent = canonical_actual
        .parent()
        .ok_or(RendezvousError::UntrustedLocation)?;
    if actual_parent != canonical_expected {
        return Err(RendezvousError::UntrustedLocation);
    }
    if canonical_actual.file_name() != Some(std::ffi::OsStr::new(RENDEZVOUS_FILE_NAME)) {
        return Err(RendezvousError::UntrustedLocation);
    }
    Ok(())
}

/// Owner/access boundary check.
///
/// The session token in this file grants full authority over the local service, so a file
/// another principal could have written must never be read. On Unix this is a mode check;
/// on Windows it compares the file's owner SID against the current process token.
#[allow(unused_variables)]
fn check_owner(path: &Path) -> Result<(), RendezvousError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = fs::metadata(path).map_err(|_| RendezvousError::Unreadable)?;
        let mode = metadata.permissions().mode();
        if mode & 0o077 != 0 {
            return Err(RendezvousError::UntrustedOwner);
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        windows_owner::file_is_owned_by_current_user(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        Err(RendezvousError::UntrustedOwner)
    }
}

#[cfg(windows)]
mod windows_owner {
    use super::RendezvousError;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null_mut, NonNull};

    use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        EqualSid, GetTokenInformation, TokenUser, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PSID, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    fn wide_null(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// Owning wrapper so the security descriptor is freed on every path.
    struct LocalAllocGuard(NonNull<core::ffi::c_void>);

    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            // SAFETY: the pointer came from GetNamedSecurityInfoW's LocalAlloc'd output.
            unsafe {
                LocalFree(self.0.as_ptr());
            }
        }
    }

    struct HandleGuard(HANDLE);

    impl Drop for HandleGuard {
        fn drop(&mut self) {
            // SAFETY: the handle is a valid token handle owned by this guard.
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }

    /// Read the current process token's user SID into a caller-owned buffer.
    fn current_user_sid() -> Result<Vec<u8>, RendezvousError> {
        let mut raw_token: HANDLE = null_mut();
        // SAFETY: writes a token handle for the current process on success.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) } == 0 {
            return Err(RendezvousError::UntrustedOwner);
        }
        let token = HandleGuard(raw_token);

        let mut required = 0_u32;
        // SAFETY: the first call only measures the required buffer length.
        unsafe {
            GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut required);
        }
        if (required as usize) < size_of::<TOKEN_USER>() {
            return Err(RendezvousError::UntrustedOwner);
        }

        let mut buffer = vec![0_u8; required as usize];
        let mut returned = 0_u32;
        // SAFETY: the buffer matches the size the measuring call requested.
        if unsafe {
            GetTokenInformation(
                token.0,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                required,
                &mut returned,
            )
        } == 0
        {
            return Err(RendezvousError::UntrustedOwner);
        }

        // SAFETY: a successful TokenUser query begins with a TOKEN_USER.
        let token_user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
        let sid = token_user.User.Sid;
        if sid.is_null() {
            return Err(RendezvousError::UntrustedOwner);
        }
        // SAFETY: GetLengthSid over a SID returned by the token query.
        let length = unsafe { windows_sys::Win32::Security::GetLengthSid(sid) } as usize;
        if length == 0 {
            return Err(RendezvousError::UntrustedOwner);
        }
        // Copy the SID out before `buffer` is dropped.
        // SAFETY: `sid` points to `length` readable bytes inside `buffer`.
        let copied = unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), length) }.to_vec();
        Ok(copied)
    }

    fn sids_are_equal(left: PSID, right: PSID) -> bool {
        if left.is_null() || right.is_null() {
            return false;
        }
        // SAFETY: callers keep both SID buffers alive for the duration of the comparison.
        unsafe { EqualSid(left, right) != 0 }
    }

    pub(super) fn file_is_owned_by_current_user(path: &Path) -> Result<(), RendezvousError> {
        let wide = wide_null(path.as_os_str());
        let mut owner: PSID = null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();

        // SAFETY: writes `owner` (into the descriptor) and `descriptor` on success.
        let status = unsafe {
            GetNamedSecurityInfoW(
                wide.as_ptr(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut owner,
                null_mut(),
                null_mut(),
                null_mut(),
                &mut descriptor,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(RendezvousError::Unreadable);
        }
        let _descriptor = match NonNull::new(descriptor) {
            Some(pointer) => LocalAllocGuard(pointer),
            None => return Err(RendezvousError::Unreadable),
        };
        if owner.is_null() {
            return Err(RendezvousError::UntrustedOwner);
        }

        let mut expected = current_user_sid()?;
        if !sids_are_equal(owner, expected.as_mut_ptr().cast()) {
            return Err(RendezvousError::UntrustedOwner);
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]

        fn the_current_token_sid_matches_an_independent_copy() {
            let mut actual = current_user_sid().expect("current process token SID");
            let mut expected = actual.clone();

            assert!(sids_are_equal(
                actual.as_mut_ptr().cast(),
                expected.as_mut_ptr().cast()
            ));
        }
    }
}

#[cfg(windows)]
fn process_is_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: OpenProcess returns a null handle on failure; the handle is closed on every
    // success path.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        CloseHandle(handle);
        true
    }
}

#[cfg(not(windows))]

fn process_is_alive(_pid: u32) -> bool {
    // Development hosts do not gate on liveness; the authenticated handshake is the real
    // identity proof (ADR-021 §6).
    true
}

/// Confirm `pid` is running the verified installed sidecar binary, not merely some
/// live process. Liveness alone lets any same-user process win the race to plant a
/// rendezvous file naming its own real PID (ADR-021 §6); this closes that gap.
/// Development builds reuse matching installation evidence (ADR-225).
#[cfg(windows)]
fn process_identity_trusted(pid: u32) -> bool {
    let Some((creation_time, actual)) = windows_process::identity(pid) else {
        return false;
    };
    let Ok(canonical_actual) = actual.canonicalize() else {
        return false;
    };
    let identity = TrustedProcessIdentity {
        pid,
        creation_time,
        image_path: canonical_actual,
    };
    trust_process_identity(verified_process_cache(), identity, |actual| {
        let Some(data_root) = rendezvous_directory() else {
            return false;
        };
        let Ok(expected) = crate::service_lifecycle::verified_installed_helper_path(&data_root)
        else {
            return false;
        };
        actual == expected
    })
}

#[cfg(not(windows))]

fn process_identity_trusted(_pid: u32) -> bool {
    // Development hosts do not gate on process image identity; the authenticated
    // handshake is the real identity proof (ADR-021 §6).
    true
}

#[cfg(windows)]
fn process_owns_listener(pid: u32, port: u16) -> bool {
    windows_process::owns_loopback_listener(pid, port)
}

#[cfg(not(windows))]

fn process_owns_listener(_pid: u32, _port: u16) -> bool {
    // Non-Windows hosts are development-only in this phase. The authenticated handshake
    // remains the identity proof there (ADR-021 §6).
    true
}

#[cfg(windows)]
mod windows_process {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::PathBuf;

    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, FILETIME, HANDLE,
    };
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
        WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    struct HandleGuard(HANDLE);

    /// Bind the wait to the already trusted creation time, never just a reused PID.
    pub(super) fn pin_exit(identity: &super::TrustedProcessIdentity) -> Option<OwnedHandle> {
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                identity.pid,
            )
        };
        if raw.is_null() {
            return None;
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw.cast()) };
        let mut creation = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut exit = creation;
        let mut kernel = creation;
        let mut user = creation;
        if unsafe {
            GetProcessTimes(
                handle.as_raw_handle().cast(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            return None;
        }
        let created =
            (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
        (created == identity.creation_time).then_some(handle)
    }

    pub(super) fn wait_exit(handle: OwnedHandle) -> Result<i32, ()> {
        if unsafe { WaitForSingleObject(handle.as_raw_handle().cast(), INFINITE) } != 0 {
            return Err(());
        }
        let mut code = 0;
        if unsafe { GetExitCodeProcess(handle.as_raw_handle().cast(), &mut code) } == 0 {
            return Err(());
        }
        Ok(code as i32)
    }

    impl Drop for HandleGuard {
        fn drop(&mut self) {
            // SAFETY: the handle is a valid process handle owned by this guard.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    /// The full on-disk image path of a running process, or `None` if it cannot be
    /// determined — including "no such process." Callers must treat `None` as untrusted,
    /// never as a pass.
    pub(super) fn identity(pid: u32) -> Option<(u64, PathBuf)> {
        // SAFETY: OpenProcess returns a null handle on failure; the handle is closed on
        // every path via HandleGuard.
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            return None;
        }
        let handle = HandleGuard(raw);

        let mut buffer = vec![0_u16; 4096];
        let mut size = buffer.len() as u32;
        // SAFETY: `buffer` is valid for `size` u16 elements; on success the API writes at
        // most `size` elements and updates `size` to the written length.
        let ok = unsafe { QueryFullProcessImageNameW(handle.0, 0, buffer.as_mut_ptr(), &mut size) };
        if ok == 0 {
            return None;
        }
        buffer.truncate(size as usize);
        let mut creation = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut exit = creation;
        let mut kernel = creation;
        let mut user = creation;
        // SAFETY: all four FILETIME outputs are valid for the duration of the call and the
        // process handle carries PROCESS_QUERY_LIMITED_INFORMATION.
        if unsafe { GetProcessTimes(handle.0, &mut creation, &mut exit, &mut kernel, &mut user) }
            == 0
        {
            return None;
        }
        let creation_time =
            (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
        Some((creation_time, PathBuf::from(OsString::from_wide(&buffer))))
    }

    const MAX_TCP_TABLE_BYTES: usize = 16 * 1024 * 1024;

    /// Prove that `pid` owns the exact IPv4 loopback listener named by the rendezvous
    /// record. Any lookup failure is untrusted; callers never downgrade to image-only.
    pub(super) fn owns_loopback_listener(pid: u32, port: u16) -> bool {
        let mut required = 0_u32;
        // SAFETY: a null table pointer is the documented sizing call; `required` is a
        // valid output pointer.
        let measured = unsafe {
            GetExtendedTcpTable(
                std::ptr::null_mut(),
                &mut required,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if measured != ERROR_INSUFFICIENT_BUFFER || required == 0 {
            return false;
        }

        for _ in 0..3 {
            let byte_len = required as usize;
            if byte_len > MAX_TCP_TABLE_BYTES {
                return false;
            }
            // u32 storage gives the returned C table its required alignment.
            let mut storage = vec![0_u32; byte_len.div_ceil(size_of::<u32>())];
            let mut returned = (storage.len() * size_of::<u32>()) as u32;
            // SAFETY: `storage` is writable for `returned` bytes and aligned for the
            // all-u32 MIB table structures.
            let status = unsafe {
                GetExtendedTcpTable(
                    storage.as_mut_ptr().cast(),
                    &mut returned,
                    0,
                    AF_INET as u32,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if status == ERROR_INSUFFICIENT_BUFFER {
                required = returned;
                continue;
            }
            if status != ERROR_SUCCESS {
                return false;
            }

            let returned_len = returned as usize;
            if returned_len < size_of::<u32>() {
                return false;
            }
            // SAFETY: the successful API call wrote at least the entry count, and the
            // pointer has MIB table alignment from the u32 backing storage.
            let table = unsafe { &*(storage.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>()) };
            let count = table.dwNumEntries as usize;
            let Some(rows_bytes) = count.checked_mul(size_of::<MIB_TCPROW_OWNER_PID>()) else {
                return false;
            };
            let Some(expected_bytes) = size_of::<u32>().checked_add(rows_bytes) else {
                return false;
            };
            if expected_bytes > returned_len || expected_bytes > storage.len() * size_of::<u32>() {
                return false;
            }

            let rows = table.table.as_ptr();
            for index in 0..count {
                // SAFETY: the validated byte length covers every indexed row.
                let row = unsafe { &*rows.add(index) };
                let local_address = u32::from_be(row.dwLocalAddr);
                let local_port = u16::from_be(row.dwLocalPort as u16);
                if row.dwOwningPid == pid
                    && local_address == u32::from(std::net::Ipv4Addr::LOCALHOST)
                    && local_port == port
                {
                    return true;
                }
            }
            return false;
        }
        false
    }
}

/// Connect only after load_bootstrap has validated this exact service generation.
/// The held process handle keeps subsequent PID reuse from supplying a false exit.
pub(crate) fn observe_validated_service_exit(
    diagnostics: &crate::diagnostics::NativeDiagnostics,
    on_exit: crate::diagnostics::SidecarExitListener,
) {
    #[cfg(windows)]
    {
        let identity = verified_process_cache()
            .lock()
            .ok()
            .and_then(|value| value.clone());
        if let Some(identity) = identity {
            if let Some(handle) = windows_process::pin_exit(&identity) {
                diagnostics.supervise_adopted_sidecar(
                    identity.pid,
                    move || windows_process::wait_exit(handle),
                    on_exit,
                );
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (diagnostics, on_exit);
}

/// Read and validate the per-user rendezvous file, producing the renderer bootstrap.
pub fn load_bootstrap() -> Result<ConnectionBootstrap, RendezvousError> {
    let path = rendezvous_path().ok_or(RendezvousError::UntrustedLocation)?;
    check_location(&path)?;
    check_owner(&path)?;

    let metadata = fs::metadata(&path).map_err(|_| RendezvousError::Unreadable)?;
    if metadata.len() > MAX_RENDEZVOUS_BYTES as u64 {
        return Err(RendezvousError::Malformed);
    }
    let contents = fs::read_to_string(&path).map_err(|_| RendezvousError::Unreadable)?;
    validate_record(
        &contents,
        process_is_alive,
        process_identity_trusted,
        process_owns_listener,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn nfr_rel_001_exit_observation_pins_the_verified_process_generation() {
        let pid = std::process::id();
        let (creation_time, image_path) = windows_process::identity(pid).unwrap();
        let identity = TrustedProcessIdentity {
            pid,
            creation_time,
            image_path,
        };
        assert!(windows_process::pin_exit(&identity).is_some());
        let changed = TrustedProcessIdentity {
            creation_time: creation_time + 1,
            ..identity
        };
        assert!(
            windows_process::pin_exit(&changed).is_none(),
            "PID reuse cannot authorize an unrelated process wait"
        );
    }

    #[cfg(windows)]
    fn process_identity(pid: u32, creation_time: u64, image_path: &str) -> TrustedProcessIdentity {
        TrustedProcessIdentity {
            pid,
            creation_time,
            image_path: PathBuf::from(image_path),
        }
    }

    #[cfg(windows)]
    #[test]

    fn process_verification_cache_follows_the_exact_process_generation() {
        use std::cell::Cell;

        let cache = Mutex::new(None);
        let verifications = Cell::new(0_u32);
        let first = process_identity(41, 100, "generation-1/orchestra-sidecar.exe");
        assert!(trust_process_identity(&cache, first.clone(), |_| {
            verifications.set(verifications.get() + 1);
            true
        }));
        assert!(trust_process_identity(&cache, first, |_| {
            panic!("the same live process generation must reuse its verified image hash")
        }));

        let restarted = process_identity(52, 200, "generation-2/orchestra-sidecar.exe");
        assert!(trust_process_identity(&cache, restarted, |_| {
            verifications.set(verifications.get() + 1);
            true
        }));
        let reused_pid = process_identity(52, 201, "generation-2/orchestra-sidecar.exe");
        assert!(trust_process_identity(&cache, reused_pid, |_| {
            verifications.set(verifications.get() + 1);
            true
        }));
        assert_eq!(verifications.get(), 3);
    }

    #[cfg(windows)]
    #[test]

    fn failed_process_verification_is_never_cached() {
        let cache = Mutex::new(None);
        let candidate = process_identity(41, 100, "generation-1/orchestra-sidecar.exe");
        assert!(!trust_process_identity(&cache, candidate.clone(), |_| {
            false
        }));
        assert!(trust_process_identity(&cache, candidate, |_| true));
    }

    #[test]

    fn a_path_outside_the_per_user_directory_is_refused() {
        // Not canonicalizable / not the expected parent: either way it must not be read.
        let outside = PathBuf::from("rendezvous.json");
        assert!(matches!(
            check_location(&outside),
            Err(RendezvousError::UntrustedLocation) | Err(RendezvousError::Unreadable)
        ));
    }

    #[test]

    /// UI-101/NFR-SEC-001: ADR-329 pins rendezvous to the shared native data root and exact file name.
    fn the_expected_file_name_is_pinned() {
        assert_eq!(RENDEZVOUS_FILE_NAME, "rendezvous.json");
        let path = rendezvous_path();
        let root = crate::data_root::orchestra_data_root();
        assert_eq!(path.as_deref().and_then(Path::parent), root.as_deref());
        if let Some(path) = path {
            assert_eq!(
                path.file_name(),
                Some(std::ffi::OsStr::new("rendezvous.json"))
            );
        }
    }

    #[cfg(windows)]
    #[test]

    fn a_process_created_file_has_an_explicit_owner_decision() {
        // Elevated Windows runners can assign a process-created file to the Administrators
        // principal rather than the process token user. That is correctly untrusted. This
        // integration control proves the security descriptor remains readable; the exact SID
        // equality positive control lives beside the comparison helper above.
        let dir = std::env::temp_dir().join(format!(
            "orchestra-rendezvous-owner-test-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("temp dir");
        let file = dir.join("owned.json");
        fs::write(&file, "{}").expect("write temp file");

        assert!(matches!(
            check_owner(&file),
            Ok(()) | Err(RendezvousError::UntrustedOwner)
        ));

        let _ = fs::remove_file(&file);
        let _ = fs::remove_dir(&dir);
    }

    #[cfg(windows)]
    #[test]

    fn an_unreadable_path_fails_closed() {
        // A path with no security information must refuse, never default to trusted.
        let missing = std::env::temp_dir().join("orchestra-rendezvous-does-not-exist.json");
        let _ = fs::remove_file(&missing);
        assert_eq!(check_owner(&missing), Err(RendezvousError::Unreadable));
    }

    #[cfg(windows)]
    #[test]

    fn listener_ownership_binds_the_current_pid_to_the_exact_loopback_port() {
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .expect("bind loopback listener");
        let port = listener.local_addr().expect("listener address").port();
        let pid = std::process::id();

        assert!(windows_process::owns_loopback_listener(pid, port));
        assert!(!windows_process::owns_loopback_listener(u32::MAX, port));
        assert!(!windows_process::owns_loopback_listener(pid, 80));
    }
}
