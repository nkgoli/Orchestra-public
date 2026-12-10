//! ADR-168 / NFR-REL-001: native ownership of an ACP execution tree.
//!
//! These headless modes belong to the service, not the GUI. Execution supervision
//! assigns its Job Object atomically at process creation and never permits
//! breakaway; killing its supervisor kills the execution. The read-only awake
//! clock and installation inventory subcommands have no process-control or Task authority.

use std::ffi::OsString;

/// Recognize headless supervision commands; return None for ordinary GUI arguments.
pub fn command(arguments: &[OsString]) -> Option<i32> {
    let mode = arguments.first()?.to_str()?;
    if !matches!(mode, "--supervise-acp-runtime" | "--quiesce-acp-runtime") {
        return None;
    }
    #[cfg(windows)]
    let result = windows::command(mode, &arguments[1..]);
    #[cfg(not(windows))]
    let result: Result<i32, &'static str> = Err("ACP_PROCESS_SUPERVISION_UNAVAILABLE");
    Some(match result {
        Ok(code) => code,
        Err(reason) => {
            // Closed codes only. No arguments, paths, environment or child output.
            eprintln!("{reason}");
            70
        }
    })
}

#[cfg(windows)]
mod windows {
    use super::OsString;
    use serde::{Deserialize, Serialize};
    use std::ffi::{c_void, OsStr};
    use std::fs::{self, OpenOptions};
    use std::io::{BufRead, Read, Write};
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use std::path::{Component, Path, PathBuf, Prefix};
    use std::ptr::{null, null_mut};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND,
        ERROR_INVALID_PARAMETER, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_FAILED,
        WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        OpenJobObjectW, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::SystemServices::{JOB_OBJECT_QUERY, JOB_OBJECT_TERMINATE};
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, GetProcessTimes,
        InitializeProcThreadAttributeList, OpenProcess, UpdateProcThreadAttribute,
        WaitForMultipleObjects, WaitForSingleObject, CREATE_NO_WINDOW,
        EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_INFORMATION,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    };
    use windows_sys::Win32::System::WindowsProgramming::QueryUnbiasedInterruptTime;

    type Result<T> = std::result::Result<T, &'static str>;
    const RECEIPT_SCHEMA: &str = "orchestra.acp-process-ownership.v1";
    const STOP_TIMEOUT: Duration = Duration::from_secs(10);
    const MAX_AWAKE_CLOCK_REQUEST_BYTES: usize = 256;
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct TaskScratchOwner {
        schema_version: String,
        project_id: String,
        work_item_id: String,
        attempt_id: String,
        fence: u64,
    }

    /// A service-created scratch binding is optional. Unknown/legacy paths keep
    /// their existing environment and never turn housekeeping into a Task error.
    fn task_scratch_directory(value: &OsStr) -> Option<PathBuf> {
        let text = value.to_str()?;
        let path = PathBuf::from(value);
        if !path.is_absolute()
            || text.len() > 32700
            || text.chars().any(char::is_control)
            || text
                .split(['\\', '/'])
                .any(|part| part == "." || part == "..")
        {
            return None;
        }
        let mut current = PathBuf::new();
        for component in path.components() {
            match component {
                Component::Prefix(prefix) if matches!(prefix.kind(), Prefix::Disk(_)) => {
                    current.push(component.as_os_str());
                    continue;
                }
                Component::Prefix(_) | Component::ParentDir | Component::CurDir => return None,
                Component::Normal(name) if name.to_string_lossy().contains(':') => return None,
                _ => current.push(component.as_os_str()),
            }
            let metadata = fs::symlink_metadata(&current).ok()?;
            if !metadata.is_dir() || metadata.file_attributes() & 0x400 != 0 {
                return None;
            }
        }
        let marker = path.join(".orchestra-scratch-owner.json");
        let metadata = fs::symlink_metadata(&marker).ok()?;
        if !metadata.is_file() || metadata.file_attributes() & 0x400 != 0 || metadata.len() > 4096 {
            return None;
        }
        let mut contents = Vec::new();
        fs::File::open(marker)
            .ok()?
            .take(4097)
            .read_to_end(&mut contents)
            .ok()?;
        if contents.len() > 4096 {
            return None;
        }
        let owner: TaskScratchOwner = serde_json::from_slice(&contents).ok()?;
        if owner.schema_version != "orchestra.task-scratch.v1"
            || owner.fence == 0
            || owner.fence > MAX_SAFE_INTEGER
            || [&owner.project_id, &owner.work_item_id, &owner.attempt_id]
                .iter()
                .any(|id| id.is_empty() || id.len() > 512)
        {
            return None;
        }
        Some(path)
    }

    fn bind_task_scratch_environment() {
        if let Some(directory) = std::env::var_os("ORCHESTRA_TASK_SCRATCH_DIRECTORY")
            .and_then(|value| task_scratch_directory(&value))
        {
            // This runs only in the single-execution headless supervisor, never
            // in the GUI/service. Its provider and command descendants inherit
            // the already granted scratch path; no filesystem grant is added.
            std::env::set_var("TEMP", &directory);
            std::env::set_var("TMP", directory);
        }
    }

    /// A private read-only clock query. No task, executable, path or authority is accepted.
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct AwakeClockRequest {
        request_id: u64,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AwakeClockResponse {
        request_id: u64,
        awake_milliseconds: u64,
    }

    /// Bind recovery to a named Job Object and the original owner's process creation time.
    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Receipt {
        schema_version: String,
        job_name: String,
        owner_pid: u32,
        owner_creation_time: u64,
    }

    /// Own one valid kernel handle and release it exactly once through Drop.
    struct Handle(HANDLE);
    impl Handle {
        /// Reject both Win32 invalid-handle forms before transferring ownership.
        fn checked(value: HANDLE, reason: &'static str) -> Result<Self> {
            if value.is_null() || value == INVALID_HANDLE_VALUE {
                Err(reason)
            } else {
                Ok(Self(value))
            }
        }
    }
    impl Drop for Handle {
        /// Close the owned handle; a Job Object handle also enforces kill-on-close.
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Validate the exact command shape before launching or recovering an execution tree.
    pub(super) fn command(mode: &str, arguments: &[OsString]) -> Result<i32> {
        match (mode, arguments) {
            // Reuse an existing headless prefix so an older binary rejects the
            // subcommand instead of mistaking it for an ordinary GUI launch.
            ("--supervise-acp-runtime", [subcommand]) if subcommand == "--awake-clock" => {
                let stdin = std::io::stdin();
                let stdout = std::io::stdout();
                serve_awake_clock(&mut stdin.lock(), &mut stdout.lock(), awake_milliseconds)?;
                Ok(0)
            }
            ("--supervise-acp-runtime", [subcommand]) if subcommand == "--codex-installations" => {
                let local_app_data = std::env::var_os("LOCALAPPDATA")
                    .ok_or("CODEX_INSTALLATION_INVENTORY_UNAVAILABLE")?;
                let stdout = std::io::stdout();
                crate::installed_codex::write_installation_inventory(
                    Path::new(&local_app_data),
                    &mut stdout.lock(),
                )
                .map_err(|_| "CODEX_INSTALLATION_INVENTORY_UNAVAILABLE")?;
                Ok(0)
            }
            ("--supervise-acp-runtime", [subcommand, ..])
                if subcommand == "--codex-installations" =>
            {
                Err("ACP_PROCESS_COMMAND_INVALID")
            }
            ("--supervise-acp-runtime", [subcommand]) if subcommand == "--muse-installation" => {
                let local_app_data = std::env::var_os("LOCALAPPDATA")
                    .ok_or("MUSE_INSTALLATION_INVENTORY_UNAVAILABLE")?;
                let config_home = std::env::var_os("XDG_CONFIG_HOME");
                let profile = std::env::var_os("USERPROFILE");
                let stdout = std::io::stdout();
                crate::installed_muse::write_installation_inventory(
                    Path::new(&local_app_data),
                    config_home.as_deref().map(Path::new),
                    profile.as_deref().map(Path::new),
                    &mut stdout.lock(),
                )
                .map_err(|_| "MUSE_INSTALLATION_INVENTORY_UNAVAILABLE")?;
                Ok(0)
            }
            ("--supervise-acp-runtime", [subcommand, ..])
                if subcommand == "--muse-installation" =>
            {
                Err("ACP_PROCESS_COMMAND_INVALID")
            }
            ("--supervise-acp-runtime", [executable, entry, receipt, owner]) => {
                let owner_pid = owner
                    .to_str()
                    .and_then(|value| value.parse::<u32>().ok())
                    .filter(|pid| *pid > 0)
                    .ok_or("ACP_PROCESS_OWNER_INVALID")?;
                supervise(
                    Path::new(executable),
                    Path::new(entry),
                    Path::new(receipt),
                    owner_pid,
                )
            }
            ("--quiesce-acp-runtime", [receipt]) => {
                quiesce(Path::new(receipt))?;
                println!("{{\"schemaVersion\":\"orchestra.acp-process-observation.v1\",\"state\":\"stopped\"}}");
                Ok(0)
            }
            _ => Err("ACP_PROCESS_COMMAND_INVALID"),
        }
    }

    /// Read Windows working-state time, excluding sleep, hibernation and wall-clock adjustments.
    fn awake_milliseconds() -> Result<u64> {
        let mut ticks = 0;
        if unsafe { QueryUnbiasedInterruptTime(&mut ticks) } == 0 {
            return Err("ACP_AWAKE_CLOCK_UNAVAILABLE");
        }
        Ok(ticks / 10_000)
    }

    /// Serve bounded newline queries until the owner closes stdin; a broken output pipe exits too.
    fn serve_awake_clock<R: BufRead, W: Write>(
        reader: &mut R,
        writer: &mut W,
        mut clock: impl FnMut() -> Result<u64>,
    ) -> Result<()> {
        loop {
            let mut frame = Vec::with_capacity(MAX_AWAKE_CLOCK_REQUEST_BYTES + 1);
            // Take limits allocation even if the peer never supplies a newline.
            let read =
                std::io::Read::take(&mut *reader, (MAX_AWAKE_CLOCK_REQUEST_BYTES + 1) as u64)
                    .read_until(b'\n', &mut frame)
                    .map_err(|_| "ACP_AWAKE_CLOCK_INPUT_UNAVAILABLE")?;
            if read == 0 {
                return Ok(());
            }
            let body = frame.strip_suffix(b"\n").unwrap_or(&frame);
            if body.len() > MAX_AWAKE_CLOCK_REQUEST_BYTES {
                return Err("ACP_AWAKE_CLOCK_REQUEST_TOO_LARGE");
            }
            if frame.last() != Some(&b'\n') {
                return Err("ACP_AWAKE_CLOCK_REQUEST_INVALID");
            }
            let request: AwakeClockRequest =
                serde_json::from_slice(body).map_err(|_| "ACP_AWAKE_CLOCK_REQUEST_INVALID")?;
            if request.request_id == 0 || request.request_id > MAX_SAFE_INTEGER {
                return Err("ACP_AWAKE_CLOCK_REQUEST_INVALID");
            }
            let awake_milliseconds = clock()?;
            if awake_milliseconds > MAX_SAFE_INTEGER {
                return Err("ACP_AWAKE_CLOCK_VALUE_INVALID");
            }
            serde_json::to_writer(
                &mut *writer,
                &AwakeClockResponse {
                    request_id: request.request_id,
                    awake_milliseconds,
                },
            )
            .map_err(|_| "ACP_AWAKE_CLOCK_OUTPUT_UNAVAILABLE")?;
            writer
                .write_all(b"\n")
                .and_then(|()| writer.flush())
                .map_err(|_| "ACP_AWAKE_CLOCK_OUTPUT_UNAVAILABLE")?;
        }
    }

    /// Persist ownership before spawning, and stop the whole job if its service owner exits.
    fn supervise(
        executable: &Path,
        entry: &Path,
        receipt_path: &Path,
        owner_pid: u32,
    ) -> Result<i32> {
        if !executable.is_absolute() || !entry.is_absolute() || !receipt_path.is_absolute() {
            return Err("ACP_PROCESS_PATH_INVALID");
        }
        bind_task_scratch_environment();
        let owner = open_process(owner_pid)?.ok_or("ACP_PROCESS_OWNER_STOPPED")?;
        let job_name = format!("Local\\OrchestraAcp-{}", uuid::Uuid::new_v4().simple());
        let name = wide(OsStr::new(&job_name))?;
        let job = Handle::checked(
            unsafe { CreateJobObjectW(null(), name.as_ptr()) },
            "ACP_PROCESS_JOB_CREATE_FAILED",
        )?;
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            return Err("ACP_PROCESS_JOB_IDENTITY_CONFLICT");
        }
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err("ACP_PROCESS_JOB_CONFIGURATION_FAILED");
        }
        let receipt = Receipt {
            schema_version: RECEIPT_SCHEMA.into(),
            job_name,
            owner_pid,
            owner_creation_time: creation_time(owner.0)?,
        };
        // Persist ownership before a child can exist. A failed/partial receipt
        // cannot authorize recovery, and an existing receipt is never replaced.
        let bytes = serde_json::to_vec(&receipt).map_err(|_| "ACP_PROCESS_RECEIPT_INVALID")?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(receipt_path)
            .map_err(|_| "ACP_PROCESS_RECEIPT_WRITE_FAILED")?;
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|_| "ACP_PROCESS_RECEIPT_WRITE_FAILED")?;
        let child = spawn_in_job(executable, entry, job.0)?;
        let handles = [owner.0, child.0];
        let observed = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
        if observed == WAIT_FAILED {
            return Err("ACP_PROCESS_WAIT_FAILED");
        }
        let mut exit_code = 1;
        if observed == WAIT_OBJECT_0 + 1
            && unsafe { GetExitCodeProcess(child.0, &mut exit_code) } == 0
        {
            return Err("ACP_PROCESS_EXIT_OBSERVATION_FAILED");
        }
        terminate_and_wait(job.0)?;
        Ok(if observed == WAIT_OBJECT_0 {
            71
        } else {
            exit_code.min(255) as i32
        })
    }

    /// Stop a recorded orphan only after proving its original owner is no longer running.
    fn quiesce(receipt_path: &Path) -> Result<()> {
        if !receipt_path.is_absolute() {
            return Err("ACP_PROCESS_PATH_INVALID");
        }
        let metadata =
            fs::symlink_metadata(receipt_path).map_err(|_| "ACP_PROCESS_OWNERSHIP_UNAVAILABLE")?;
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 4096 {
            return Err("ACP_PROCESS_OWNERSHIP_INVALID");
        }
        let receipt: Receipt = serde_json::from_slice(
            &fs::read(receipt_path).map_err(|_| "ACP_PROCESS_OWNERSHIP_UNAVAILABLE")?,
        )
        .map_err(|_| "ACP_PROCESS_OWNERSHIP_INVALID")?;
        let suffix = receipt
            .job_name
            .strip_prefix("Local\\OrchestraAcp-")
            .ok_or("ACP_PROCESS_OWNERSHIP_INVALID")?;
        if receipt.schema_version != RECEIPT_SCHEMA
            || suffix.len() != 32
            || !suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
            || receipt.owner_pid == 0
            || receipt.owner_creation_time == 0
        {
            return Err("ACP_PROCESS_OWNERSHIP_INVALID");
        }
        let name = wide(OsStr::new(&receipt.job_name))?;
        let handle =
            unsafe { OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, 0, name.as_ptr()) };
        if handle.is_null() {
            // A named job is destroyed only after its handles and associated
            // processes are gone. Other lookup failures are not proof of exit.
            return if unsafe { GetLastError() } == ERROR_FILE_NOT_FOUND {
                Ok(())
            } else {
                Err("ACP_PROCESS_STATE_UNAVAILABLE")
            };
        }
        let job = Handle(handle);
        if active_processes(job.0)? == 0 {
            return Ok(());
        }
        if let Some(owner) = open_process(receipt.owner_pid)? {
            if creation_time(owner.0)? == receipt.owner_creation_time
                && unsafe { WaitForSingleObject(owner.0, 0) } != WAIT_OBJECT_0
            {
                return Err("ACP_PROCESS_OWNER_STILL_RUNNING");
            }
        }
        terminate_and_wait(job.0)
    }

    /// Distinguish a departed process from denied or otherwise unavailable process evidence.
    fn open_process(pid: u32) -> Result<Option<Handle>> {
        let value = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if value.is_null() {
            if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                Ok(None)
            } else {
                Err("ACP_PROCESS_STATE_UNAVAILABLE")
            }
        } else {
            Ok(Some(Handle(value)))
        }
    }

    /// Read process identity evidence so PID reuse cannot authorize orphan recovery.
    fn creation_time(process: HANDLE) -> Result<u64> {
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
            return Err("ACP_PROCESS_IDENTITY_UNAVAILABLE");
        }
        Ok((u64::from(times[0].dwHighDateTime) << 32) | u64::from(times[0].dwLowDateTime))
    }

    /// Query the complete Job Object membership rather than checking only its initial child.
    fn active_processes(job: HANDLE) -> Result<u32> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        if unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicAccountingInformation,
                (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                null_mut(),
            )
        } == 0
        {
            return Err("ACP_PROCESS_STATE_UNAVAILABLE");
        }
        Ok(accounting.ActiveProcesses)
    }

    /// Confirm every process left the job within the deadline before reporting a successful stop.
    fn terminate_and_wait(job: HANDLE) -> Result<()> {
        if unsafe { TerminateJobObject(job, 71) } == 0 {
            return Err("ACP_PROCESS_STOP_FAILED");
        }
        let deadline = Instant::now() + STOP_TIMEOUT;
        loop {
            if active_processes(job)? == 0 {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("ACP_PROCESS_STOP_UNCONFIRMED");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Assign the job at process creation and inherit only the three intended control streams.
    fn spawn_in_job(executable: &Path, entry: &Path, job: HANDLE) -> Result<Handle> {
        let application = wide(executable.as_os_str())?;
        let mut command = quote_argument(executable.as_os_str())?;
        command.push(b' ' as u16);
        command.extend(quote_argument(entry.as_os_str())?);
        command.push(0);
        let mut size = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size) };
        if size == 0 {
            return Err("ACP_PROCESS_ATTRIBUTES_FAILED");
        }
        // usize storage gives the required alignment; the vector owns the list.
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let attributes = storage.as_mut_ptr().cast();
        if unsafe { InitializeProcThreadAttributeList(attributes, 2, 0, &mut size) } == 0 {
            return Err("ACP_PROCESS_ATTRIBUTES_FAILED");
        }
        let result = (|| {
            let jobs = [job];
            let standard = unsafe {
                [
                    GetStdHandle(STD_INPUT_HANDLE),
                    GetStdHandle(STD_OUTPUT_HANDLE),
                    GetStdHandle(STD_ERROR_HANDLE),
                ]
            };
            if standard
                .iter()
                .any(|handle| handle.is_null() || *handle == INVALID_HANDLE_VALUE)
            {
                return Err("ACP_PROCESS_STDIO_UNAVAILABLE");
            }
            for (attribute, values) in [
                (PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs[..]),
                (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &standard[..]),
            ] {
                if unsafe {
                    UpdateProcThreadAttribute(
                        attributes,
                        0,
                        attribute as usize,
                        values.as_ptr().cast::<c_void>(),
                        size_of_val(values),
                        null_mut(),
                        null(),
                    )
                } == 0
                {
                    return Err("ACP_PROCESS_ATTRIBUTES_FAILED");
                }
            }
            let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = standard[0];
            startup.StartupInfo.hStdOutput = standard[1];
            startup.StartupInfo.hStdError = standard[2];
            startup.lpAttributeList = attributes;
            let mut process: PROCESS_INFORMATION = unsafe { zeroed() };
            if unsafe {
                CreateProcessW(
                    application.as_ptr(),
                    command.as_mut_ptr(),
                    null(),
                    null(),
                    1,
                    CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                    null(),
                    null(),
                    &startup.StartupInfo,
                    &mut process,
                )
            } == 0
            {
                return Err("ACP_PROCESS_START_FAILED");
            }
            let _thread = Handle(process.hThread);
            Handle::checked(process.hProcess, "ACP_PROCESS_START_FAILED")
        })();
        unsafe { DeleteProcThreadAttributeList(attributes) };
        result
    }

    /// Convert an OS argument to NUL-terminated UTF-16, rejecting embedded terminators.
    fn wide(value: &OsStr) -> Result<Vec<u16>> {
        let mut result: Vec<u16> = value.encode_wide().collect();
        if result.contains(&0) {
            return Err("ACP_PROCESS_ARGUMENT_INVALID");
        }
        result.push(0);
        Ok(result)
    }

    /// Escape quotes and trailing backslashes according to Windows command-line parsing rules.
    fn quote_argument(value: &OsStr) -> Result<Vec<u16>> {
        let source = wide(value)?;
        let mut result = vec![b'"' as u16];
        let mut slashes = 0;
        for character in source[..source.len() - 1].iter().copied() {
            if character == b'\\' as u16 {
                slashes += 1;
                continue;
            }
            result.extend(std::iter::repeat_n(
                b'\\' as u16,
                if character == b'"' as u16 {
                    slashes * 2 + 1
                } else {
                    slashes
                },
            ));
            slashes = 0;
            result.push(character);
        }
        result.extend(std::iter::repeat_n(b'\\' as u16, slashes * 2));
        result.push(b'"' as u16);
        Ok(result)
    }

    #[cfg(test)]
    mod task_scratch_tests {
        use super::*;

        struct Fixture(PathBuf);
        impl Fixture {
            fn new() -> Self {
                let path = std::env::temp_dir()
                    .join(format!("orchestra-task-scratch-{}", uuid::Uuid::new_v4()));
                fs::create_dir(&path).unwrap();
                Self(path)
            }
            fn marker(&self, value: serde_json::Value) {
                fs::write(
                    self.0.join(".orchestra-scratch-owner.json"),
                    serde_json::to_vec(&value).unwrap(),
                )
                .unwrap();
            }
            fn owner() -> serde_json::Value {
                serde_json::json!({"schemaVersion":"orchestra.task-scratch.v1", "projectId":"project:fixture",
                    "workItemId":"task:fixture", "attemptId":"local-fixture", "fence":1})
            }
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        #[test]
        fn only_marked_regular_scratch_is_selected_without_mutating_saved_bytes_or_environment() {
            let fixture = Fixture::new();
            let before = (std::env::var_os("TEMP"), std::env::var_os("TMP"));
            assert_eq!(task_scratch_directory(fixture.0.as_os_str()), None);
            fixture.marker(Fixture::owner());
            fs::write(fixture.0.join("saved.txt"), b"saved bytes").unwrap();
            assert_eq!(
                task_scratch_directory(fixture.0.as_os_str()),
                Some(fixture.0.clone())
            );
            assert_eq!(
                fs::read(fixture.0.join("saved.txt")).unwrap(),
                b"saved bytes"
            );
            assert_eq!((std::env::var_os("TEMP"), std::env::var_os("TMP")), before);
        }

        #[test]
        fn invalid_or_oversized_owners_and_ambiguous_paths_keep_legacy_temp() {
            let fixture = Fixture::new();
            for (name, value) in [
                ("schemaVersion", serde_json::json!("other")),
                ("fence", serde_json::json!(0)),
                ("fence", serde_json::json!(9007199254740992_u64)),
                ("projectId", serde_json::json!("")),
                ("attemptId", serde_json::json!("x".repeat(513))),
                ("extra", serde_json::json!(true)),
            ] {
                let mut owner = Fixture::owner();
                owner[name] = value;
                fixture.marker(owner);
                assert_eq!(task_scratch_directory(fixture.0.as_os_str()), None);
            }
            fs::write(
                fixture.0.join(".orchestra-scratch-owner.json"),
                vec![b' '; 4097],
            )
            .unwrap();
            assert_eq!(task_scratch_directory(fixture.0.as_os_str()), None);
            fixture.marker(Fixture::owner());
            assert_eq!(task_scratch_directory(OsStr::new("relative/scratch")), None);
            assert_eq!(
                task_scratch_directory(fixture.0.join(".").as_os_str()),
                None
            );
            assert_eq!(
                task_scratch_directory(fixture.0.join("saved.txt").as_os_str()),
                None
            );
        }
    }

    #[cfg(test)]
    mod awake_clock_tests {
        use super::{awake_milliseconds, serve_awake_clock, MAX_SAFE_INTEGER};
        use std::io::{self, Cursor, Read, Write};

        #[test]
        fn exact_clock_queries_keep_identity_and_safe_integer_values() {
            let mut input = Cursor::new(format!(
                "{{\"requestId\":1}}\n{{\"requestId\":{MAX_SAFE_INTEGER}}}\n"
            ));
            let mut output = Vec::new();
            let mut samples = [41, 42].into_iter();
            serve_awake_clock(&mut input, &mut output, || Ok(samples.next().unwrap())).unwrap();
            assert_eq!(
                String::from_utf8(output).unwrap(),
                format!("{{\"requestId\":1,\"awakeMilliseconds\":41}}\n{{\"requestId\":{MAX_SAFE_INTEGER},\"awakeMilliseconds\":42}}\n")
            );
            assert_eq!(samples.next(), None);
        }

        #[test]
        fn invalid_queries_are_rejected_before_reading_the_clock() {
            for frame in [
                "{}\n",
                "{\"requestId\":0}\n",
                "{\"requestId\":-1}\n",
                "{\"requestId\":1.0}\n",
                "{\"requestId\":9007199254740992}\n",
                "{\"requestId\":18446744073709551616}\n",
                "{\"requestId\":\"1\"}\n",
                "{\"requestId\":true}\n",
                "{\"requestId\":null}\n",
                "{\"requestId\":1,\"requestId\":2}\n",
                "{\"requestId\":1,\"command\":\"private-canary\"}\n",
                "{\"requestId\":1,\"path\":\"private-canary\"}\n",
                "[]\n",
                "null\n",
                "not-json\n",
                "{\"requestId\":1}",
            ] {
                let mut output = Vec::new();
                let result = serve_awake_clock(&mut Cursor::new(frame), &mut output, || {
                    panic!("An invalid frame must not query the clock")
                });
                assert_eq!(result, Err("ACP_AWAKE_CLOCK_REQUEST_INVALID"), "{frame}");
                assert!(output.is_empty());
            }
        }

        #[test]
        fn frame_limit_is_applied_before_unbounded_line_allocation() {
            let query = "{\"requestId\":1}";
            let boundary = format!("{query}{}\n", " ".repeat(256 - query.len()));
            let mut output = Vec::new();
            serve_awake_clock(&mut Cursor::new(boundary), &mut output, || Ok(5)).unwrap();
            assert_eq!(
                String::from_utf8(output).unwrap(),
                "{\"requestId\":1,\"awakeMilliseconds\":5}\n"
            );
            for frame in [" ".repeat(257), format!("{}\n", " ".repeat(257))] {
                let mut input = Cursor::new(frame);
                let result = serve_awake_clock(&mut input, &mut Vec::new(), || {
                    panic!("An oversized frame must not query the clock")
                });
                assert_eq!(result, Err("ACP_AWAKE_CLOCK_REQUEST_TOO_LARGE"));
                assert_eq!(
                    input.position(),
                    257,
                    "The reader consumes at most 257 bytes"
                );
            }
        }

        #[test]
        fn owner_eof_exits_without_sampling_or_output() {
            let mut output = Vec::new();
            serve_awake_clock(&mut Cursor::new([]), &mut output, || {
                panic!("EOF must not query the clock")
            })
            .unwrap();
            assert!(output.is_empty());
        }

        #[test]
        fn clock_failure_and_invalid_values_do_not_emit_a_reply() {
            for sample in [Err("ACP_AWAKE_CLOCK_UNAVAILABLE"), Ok(MAX_SAFE_INTEGER + 1)] {
                let mut output = Vec::new();
                let result =
                    serve_awake_clock(&mut Cursor::new("{\"requestId\":1}\n"), &mut output, || {
                        sample
                    });
                assert_eq!(
                    result,
                    Err(if sample.is_err() {
                        "ACP_AWAKE_CLOCK_UNAVAILABLE"
                    } else {
                        "ACP_AWAKE_CLOCK_VALUE_INVALID"
                    })
                );
                assert!(output.is_empty());
            }
        }

        struct BrokenInput;
        impl Read for BrokenInput {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "private-canary"))
            }
        }
        struct BrokenOutput;
        impl Write for BrokenOutput {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "private-canary"))
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        #[test]
        fn closed_pipes_return_closed_errors_without_echoing_contents() {
            let result = serve_awake_clock(
                &mut io::BufReader::new(BrokenInput),
                &mut Vec::new(),
                || Ok(1),
            );
            assert_eq!(result, Err("ACP_AWAKE_CLOCK_INPUT_UNAVAILABLE"));
            let result = serve_awake_clock(
                &mut Cursor::new("{\"requestId\":1}\n"),
                &mut BrokenOutput,
                || Ok(1),
            );
            assert_eq!(result, Err("ACP_AWAKE_CLOCK_OUTPUT_UNAVAILABLE"));
        }

        #[test]
        fn real_windows_awake_clock_is_monotonic_and_representable() {
            let first = awake_milliseconds().unwrap();
            let second = awake_milliseconds().unwrap();
            assert!(second >= first);
            assert!(second <= MAX_SAFE_INTEGER);
        }
    }
}
