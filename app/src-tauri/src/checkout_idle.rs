//! Read-only, release-owned observation before optional checkout archival.
//!
//! Known process CWD references are busy. Otherwise every real directory must
//! admit an exclusive DELETE-access handle: this observes sharing only, never
//! deletes. That scoped proof also covers unreadable processes; an incomplete
//! proof defers cleanup, never a Task. The caller still owns the physical lease
//! and atomic quarantine rename, which refuses a CWD acquired after this probe.

use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::io::{Read, Write};

const REQUEST_SCHEMA: &str = "orchestra.checkout-idle-probe.v1";
const OBSERVATION_SCHEMA: &str = "orchestra.checkout-idle-observation.v1";
const MAX_INPUT: u64 = 32 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    schema_version: String,
    workspace_root: String,
    project_root: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Observation {
    schema_version: &'static str,
    idle: bool,
    unknown: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

impl Observation {
    fn unknown() -> Self {
        Self {
            schema_version: OBSERVATION_SCHEMA,
            idle: false,
            unknown: true,
            reason: None,
        }
    }

    #[cfg(all(windows, target_arch = "x86_64"))]
    fn deferred(reason: &'static str) -> Self {
        Self {
            reason: Some(reason),
            ..Self::unknown()
        }
    }

    fn busy() -> Self {
        Self {
            schema_version: OBSERVATION_SCHEMA,
            idle: false,
            unknown: false,
            reason: None,
        }
    }

    fn idle() -> Self {
        Self {
            schema_version: OBSERVATION_SCHEMA,
            idle: true,
            unknown: false,
            reason: None,
        }
    }
}

/// Recognize only this headless mode, before starting the Tauri application.
pub fn command(arguments: &[OsString]) -> Option<i32> {
    let valid_shape = command_shape(arguments)?;
    let observation = if valid_shape {
        let mut bytes = Vec::new();
        match std::io::stdin().take(MAX_INPUT + 1).read_to_end(&mut bytes) {
            Ok(_) if bytes.len() as u64 <= MAX_INPUT => observe_bytes(&bytes),
            _ => Observation::unknown(),
        }
    } else {
        Observation::unknown()
    };
    // A closed, content-free result even for invalid input. The caller merely
    // skips optional cleanup; no arguments, paths, PIDs or process text escape.
    let encoded = serde_json::to_vec(&observation).unwrap_or_default();
    let mut output = std::io::stdout().lock();
    let _ = output
        .write_all(&encoded)
        .and_then(|_| output.write_all(b"\n"));
    Some(0)
}

fn command_shape(arguments: &[OsString]) -> Option<bool> {
    match arguments.first()?.to_str()? {
        "--checkout-idle-probe" => Some(arguments.len() == 1),
        // Older native copies already recognize this outer mode and reject its
        // missing supervisor arguments; they cannot accidentally open a GUI.
        "--supervise-acp-runtime" if arguments.get(1)?.to_str()? == "--checkout-idle-probe" => {
            Some(arguments.len() == 2)
        }
        _ => None,
    }
}

fn observe_bytes(bytes: &[u8]) -> Observation {
    let Ok(request) = serde_json::from_slice::<Request>(bytes) else {
        return Observation::unknown();
    };
    if request.schema_version != REQUEST_SCHEMA {
        return Observation::unknown();
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    return windows::observe(request).unwrap_or_else(|_| Observation::unknown());
    #[cfg(not(all(windows, target_arch = "x86_64")))]
    {
        let _ = (request.workspace_root, request.project_root);
        Observation::unknown()
    }
}

#[cfg(any(all(windows, target_arch = "x86_64"), test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProcessState {
    Clear,
    Busy,
    Unknown,
}

#[cfg(test)]
fn combine(states: impl IntoIterator<Item = ProcessState>) -> Observation {
    let mut unknown = false;
    for state in states {
        match state {
            ProcessState::Busy => return Observation::busy(),
            ProcessState::Unknown => unknown = true,
            ProcessState::Clear => {}
        }
    }
    if unknown {
        Observation::unknown()
    } else {
        Observation::idle()
    }
}

#[cfg(all(windows, target_arch = "x86_64"))]
mod windows {
    use super::{Observation, ProcessState, Request};
    use std::ffi::{c_void, OsStr, OsString};
    use std::fs;
    use std::mem::{size_of, size_of_val};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::MetadataExt;
    use std::path::{Component, Path, PathBuf, Prefix};
    use std::ptr::null_mut;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES,
        ERROR_SHARING_VIOLATION, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::Globalization::CompareStringOrdinal;
    use windows_sys::Win32::Security::{
        EqualSid, GetLengthSid, GetTokenInformation, IsValidSid, TokenUser, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FileIdBothDirectoryInfo, FileIdBothDirectoryRestartInfo,
        GetFileInformationByHandle, GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION,
        DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_BOTH_DIR_INFO,
        FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_TRAVERSE, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows_sys::Win32::System::RemoteDesktop::{
        WTSEnumerateProcessesExW, WTSFreeMemoryExW, WTSTypeProcessInfoLevel1,
        WTS_CURRENT_SERVER_HANDLE, WTS_PROCESS_INFO_EXW,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetProcessTimes, IsWow64Process, OpenProcess, OpenProcessToken,
        WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        PROCESS_VM_READ,
    };

    type Result<T> = std::result::Result<T, ()>;
    type QueryProcess = unsafe extern "system" fn(HANDLE, i32, *mut c_void, u32, *mut u32) -> i32;
    const MAX_CWD_BYTES: usize = 65_534;
    const DEADLINE: Duration = Duration::from_secs(5);
    const DIRECTORY_DEADLINE: Duration = Duration::from_secs(30);

    /// Every entry is enumerated through its already exclusive, no-follow
    /// directory handle. Keeping ancestors open prevents path replacement while
    /// a child is inspected; no path-based traversal follows a swapped junction.
    struct Directory {
        path: PathBuf,
        handle: Handle,
        batch: Vec<u64>,
        offset: Option<usize>,
        started: bool,
    }

    impl Directory {
        fn open(path: PathBuf) -> std::result::Result<Self, ProcessState> {
            // target() has already admitted an ordinary absolute drive path.
            // Native executables without a longPathAware manifest must still
            // observe deep, otherwise ordinary checkout directories correctly.
            // Prefix only at the Win32 boundary; keep custody comparisons in
            // the original spelling and never reinterpret unvalidated input.
            let wide: Vec<u16> = OsStr::new(r"\\?\")
                .encode_wide()
                // Verbatim paths disable Win32's ordinary slash normalization.
                .chain(path.as_os_str().encode_wide().map(|unit| {
                    if unit == b'/' as u16 {
                        b'\\' as u16
                    } else {
                        unit
                    }
                }))
                .chain(Some(0))
                .collect();
            let raw = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | DELETE,
                    0,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                    null_mut(),
                )
            };
            let handle = Handle::owned(raw).map_err(|_| {
                if unsafe { GetLastError() } == ERROR_SHARING_VIOLATION {
                    ProcessState::Busy
                } else {
                    ProcessState::Unknown
                }
            })?;
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0
                || info.dwFileAttributes & 0x10 == 0
                || info.dwFileAttributes & 0x400 != 0
            {
                return Err(ProcessState::Unknown);
            }
            Ok(Self {
                path,
                handle,
                batch: vec![0; 8192],
                offset: None,
                started: false,
            })
        }

        fn next_directory(&mut self, deadline: Instant) -> Result<Option<PathBuf>> {
            loop {
                if Instant::now() >= deadline {
                    return Err(());
                }
                if self.offset.is_none() {
                    self.batch.fill(0);
                    let class = if self.started {
                        FileIdBothDirectoryInfo
                    } else {
                        FileIdBothDirectoryRestartInfo
                    };
                    if unsafe {
                        GetFileInformationByHandleEx(
                            self.handle.0,
                            class,
                            self.batch.as_mut_ptr().cast(),
                            size_of_val(self.batch.as_slice()) as u32,
                        )
                    } == 0
                    {
                        return if unsafe { GetLastError() } == ERROR_NO_MORE_FILES {
                            Ok(None)
                        } else {
                            Err(())
                        };
                    }
                    self.started = true;
                    self.offset = Some(0);
                }
                let offset = self.offset.ok_or(())?;
                let name_offset = std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileName);
                let capacity = size_of_val(self.batch.as_slice());
                if offset + size_of::<FILE_ID_BOTH_DIR_INFO>() > capacity {
                    return Err(());
                }
                let row = unsafe {
                    std::ptr::read_unaligned(
                        self.batch
                            .as_ptr()
                            .cast::<u8>()
                            .add(offset)
                            .cast::<FILE_ID_BOTH_DIR_INFO>(),
                    )
                };
                let length = row.FileNameLength as usize;
                let end = offset
                    .checked_add(name_offset)
                    .and_then(|v| v.checked_add(length))
                    .ok_or(())?;
                let next = row.NextEntryOffset as usize;
                if length == 0
                    || length % 2 != 0
                    || end > capacity
                    || (next != 0
                        && (next % 8 != 0
                            || next < name_offset + length
                            || offset + next >= capacity))
                {
                    return Err(());
                }
                self.offset = if next == 0 { None } else { Some(offset + next) };
                let name = unsafe {
                    std::slice::from_raw_parts(
                        self.batch
                            .as_ptr()
                            .cast::<u8>()
                            .add(offset + name_offset)
                            .cast::<u16>(),
                        length / 2,
                    )
                };
                if name == [b'.' as u16] || name == [b'.' as u16, b'.' as u16] {
                    continue;
                }
                if name.iter().any(|&unit| matches!(unit, 0 | 47 | 58 | 92))
                    || row.FileAttributes & (0x400 | 0x40) != 0
                {
                    return Err(());
                }
                if row.FileAttributes & 0x10 != 0 {
                    return Ok(Some(self.path.join(OsString::from_wide(name))));
                }
            }
        }
    }

    fn directory_tree_state(root: &Path) -> Observation {
        let unavailable = |state| match state {
            ProcessState::Busy => Observation::busy(),
            _ => Observation::deferred("DIRECTORY_OPEN"),
        };
        let deadline = Instant::now() + DIRECTORY_DEADLINE;
        let first = match Directory::open(root.to_path_buf()) {
            Ok(directory) => directory,
            Err(state) => return unavailable(state),
        };
        let mut stack = vec![first];
        while let Some(directory) = stack.last_mut() {
            match directory.next_directory(deadline) {
                Ok(Some(path)) if stack.len() < 256 => match Directory::open(path) {
                    Ok(child) => stack.push(child),
                    Err(state) => return unavailable(state),
                },
                Ok(None) => {
                    stack.pop();
                }
                Ok(Some(_)) => return Observation::deferred("DIRECTORY_DEPTH"),
                Err(_) if Instant::now() >= deadline => {
                    return Observation::deferred("DIRECTORY_TIMEOUT")
                }
                Err(_) => return Observation::deferred("DIRECTORY_READ"),
            }
        }
        Observation::idle()
    }

    struct Handle(HANDLE);
    impl Handle {
        fn owned(value: HANDLE) -> Result<Self> {
            if value.is_null() || value == INVALID_HANDLE_VALUE {
                Err(())
            } else {
                Ok(Self(value))
            }
        }
    }
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    struct Processes(*mut WTS_PROCESS_INFO_EXW, usize);
    impl Processes {
        fn read() -> Result<Self> {
            let mut rows = null_mut();
            let mut count = 0;
            let mut level = 1;
            if unsafe {
                WTSEnumerateProcessesExW(
                    WTS_CURRENT_SERVER_HANDLE,
                    &mut level,
                    u32::MAX,
                    &mut rows,
                    &mut count,
                )
            } == 0
            {
                return Err(());
            }
            let owned = Self(rows.cast(), count as usize);
            if level != 1 || owned.0.is_null() || owned.1 == 0 || owned.1 > 65536 {
                return Err(());
            }
            Ok(owned)
        }

        fn rows(&self) -> &[WTS_PROCESS_INFO_EXW] {
            unsafe { std::slice::from_raw_parts(self.0, self.1) }
        }
    }
    impl Drop for Processes {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    WTSFreeMemoryExW(WTSTypeProcessInfoLevel1, self.0.cast(), self.1 as u32);
                }
            }
        }
    }

    /// WTS supplies the primary token SID without requiring a token handle to
    /// protected SYSTEM processes. Unknown ownership is never assumed foreign.
    fn other_owner(process: &WTS_PROCESS_INFO_EXW, expected_sid: &[u8]) -> bool {
        !process.pUserSid.is_null()
            && unsafe { IsValidSid(process.pUserSid) } != 0
            && unsafe { EqualSid(process.pUserSid, expected_sid.as_ptr().cast_mut().cast()) } == 0
    }

    fn ordinal_equal(left: &OsStr, right: &OsStr) -> bool {
        let left: Vec<u16> = left.encode_wide().collect();
        let right: Vec<u16> = right.encode_wide().collect();
        unsafe {
            CompareStringOrdinal(
                left.as_ptr(),
                left.len() as i32,
                right.as_ptr(),
                right.len() as i32,
                1,
            ) == 2
        }
    }

    fn within(path: &Path, root: &Path) -> bool {
        let mut components = path.components();
        root.components().all(|expected| {
            components
                .next()
                .is_some_and(|actual| ordinal_equal(actual.as_os_str(), expected.as_os_str()))
        })
    }

    fn ordinary_path(value: &str, allow_verbatim: bool) -> Result<PathBuf> {
        if value.is_empty() || value.len() > 32768 || value.chars().any(|c| c.is_control()) {
            return Err(());
        }
        let value = if allow_verbatim {
            value.strip_prefix(r"\\?\").unwrap_or(value)
        } else {
            value
        };
        let path = PathBuf::from(value);
        if !path.is_absolute()
            || value
                .split(['\\', '/'])
                .any(|part| part == "." || part == "..")
        {
            return Err(());
        }
        for component in path.components() {
            match component {
                Component::Prefix(prefix) if !matches!(prefix.kind(), Prefix::Disk(_)) => {
                    return Err(())
                }
                Component::ParentDir | Component::CurDir => return Err(()),
                Component::Normal(value) if value.to_string_lossy().contains(':') => return Err(()),
                _ => {}
            }
        }
        Ok(path)
    }

    /// Walk from the drive outward: never follow a junction while inspecting a
    /// process CWD, including one whose target is a remote/unavailable drive.
    fn real_directory(path: &Path) -> Result<()> {
        let mut current = PathBuf::new();
        for component in path.components() {
            current.push(component.as_os_str());
            if matches!(component, Component::Prefix(_)) {
                continue;
            }
            let metadata = fs::symlink_metadata(&current).map_err(|_| ())?;
            if !metadata.is_dir()
                || metadata.file_attributes() & 0x400 != 0
                || metadata.file_type().is_symlink()
            {
                return Err(());
            }
        }
        Ok(())
    }

    fn target(request: &Request) -> Result<PathBuf> {
        let project = ordinary_path(&request.project_root, false)?;
        let workspace = ordinary_path(&request.workspace_root, false)?;
        real_directory(&project)?;
        real_directory(&workspace)?;
        let physical = if workspace
            .file_name()
            .is_some_and(|name| ordinal_equal(name, OsStr::new("repository")))
        {
            workspace.parent().ok_or(())?.to_path_buf()
        } else {
            workspace
        };
        let expected = project.join(".orchestra").join("workspaces");
        if !physical
            .parent()
            .is_some_and(|parent| within(parent, &expected) && within(&expected, parent))
        {
            return Err(());
        }
        let name = physical
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(())?;
        if name.len() != 20
            || !name.starts_with('@')
            || !name[1..]
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        {
            return Err(());
        }
        Ok(physical)
    }

    fn token_sid(process: HANDLE) -> Result<Vec<u8>> {
        let mut raw = null_mut();
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut raw) } == 0 {
            return Err(());
        }
        let token = Handle::owned(raw)?;
        let mut required = 0;
        unsafe {
            GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut required);
        }
        if required < size_of::<TOKEN_USER>() as u32 || required > 65536 {
            return Err(());
        }
        // Aligned storage for TOKEN_USER; copy the SID before dropping it.
        let mut buffer = vec![0_usize; (required as usize).div_ceil(size_of::<usize>())];
        let mut returned = 0;
        if unsafe {
            GetTokenInformation(
                token.0,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                required,
                &mut returned,
            )
        } == 0
            || returned < size_of::<TOKEN_USER>() as u32
            || returned > required
        {
            return Err(());
        }
        let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
        let start = buffer.as_ptr() as usize;
        let sid = user.User.Sid as usize;
        if sid < start
            || sid
                .checked_add(8)
                .is_none_or(|end| end > start + returned as usize)
        {
            return Err(());
        }
        if unsafe { IsValidSid(user.User.Sid) } == 0 {
            return Err(());
        }
        let length = unsafe { GetLengthSid(user.User.Sid) } as usize;
        if length == 0
            || sid
                .checked_add(length)
                .is_none_or(|end| end > start + returned as usize)
        {
            return Err(());
        }
        Ok(unsafe { std::slice::from_raw_parts(user.User.Sid.cast::<u8>(), length) }.to_vec())
    }

    fn exited(process: HANDLE) -> bool {
        unsafe { WaitForSingleObject(process, 0) == WAIT_OBJECT_0 }
    }

    fn created(process: HANDLE) -> Result<u64> {
        let mut times = [FILETIME::default(); 4];
        if unsafe {
            GetProcessTimes(
                process,
                &mut times[0],
                &mut times[1],
                &mut times[2],
                &mut times[3],
            )
        } == 0
        {
            return Err(());
        }
        Ok(((times[0].dwHighDateTime as u64) << 32) | times[0].dwLowDateTime as u64)
    }

    fn query_function() -> Result<QueryProcess> {
        let name: Vec<u16> = OsStr::new("ntdll.dll")
            .encode_wide()
            .chain(Some(0))
            .collect();
        let module = unsafe { GetModuleHandleW(name.as_ptr()) };
        if module.is_null() {
            return Err(());
        }
        let function =
            unsafe { GetProcAddress(module, c"NtQueryInformationProcess".as_ptr().cast()) }
                .ok_or(())?;
        Ok(unsafe {
            std::mem::transmute::<unsafe extern "system" fn() -> isize, QueryProcess>(function)
        })
    }

    fn memory(process: HANDLE, address: usize, size: usize) -> Result<Vec<u8>> {
        if address < 65536
            || address
                .checked_add(size)
                .is_none_or(|end| end > isize::MAX as usize)
        {
            return Err(());
        }
        let mut bytes = vec![0_u8; size];
        let mut read = 0;
        if unsafe {
            ReadProcessMemory(
                process,
                address as *const c_void,
                bytes.as_mut_ptr().cast(),
                size,
                &mut read,
            )
        } == 0
            || read != size
        {
            return Err(());
        }
        Ok(bytes)
    }

    fn pointer(bytes: &[u8], width: usize) -> Result<usize> {
        match width {
            4 if bytes.len() == 4 => {
                Ok(u32::from_le_bytes(bytes.try_into().map_err(|_| ())?) as usize)
            }
            8 if bytes.len() == 8 => {
                usize::try_from(u64::from_le_bytes(bytes.try_into().map_err(|_| ())?))
                    .map_err(|_| ())
            }
            _ => Err(()),
        }
    }

    fn unicode_header(bytes: &[u8], width: usize) -> Result<(usize, usize)> {
        let expected = if width == 8 {
            16
        } else if width == 4 {
            8
        } else {
            return Err(());
        };
        if bytes.len() != expected {
            return Err(());
        }
        let length = u16::from_le_bytes([bytes[0], bytes[1]]) as usize;
        let maximum = u16::from_le_bytes([bytes[2], bytes[3]]) as usize;
        let address = pointer(&bytes[expected - width..], width)?;
        if length == 0
            || length > MAX_CWD_BYTES
            || length % 2 != 0
            || maximum < length
            || address < 65536
        {
            return Err(());
        }
        Ok((address, length))
    }

    /// Only the native x64 and WOW64 x86 layouts are admitted. PEB fields are
    /// internal Windows details: malformed/changed layouts produce unknown.
    fn cwd(process: HANDLE, pid: u32, query: QueryProcess) -> Result<PathBuf> {
        let mut wow = 0;
        if unsafe { IsWow64Process(process, &mut wow) } == 0 {
            return Err(());
        }
        let (peb, width, parameters_offset, cwd_offset) = if wow != 0 {
            let mut peb = 0_usize;
            let mut returned = 0;
            if unsafe {
                query(
                    process,
                    26,
                    (&mut peb as *mut usize).cast(),
                    size_of::<usize>() as u32,
                    &mut returned,
                )
            } < 0
                || returned as usize != size_of::<usize>()
                || peb > u32::MAX as usize
            {
                return Err(());
            }
            (peb, 4, 0x10, 0x24)
        } else {
            let mut info = [0_usize; 6];
            let mut returned = 0;
            if unsafe {
                query(
                    process,
                    0,
                    info.as_mut_ptr().cast(),
                    size_of_val(&info) as u32,
                    &mut returned,
                )
            } < 0
                || returned as usize != size_of_val(&info)
                || info[4] != pid as usize
            {
                return Err(());
            }
            (info[1], 8, 0x20, 0x38)
        };
        let sample = || -> Result<(usize, Vec<u8>, Vec<u8>)> {
            let address = peb.checked_add(parameters_offset).ok_or(())?;
            let parameters = pointer(&memory(process, address, width)?, width)?;
            let header = memory(
                process,
                parameters.checked_add(cwd_offset).ok_or(())?,
                if width == 8 { 16 } else { 8 },
            )?;
            let (address, length) = unicode_header(&header, width)?;
            Ok((parameters, header, memory(process, address, length)?))
        };
        let first = sample()?;
        let second = sample()?;
        if first != second {
            return Err(());
        }
        let units: Vec<u16> = first
            .2
            .chunks_exact(2)
            .map(|p| u16::from_le_bytes([p[0], p[1]]))
            .collect();
        let text = String::from_utf16(&units).map_err(|_| ())?;
        ordinary_path(&text, true)
    }

    fn inspect(pid: u32, expected_sid: &[u8], root: &Path, query: QueryProcess) -> ProcessState {
        inspect_classified(pid, expected_sid, root, query).0
    }

    fn inspect_classified(
        pid: u32,
        expected_sid: &[u8],
        root: &Path,
        query: QueryProcess,
    ) -> (ProcessState, &'static str) {
        // These are the Windows kernel Idle/System identities, not user jobs.
        if pid == 0 || pid == 4 {
            return (ProcessState::Clear, "KERNEL");
        }
        let limited = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        let Ok(limited) = Handle::owned(limited) else {
            return if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                (ProcessState::Clear, "EXITED")
            } else {
                (ProcessState::Unknown, "PROCESS_QUERY_UNAVAILABLE")
            };
        };
        let own_sid = match token_sid(limited.0) {
            Ok(sid) => sid,
            Err(_) => {
                return if exited(limited.0) {
                    (ProcessState::Clear, "EXITED")
                } else {
                    (ProcessState::Unknown, "TOKEN_QUERY_UNAVAILABLE")
                }
            }
        };
        if unsafe {
            EqualSid(
                own_sid.as_ptr().cast_mut().cast(),
                expected_sid.as_ptr().cast_mut().cast(),
            )
        } == 0
        {
            return (ProcessState::Clear, "OTHER_USER");
        }
        let memory_handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | PROCESS_VM_READ,
                0,
                pid,
            )
        };
        let Ok(memory_handle) = Handle::owned(memory_handle) else {
            return if exited(limited.0) {
                (ProcessState::Clear, "EXITED")
            } else {
                (ProcessState::Unknown, "PROCESS_MEMORY_UNAVAILABLE")
            };
        };
        let result = (|| -> std::result::Result<ProcessState, &'static str> {
            if created(limited.0).map_err(|_| "IDENTITY_UNAVAILABLE")?
                != created(memory_handle.0).map_err(|_| "IDENTITY_UNAVAILABLE")?
            {
                return Err("IDENTITY_CHANGED");
            }
            let path = cwd(memory_handle.0, pid, query).map_err(|_| "CWD_UNAVAILABLE")?;
            if within(&path, root) {
                return Ok(ProcessState::Busy);
            }
            // Do not resolve aliases into remote disks. A junction CWD outside
            // the lexical root remains unknown rather than a false idle result.
            real_directory(&path).map_err(|_| "CWD_ALIAS_OR_UNAVAILABLE")?;
            Ok(ProcessState::Clear)
        })();
        match result {
            Ok(state) => (state, "CWD_OBSERVED"),
            Err(_) if exited(limited.0) => (ProcessState::Clear, "EXITED"),
            Err(reason) => (ProcessState::Unknown, reason),
        }
    }

    pub(super) fn observe(request: Request) -> Result<Observation> {
        let Ok(root) = target(&request) else {
            return Ok(Observation::deferred("TARGET_UNCONFIRMED"));
        };
        if let (Ok(sid), Ok(query), Ok(processes)) = (
            token_sid(unsafe { GetCurrentProcess() }),
            query_function(),
            Processes::read(),
        ) {
            let deadline = Instant::now() + DEADLINE;
            for process in processes.rows() {
                if Instant::now() >= deadline {
                    break;
                }
                if !other_owner(process, &sid)
                    && inspect(process.ProcessId, &sid, &root, query) == ProcessState::Busy
                {
                    return Ok(Observation::busy());
                }
            }
        }
        // Protected processes may refuse VM reads. A complete sharing proof of
        // every relevant directory replaces that missing process observation;
        // it never treats an unreadable process as proof that the tree is idle.
        Ok(directory_tree_state(&root))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::io::{BufRead, Read, Write};
        use std::process::{Command, Stdio};

        struct Fixture(PathBuf);
        impl Fixture {
            fn new() -> Self {
                let path = std::env::temp_dir()
                    .join(format!("orchestra-checkout-idle-{}", uuid::Uuid::new_v4()));
                fs::create_dir(&path).unwrap();
                Self(path)
            }
            fn candidate(&self) -> PathBuf {
                let path = self
                    .0
                    .join(".orchestra/workspaces/@0000000000000000001/repository");
                fs::create_dir_all(&path).unwrap();
                path
            }
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        #[test]
        fn paths_admit_only_exact_managed_custody_and_unicode_boundaries() {
            let fixture = Fixture::new();
            let candidate = fixture.candidate();
            let request = Request {
                schema_version: super::super::REQUEST_SCHEMA.into(),
                workspace_root: candidate.to_str().unwrap().into(),
                project_root: fixture.0.to_str().unwrap().into(),
            };
            let physical = target(&request).unwrap();
            assert!(within(&candidate, &physical));
            assert!(!within(
                &PathBuf::from(format!("{}-other", physical.display())),
                &physical
            ));
            assert!(within(
                Path::new(r"C:\ÉVIDENCE\child"),
                Path::new(r"c:\évidence")
            ));
            assert!(ordinary_path(r"C:\project\..\outside", false).is_err());
            assert!(ordinary_path(r"\\server\share", true).is_err());
            assert!(ordinary_path(r"C:\project\file:stream", false).is_err());
            let wrong = Request {
                workspace_root: fixture.0.to_str().unwrap().into(),
                ..request
            };
            assert!(target(&wrong).is_err());
        }

        #[test]
        fn deep_ordinary_paths_preserve_idle_and_exclusive_use_observations() {
            let fixture = Fixture::new();
            let candidate = fixture.candidate();
            let mut deep = candidate.clone();
            while deep.as_os_str().encode_wide().count() < 380 {
                deep.push("generated-bank-fixture-long-directory");
            }
            fs::create_dir_all(&deep).unwrap();
            fs::write(deep.join("fixture.json"), b"saved test bytes").unwrap();
            let physical = candidate.parent().unwrap();
            assert_eq!(directory_tree_state(physical), Observation::idle());
            let held = Directory::open(deep.clone()).unwrap();
            assert_eq!(directory_tree_state(physical), Observation::busy());
            drop(held);
            assert_eq!(directory_tree_state(physical), Observation::idle());
            assert_eq!(
                fs::read(deep.join("fixture.json")).unwrap(),
                b"saved test bytes"
            );
        }

        #[test]
        fn unicode_layouts_are_bounded_and_not_pointer_guesses() {
            for width in [4, 8] {
                let size = if width == 4 { 8 } else { 16 };
                let mut header = vec![0_u8; size];
                header[..2].copy_from_slice(&12_u16.to_le_bytes());
                header[2..4].copy_from_slice(&14_u16.to_le_bytes());
                let address = 0x123400_usize.to_le_bytes();
                header[size - width..].copy_from_slice(&address[..width]);
                assert_eq!(unicode_header(&header, width), Ok((0x123400, 12)));
                header[0] = 11;
                assert!(unicode_header(&header, width).is_err());
                header[0] = 12;
                header[2] = 10;
                assert!(unicode_header(&header, width).is_err());
            }
            assert!(unicode_header(&[0; 16], 8).is_err());
            assert!(pointer(&[0; 4], 8).is_err());
        }

        #[test]
        fn public_process_sids_exclude_foreign_owners_without_guessing_unknowns() {
            let sid = token_sid(unsafe { GetCurrentProcess() }).unwrap();
            let mut missing = WTS_PROCESS_INFO_EXW::default();
            assert!(!other_owner(&missing, &sid));
            let mut null_sid = [1_u8, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            missing.pUserSid = null_sid.as_mut_ptr().cast();
            assert!(other_owner(&missing, &sid));
            missing.pUserSid = sid.as_ptr().cast_mut().cast();
            assert!(!other_owner(&missing, &sid));
        }

        #[test]
        fn cwd_child_fixture() {
            if std::env::var_os("ORCHESTRA_CHECKOUT_IDLE_TEST_CHILD").is_some() {
                // Complete directory-handle initialization before the parent
                // qualifies sharing or rename behavior; CreateProcess alone is
                // too early to prove an actively held current directory.
                std::env::set_current_dir(std::env::current_dir().unwrap()).unwrap();
                let mut output = std::io::stdout().lock();
                output
                    .write_all(b"ORCHESTRA_CHECKOUT_IDLE_CHILD_READY\n")
                    .unwrap();
                output.flush().unwrap();
                drop(output);
                let mut byte = [0_u8; 1];
                let _ = std::io::stdin().read_exact(&mut byte);
            }
        }

        fn await_ready(child: &mut std::process::Child) {
            let stdout = child.stdout.take().unwrap();
            let (sender, receiver) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut output = std::io::BufReader::new(stdout);
                let mut line = String::new();
                loop {
                    line.clear();
                    if output.read_line(&mut line).unwrap_or(0) == 0 {
                        return;
                    }
                    if line.contains("ORCHESTRA_CHECKOUT_IDLE_CHILD_READY") {
                        let _ = sender.send(());
                        // Keep its output pipe alive until the fixture ends.
                        let _ = std::io::copy(&mut output, &mut std::io::sink());
                        return;
                    }
                }
            });
            if receiver.recv_timeout(Duration::from_secs(10)).is_err() {
                let _ = child.kill();
                let _ = child.wait();
                panic!("Disposable child did not become ready");
            }
        }

        #[test]
        fn directory_share_proof_and_parent_rename_are_qualified_with_real_cwd() {
            use windows_sys::Win32::Storage::FileSystem::{
                CreateFileW, DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
                FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_TRAVERSE, OPEN_EXISTING,
            };
            fn exclusive(path: &Path, delete_access: bool) -> std::result::Result<Handle, u32> {
                let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
                let raw = unsafe {
                    CreateFileW(
                        wide.as_ptr(),
                        FILE_LIST_DIRECTORY
                            | FILE_TRAVERSE
                            | FILE_READ_ATTRIBUTES
                            | if delete_access { DELETE } else { 0 },
                        0,
                        std::ptr::null(),
                        OPEN_EXISTING,
                        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                        null_mut(),
                    )
                };
                if raw == INVALID_HANDLE_VALUE || raw.is_null() {
                    Err(unsafe { GetLastError() })
                } else {
                    Ok(Handle(raw))
                }
            }
            fn child(path: &Path) -> std::process::Child {
                let mut child = Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "checkout_idle::windows::tests::cwd_child_fixture",
                        "--nocapture",
                    ])
                    .env("ORCHESTRA_CHECKOUT_IDLE_TEST_CHILD", "1")
                    .current_dir(path)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap();
                await_ready(&mut child);
                child
            }
            let fixture = Fixture::new();
            let candidate = fixture.candidate();
            let nested = candidate.join("nested");
            fs::create_dir(&nested).unwrap();
            let preserved = nested.join("Évidence-你好.txt");
            fs::write(&preserved, b"preserve source bytes").unwrap();
            let physical = candidate.parent().unwrap();
            let moved = physical.with_file_name("disposable-moved-checkout");
            assert!(exclusive(&candidate, true).is_ok());
            assert!(exclusive(&nested, true).is_ok());
            assert_eq!(directory_tree_state(physical), Observation::idle());
            assert_eq!(
                observe(Request {
                    schema_version: super::super::REQUEST_SCHEMA.into(),
                    workspace_root: candidate.to_str().unwrap().into(),
                    project_root: fixture.0.to_str().unwrap().into(),
                }),
                Ok(Observation::idle())
            );
            fs::rename(physical, &moved).unwrap();
            fs::rename(&moved, physical).unwrap();

            let mut root_child = child(&candidate);
            let root_error = exclusive(&candidate, false).err();
            let root_delete_error = exclusive(&candidate, true).err();
            let root_state = directory_tree_state(physical);
            drop(root_child.stdin.take());
            assert!(root_child.wait().unwrap().success());

            let mut nested_child = child(&nested);
            let ancestor_error = exclusive(&candidate, true).err();
            let nested_error = exclusive(&nested, false).err();
            let nested_delete_error = exclusive(&nested, true).err();
            let nested_state = directory_tree_state(physical);
            let rename = fs::rename(physical, &moved);
            let rename_succeeded = rename.is_ok();
            let rename_error = rename.as_ref().err().and_then(|error| error.raw_os_error());
            drop(nested_child.stdin.take());
            assert!(nested_child.wait().unwrap().success());
            if rename_succeeded {
                fs::rename(&moved, physical).unwrap();
            }
            assert_eq!(root_error, Some(32));
            assert_eq!(nested_error, Some(32));
            assert_eq!(root_delete_error, Some(32));
            assert_eq!(nested_delete_error, Some(32));
            assert_eq!(ancestor_error, None);
            assert_eq!(root_state, Observation::busy());
            assert_eq!(nested_state, Observation::busy());
            assert!(!rename_succeeded);
            assert_eq!(rename_error, Some(5));
            assert!(exclusive(&candidate, true).is_ok());
            assert!(exclusive(&nested, true).is_ok());
            assert_eq!(directory_tree_state(physical), Observation::idle());
            assert_eq!(
                directory_tree_state(&physical.join("missing")),
                Observation::deferred("DIRECTORY_OPEN")
            );
            assert!(Directory::open(candidate.clone())
                .unwrap()
                .next_directory(Instant::now())
                .is_err());
            assert_eq!(fs::read(&preserved).unwrap(), b"preserve source bytes");
            fs::rename(physical, &moved).unwrap();
            fs::rename(&moved, physical).unwrap();
        }

        #[test]
        fn real_same_user_child_cwd_is_busy_and_other_directory_is_clear() {
            let fixture = Fixture::new();
            let candidate = fixture.candidate();
            let sid = token_sid(unsafe { GetCurrentProcess() }).unwrap();
            let query = query_function().unwrap();
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "checkout_idle::windows::tests::cwd_child_fixture",
                    "--nocapture",
                ])
                .env("ORCHESTRA_CHECKOUT_IDLE_TEST_CHILD", "1")
                .current_dir(&candidate)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            await_ready(&mut child);
            let observation = inspect(child.id(), &sid, candidate.parent().unwrap(), query);
            let outside = inspect(child.id(), &sid, &fixture.0.join("unrelated"), query);
            let full_observation = observe(Request {
                schema_version: super::super::REQUEST_SCHEMA.into(),
                workspace_root: candidate.to_str().unwrap().into(),
                project_root: fixture.0.to_str().unwrap().into(),
            });
            // A valid other-owner SID is excluded before any CWD memory read.
            let null_sid = [1_u8, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            let other_user = inspect(child.id(), &null_sid, candidate.parent().unwrap(), query);
            drop(child.stdin.take());
            let status = child.wait().unwrap();
            assert!(status.success());
            assert_eq!(observation, ProcessState::Busy);
            assert_eq!(outside, ProcessState::Clear);
            assert_eq!(full_observation, Ok(Observation::busy()));
            assert_eq!(other_user, ProcessState::Clear);
            assert!(memory(unsafe { GetCurrentProcess() }, 1, 8).is_err());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unreadable_or_partial_observations_never_admit_cleanup() {
        assert_eq!(combine([ProcessState::Clear]), Observation::idle());
        assert_eq!(
            combine([ProcessState::Clear, ProcessState::Unknown]),
            Observation::unknown()
        );
        assert_eq!(
            combine([ProcessState::Unknown, ProcessState::Busy]),
            Observation::busy()
        );
        assert!(!Observation::unknown().idle);
    }

    #[test]
    fn invalid_input_and_schema_have_only_closed_booleans_in_output() {
        for bytes in [b"{".as_slice(), br#"{"schemaVersion":"other","workspaceRoot":"private","projectRoot":"private"}"#,
            br#"{"schemaVersion":"orchestra.checkout-idle-probe.v1","workspaceRoot":"private","projectRoot":"private","extra":"secret"}"#] {
            let result = observe_bytes(bytes);
            assert_eq!(result, Observation::unknown());
            let json = serde_json::to_value(result).unwrap();
            assert_eq!(json.as_object().unwrap().len(), 3);
            assert_eq!(json["idle"], false);
            assert_eq!(json["unknown"], true);
            assert!(!json.to_string().contains("private"));
            assert!(!json.to_string().contains("secret"));
        }
        assert_eq!(command(&["--unrelated-mode".into()]), None);
        assert_eq!(command_shape(&["--checkout-idle-probe".into()]), Some(true));
        assert_eq!(
            command_shape(&[
                "--supervise-acp-runtime".into(),
                "--checkout-idle-probe".into()
            ]),
            Some(true)
        );
        assert_eq!(
            command_shape(&[
                "--supervise-acp-runtime".into(),
                "--checkout-idle-probe".into(),
                "extra".into()
            ]),
            Some(false)
        );
        assert_eq!(
            command_shape(&[
                "--supervise-acp-runtime".into(),
                "--checkout-idle-probe-extra".into()
            ]),
            None
        );
    }
}
