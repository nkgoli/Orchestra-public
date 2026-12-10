//! ADR-018 native Windows strong sandbox.
//!
//! A prepared, dedicated non-administrator Windows account supplies the security
//! identity. Per-attempt ACL grants expose only the leased worktree and scratch root,
//! an identity-scoped firewall rule denies external networking, and a non-breakaway Job
//! Object supplies process-tree lifetime and resource containment. Missing or drifted
//! controls fail before the requested command starts.

use crate::sandbox::{
    CommandOutcome, CommandTermination, ExecutionPolicy, IsolationAttestation, IsolationError,
    IsolationMechanism, IsolationProfile,
};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::fmt;
use std::io;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

#[derive(Debug, Default)]
struct CancellationState {
    cancelled: AtomicBool,
    admitted: AtomicBool,
}

#[derive(Clone, Debug, Default)]
pub struct CancellationToken(Arc<CancellationState>);

impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Acquire)
    }

    pub fn is_admitted(&self) -> bool {
        self.0.admitted.load(Ordering::Acquire)
    }

    fn mark_admitted(&self) {
        self.0.admitted.store(true, Ordering::Release);
    }
}

pub struct SandboxIdentityLease {
    account: String,
    domain: String,
    password: Vec<u16>,
    firewall_rule: String,
}

impl SandboxIdentityLease {
    pub fn new(
        account: impl Into<String>,
        domain: impl Into<String>,
        password: impl Into<String>,
        firewall_rule: impl Into<String>,
    ) -> Result<Self, IsolationError> {
        let account = account.into();
        let domain = domain.into();
        let mut password = password.into();
        let firewall_rule = firewall_rule.into();
        let valid_rule = !firewall_rule.is_empty()
            && firewall_rule
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
        if account.is_empty()
            || domain.is_empty()
            || password.is_empty()
            || account.contains('\0')
            || domain.contains('\0')
            || password.contains('\0')
            || !valid_rule
        {
            return Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::InvalidInput,
                "sandbox identity, password, domain, and firewall rule must be non-empty; the rule name must be ASCII-safe",
            )));
        }
        let password_utf16 = password.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: the owned String is not observed after its bytes are cleared.
        unsafe { password.as_mut_vec().fill(0) };
        Ok(Self {
            account,
            domain,
            password: password_utf16,
            firewall_rule,
        })
    }

    fn qualified_account(&self) -> String {
        format!("{}\\{}", self.domain, self.account)
    }
}

impl fmt::Debug for SandboxIdentityLease {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SandboxIdentityLease")
            .field("account", &self.account)
            .field("domain", &self.domain)
            .field("password", &"<redacted>")
            .field("firewall_rule", &self.firewall_rule)
            .finish()
    }
}

impl Drop for SandboxIdentityLease {
    fn drop(&mut self) {
        self.password.fill(0);
    }
}

#[derive(Debug)]
pub struct NativeWindowsSandboxConfig {
    identity: SandboxIdentityLease,
    memory_limit_bytes: usize,
    active_process_limit: u32,
    cpu_rate_percent: u32,
    timeout: Duration,
    output_limit_bytes: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct RuntimeExecutionControls<'a> {
    pub environment: &'a HashMap<String, String>,
    pub wall_clock_timeout: Duration,
}

impl NativeWindowsSandboxConfig {
    pub fn new(
        identity: SandboxIdentityLease,
        memory_limit_bytes: usize,
        active_process_limit: u32,
        cpu_rate_percent: u32,
        timeout: Duration,
        output_limit_bytes: usize,
    ) -> Result<Self, IsolationError> {
        if memory_limit_bytes == 0
            || active_process_limit == 0
            || !(1..=100).contains(&cpu_rate_percent)
            || timeout.is_zero()
            || output_limit_bytes == 0
        {
            return Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::InvalidInput,
                "native sandbox limits must be non-zero and CPU percent must be 1..=100",
            )));
        }
        Ok(Self {
            identity,
            memory_limit_bytes,
            active_process_limit,
            cpu_rate_percent,
            timeout,
            output_limit_bytes,
        })
    }

    pub fn development_default(identity: SandboxIdentityLease) -> Self {
        Self {
            identity,
            memory_limit_bytes: 512 * 1024 * 1024,
            active_process_limit: 32,
            cpu_rate_percent: 50,
            // Individual runner commands retain their own smaller protocol default.  The
            // runtime ceiling must also accommodate supervised preview sessions, which
            // are explicitly cancelled by their lifecycle fence rather than by a short
            // command timeout.
            timeout: Duration::from_secs(8 * 60 * 60),
            output_limit_bytes: 8 * 1024 * 1024,
        }
    }

    pub(crate) fn execute<I, S>(
        &self,
        worktree: &Path,
        policy: &ExecutionPolicy,
        program: &OsStr,
        arguments: I,
    ) -> Result<CommandOutcome, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.execute_cancellable(
            worktree,
            policy,
            program,
            arguments,
            &CancellationToken::new(),
        )
    }

    pub(crate) fn execute_cancellable<I, S>(
        &self,
        worktree: &Path,
        policy: &ExecutionPolicy,
        program: &OsStr,
        arguments: I,
        cancellation: &CancellationToken,
    ) -> Result<CommandOutcome, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.execute_cancellable_with_controls(
            worktree,
            policy,
            program,
            arguments,
            RuntimeExecutionControls {
                environment: &HashMap::new(),
                wall_clock_timeout: self.timeout,
            },
            cancellation,
        )
    }

    pub(crate) fn execute_cancellable_with_controls<I, S>(
        &self,
        worktree: &Path,
        policy: &ExecutionPolicy,
        program: &OsStr,
        arguments: I,
        controls: RuntimeExecutionControls<'_>,
        cancellation: &CancellationToken,
    ) -> Result<CommandOutcome, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        if policy.minimum_profile() > IsolationProfile::ContainerStrong {
            return Err(IsolationError::Unavailable {
                required: policy.minimum_profile(),
                attested: vec![IsolationProfile::ContainerStrong],
            });
        }
        if controls.wall_clock_timeout.is_zero() {
            return Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::InvalidInput,
                "wall-clock timeout must be greater than zero",
            )));
        }
        platform::execute(
            self,
            worktree,
            program,
            arguments,
            controls.environment,
            controls.wall_clock_timeout.min(self.timeout),
            cancellation,
        )
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub(super) fn execute<I, S>(
        _config: &NativeWindowsSandboxConfig,
        _worktree: &Path,
        _program: &OsStr,
        _arguments: I,
        _environment: &HashMap<String, String>,
        _wall_clock_timeout: Duration,
        _cancellation: &CancellationToken,
    ) -> Result<CommandOutcome, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        Err(IsolationError::Platform(io::Error::new(
            io::ErrorKind::Unsupported,
            "the native Windows sandbox is available only on Windows",
        )))
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ffi::{c_void, OsString};
    use std::fs::{self, File, OpenOptions};
    use std::io::Read;
    use std::iter::once;
    use std::mem::size_of;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::io::AsRawHandle;
    use std::path::{Component, Path, PathBuf, Prefix};
    use std::process::Command;
    use std::ptr::{null, null_mut};
    use std::time::Instant;
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{
        GetTokenInformation, LookupAccountNameW, TokenElevation, TokenUser, TOKEN_ELEVATION,
        TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::SearchPathW;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectCpuRateControlInformation,
        JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
        JOBOBJECT_CPU_RATE_CONTROL_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_CPU_RATE_CONTROL_ENABLE, JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION,
        JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_PROCESS_MEMORY,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessWithLogonW, GetExitCodeProcess, OpenProcessToken, ResumeThread,
        WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
        PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    const POLICY_VERSION: &str = "adr018-native-restricted-user-v1";
    const TIMEOUT_EXIT_CODE: u32 = 0xE018_0001;
    const CANCEL_EXIT_CODE: u32 = 0xE018_0002;
    const CANCELLATION_POLL_MS: u32 = 50;

    pub(super) fn execute<I, S>(
        config: &NativeWindowsSandboxConfig,
        worktree: &Path,
        program: &OsStr,
        arguments: I,
        environment: &HashMap<String, String>,
        wall_clock_timeout: Duration,
        cancellation: &CancellationToken,
    ) -> Result<CommandOutcome, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        if cancellation.is_cancelled() {
            return Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::Interrupted,
                "sandbox execution cancelled before admission",
            )));
        }
        let canonical_worktree = worktree.canonicalize().map_err(IsolationError::Platform)?;
        let program = resolve_program(program)?;
        let arguments: Vec<OsString> = arguments
            .into_iter()
            .map(|argument| argument.as_ref().to_owned())
            .collect();
        let nonce = sandbox_nonce(&canonical_worktree);
        let scratch = canonical_worktree
            .parent()
            .ok_or_else(|| platform_error("worktree has no parent"))?
            .join(format!(".orchestra-sandbox-{nonce}"));
        let temp = scratch.join("temp");
        fs::create_dir_all(&temp).map_err(IsolationError::Platform)?;

        let mut resources =
            SandboxResources::create(&config.identity, &canonical_worktree, &scratch, &program)?;
        let run_result = run_child(
            config,
            ChildRequest {
                identity_sid: &resources.sid,
                worktree: &canonical_worktree,
                scratch: &scratch,
                temp: &temp,
                program: &program,
                arguments: &arguments,
                environment,
                wall_clock_timeout,
                cancellation,
            },
        );
        let cleanup_result = resources.cleanup();
        let _ = fs::remove_dir_all(&scratch);

        match (run_result, cleanup_result) {
            (Ok(outcome), Ok(())) => Ok(outcome),
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error),
        }
    }

    struct ChildRequest<'a> {
        identity_sid: &'a str,
        worktree: &'a Path,
        scratch: &'a Path,
        temp: &'a Path,
        program: &'a Path,
        arguments: &'a [OsString],
        environment: &'a HashMap<String, String>,
        wall_clock_timeout: Duration,
        cancellation: &'a CancellationToken,
    }

    fn run_child(
        config: &NativeWindowsSandboxConfig,
        request: ChildRequest<'_>,
    ) -> Result<CommandOutcome, IsolationError> {
        let stdout_path = request.scratch.join("stdout.log");
        let stderr_path = request.scratch.join("stderr.log");
        let stdout = inheritable_output(&stdout_path)?;
        let stderr = inheritable_output(&stderr_path)?;
        let stdin = inheritable_input(Path::new("NUL"))?;
        let inherited_handles = [raw_handle(&stdin), raw_handle(&stdout), raw_handle(&stderr)];

        let startup = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            dwFlags: STARTF_USESTDHANDLES,
            hStdInput: inherited_handles[0],
            hStdOutput: inherited_handles[1],
            hStdError: inherited_handles[2],
            ..Default::default()
        };

        let mut process_info = PROCESS_INFORMATION::default();
        let username = wide_null(OsStr::new(&config.identity.account));
        let domain = wide_null(OsStr::new(&config.identity.domain));
        let launch_program = win32_process_path(request.program);
        let launch_worktree = win32_process_path(request.worktree);
        let launch_scratch = win32_process_path(request.scratch);
        let launch_temp = win32_process_path(request.temp);
        let program_wide = wide_null(launch_program.as_os_str());
        let mut command_line = command_line(launch_program.as_os_str(), request.arguments);
        let worktree_wide = wide_null(launch_worktree.as_os_str());
        let environment = environment_block(
            &launch_program,
            &launch_worktree,
            &launch_scratch,
            &launch_temp,
            request.environment,
        );
        let job = Job::new(config)?;

        // SAFETY: all pointers reference live, correctly sized buffers for the call.
        let created = unsafe {
            CreateProcessWithLogonW(
                username.as_ptr(),
                domain.as_ptr(),
                config.identity.password.as_ptr(),
                0,
                program_wide.as_ptr(),
                command_line.as_mut_ptr(),
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                environment.as_ptr().cast(),
                worktree_wide.as_ptr(),
                &startup,
                &mut process_info,
            )
        };
        if created == 0 {
            let source = io::Error::last_os_error();
            return Err(IsolationError::Platform(io::Error::new(
                source.kind(),
                format!("CreateProcessWithLogonW failed: {source}"),
            )));
        }
        let process = OwnedHandle(process_info.hProcess);
        let thread = OwnedHandle(process_info.hThread);

        job.assign(process.0)?;
        attest_restricted_user_token(process.0, request.identity_sid)?;

        // SAFETY: the primary thread was created suspended and is still live.
        if unsafe { ResumeThread(thread.0) } == u32::MAX {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        request.cancellation.mark_admitted();

        let started = Instant::now();
        let mut timed_out = false;
        let mut cancelled = false;
        loop {
            if request.cancellation.is_cancelled() {
                cancelled = true;
                terminate_job(&job, CANCEL_EXIT_CODE)?;
                break;
            }
            let elapsed = started.elapsed();
            if elapsed >= request.wall_clock_timeout {
                timed_out = true;
                terminate_job(&job, TIMEOUT_EXIT_CODE)?;
                break;
            }
            let remaining_ms = u32::try_from((request.wall_clock_timeout - elapsed).as_millis())
                .unwrap_or(u32::MAX - 1);
            let wait_ms = remaining_ms.clamp(1, CANCELLATION_POLL_MS);
            // SAFETY: process handle is live for the duration of the bounded wait.
            match unsafe { WaitForSingleObject(process.0, wait_ms) } {
                WAIT_OBJECT_0 => break,
                WAIT_TIMEOUT => continue,
                _ => return Err(IsolationError::Platform(io::Error::last_os_error())),
            }
        }
        if timed_out || cancelled {
            // SAFETY: wait for the terminated process so output handles are flushed/closed.
            if unsafe { WaitForSingleObject(process.0, u32::MAX) } != WAIT_OBJECT_0 {
                return Err(IsolationError::Platform(io::Error::last_os_error()));
            }
        }

        let mut exit_code = 0_u32;
        // SAFETY: process has reached a terminal state.
        if unsafe { GetExitCodeProcess(process.0, &mut exit_code) } == 0 {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }

        drop(thread);
        drop(process);
        drop(stdin);
        drop(stdout);
        drop(stderr);

        let (stdout, stdout_truncated) = read_bounded(&stdout_path, config.output_limit_bytes)?;
        let (stderr, stderr_truncated) = read_bounded(&stderr_path, config.output_limit_bytes)?;
        let mut evidence = vec![
            format!("policy={POLICY_VERSION}"),
            format!("sandboxIdentity={}", config.identity.qualified_account()),
            format!("identitySid={}", request.identity_sid),
            format!("networkRule={}", config.identity.firewall_rule),
            "network=deny_external_by_identity_firewall".to_owned(),
            "loopback=authenticated_service_boundary".to_owned(),
            format!("worktreeAcl=modify:{}", request.worktree.display()),
            "gitCommonDir=notGranted".to_owned(),
            "tokenMatchesDedicatedIdentity=true".to_owned(),
            "tokenElevated=false".to_owned(),
            "jobKillOnClose=true".to_owned(),
            "jobBreakaway=false".to_owned(),
            format!("jobActiveProcessLimit={}", config.active_process_limit),
            format!("jobMemoryLimit={}", config.memory_limit_bytes),
            format!("jobCpuHardCapPercent={}", config.cpu_rate_percent),
            "standardHandles=stdin,stdout,stderr".to_owned(),
            "environment=minimal".to_owned(),
            "interactiveWindow=disabled".to_owned(),
            format!("program={}", request.program.display()),
        ];
        if timed_out {
            evidence.push("terminatedByTimeout=true".to_owned());
        }
        if cancelled {
            evidence.push("terminatedByCancellation=true".to_owned());
        }
        if stdout_truncated || stderr_truncated {
            evidence.push("outputTruncated=true".to_owned());
        }

        Ok(CommandOutcome {
            isolation: IsolationAttestation {
                profile: IsolationProfile::ContainerStrong,
                mechanism: IsolationMechanism::WindowsNativeRestrictedUser,
                evidence,
            },
            warnings: Vec::new(),
            termination: if cancelled {
                CommandTermination::Cancelled
            } else if timed_out {
                CommandTermination::TimedOut
            } else {
                CommandTermination::Exited
            },
            status_code: i32::try_from(exit_code).ok(),
            stdout,
            stderr,
        })
    }

    fn terminate_job(job: &Job, exit_code: u32) -> Result<(), IsolationError> {
        // SAFETY: job handle is live; termination is the fail-closed timeout/cancel path.
        if unsafe { TerminateJobObject(job.0, exit_code) } == 0 {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        Ok(())
    }

    struct SandboxResources {
        sid: String,
        grants: Vec<(PathBuf, bool)>,
        cleaned: bool,
    }

    impl SandboxResources {
        fn create(
            identity: &SandboxIdentityLease,
            worktree: &Path,
            scratch: &Path,
            program: &Path,
        ) -> Result<Self, IsolationError> {
            let sid = resolve_account_sid(&identity.account)?;
            verify_firewall_rule(&identity.firewall_rule, &sid)?;
            let mut resources = Self {
                sid,
                grants: Vec::new(),
                cleaned: false,
            };
            let execution_root = worktree
                .parent()
                .ok_or_else(|| platform_error("worktree has no execution-root parent"))?;
            grant_traverse(execution_root, &resources.sid)?;
            resources.grants.push((execution_root.to_owned(), false));
            for root in [worktree, scratch] {
                grant_acl(root, &resources.sid)?;
                resources.grants.push((root.to_owned(), true));
            }
            if !is_system_program(program) {
                grant_execute(program, &resources.sid)?;
                resources.grants.push((program.to_owned(), false));
            }
            Ok(resources)
        }

        fn cleanup(&mut self) -> Result<(), IsolationError> {
            let mut first_error = None;
            for (path, recursive) in self.grants.iter().rev() {
                if let Err(error) = revoke_acl(path, &self.sid, *recursive) {
                    first_error.get_or_insert(error);
                }
            }
            self.cleaned = true;
            match first_error {
                Some(error) => Err(error),
                None => Ok(()),
            }
        }
    }

    impl Drop for SandboxResources {
        fn drop(&mut self) {
            if !self.cleaned {
                for (path, recursive) in self.grants.iter().rev() {
                    let _ = revoke_acl(path, &self.sid, *recursive);
                }
            }
        }
    }

    struct OwnedHandle(HANDLE);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: handle is uniquely owned and closed once.
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    struct Job(HANDLE);

    impl Job {
        fn new(config: &NativeWindowsSandboxConfig) -> Result<Self, IsolationError> {
            Self::new_with_limits(
                config.memory_limit_bytes,
                config.active_process_limit,
                config.cpu_rate_percent,
            )
        }

        fn new_with_limits(
            memory_limit_bytes: usize,
            active_process_limit: u32,
            cpu_rate_percent: u32,
        ) -> Result<Self, IsolationError> {
            // SAFETY: unnamed job with default security attributes.
            let handle = unsafe { CreateJobObjectW(null(), null()) };
            if handle.is_null() {
                return Err(IsolationError::Platform(io::Error::last_os_error()));
            }
            let job = Self(handle);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
                | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
                | JOB_OBJECT_LIMIT_PROCESS_MEMORY
                | JOB_OBJECT_LIMIT_JOB_MEMORY;
            limits.BasicLimitInformation.ActiveProcessLimit = active_process_limit;
            limits.ProcessMemoryLimit = memory_limit_bytes;
            limits.JobMemoryLimit = memory_limit_bytes;
            // SAFETY: structure matches JobObjectExtendedLimitInformation.
            if unsafe {
                SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            } == 0
            {
                return Err(IsolationError::Platform(io::Error::last_os_error()));
            }

            let mut cpu = JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
                ControlFlags: JOB_OBJECT_CPU_RATE_CONTROL_ENABLE
                    | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
                ..Default::default()
            };
            cpu.Anonymous.CpuRate = cpu_rate_percent * 100;
            // SAFETY: structure matches JobObjectCpuRateControlInformation.
            if unsafe {
                SetInformationJobObject(
                    job.0,
                    JobObjectCpuRateControlInformation,
                    (&cpu as *const JOBOBJECT_CPU_RATE_CONTROL_INFORMATION).cast(),
                    size_of::<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>() as u32,
                )
            } == 0
            {
                return Err(IsolationError::Platform(io::Error::last_os_error()));
            }
            Ok(job)
        }

        fn assign(&self, process: HANDLE) -> Result<(), IsolationError> {
            // SAFETY: both handles are live; CREATE_SUSPENDED prevents a pre-assignment race.
            if unsafe { AssignProcessToJobObject(self.0, process) } == 0 {
                return Err(IsolationError::Platform(io::Error::last_os_error()));
            }
            Ok(())
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: job is uniquely owned; kill-on-close contains descendants.
            unsafe { CloseHandle(self.0) };
        }
    }

    fn attest_restricted_user_token(
        process: HANDLE,
        expected_sid: &str,
    ) -> Result<(), IsolationError> {
        let mut token = null_mut();
        // SAFETY: process handle is live and TOKEN_QUERY is read-only.
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        let token = OwnedHandle(token);

        let mut elevation = TOKEN_ELEVATION::default();
        let mut returned = 0_u32;
        // SAFETY: output buffer matches TOKEN_ELEVATION.
        if unsafe {
            GetTokenInformation(
                token.0,
                TokenElevation,
                (&mut elevation as *mut TOKEN_ELEVATION).cast(),
                size_of::<TOKEN_ELEVATION>() as u32,
                &mut returned,
            )
        } == 0
        {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        if elevation.TokenIsElevated != 0 {
            return Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "sandbox identity token is elevated",
            )));
        }

        let mut required = 0_u32;
        // SAFETY: the first call obtains the required buffer length.
        unsafe {
            GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut required);
        }
        if required < size_of::<TOKEN_USER>() as u32 {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        let mut buffer = vec![0_u8; required as usize];
        // SAFETY: the buffer has the exact size requested by GetTokenInformation.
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
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        // SAFETY: a successful TokenUser query begins with TOKEN_USER.
        let token_user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
        let actual_sid = sid_to_string(token_user.User.Sid)?;
        if !actual_sid.eq_ignore_ascii_case(expected_sid) {
            return Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "sandbox token identity mismatch: expected {expected_sid}, measured {actual_sid}"
                ),
            )));
        }
        Ok(())
    }

    fn resolve_account_sid(account: &str) -> Result<String, IsolationError> {
        let account = wide_null(OsStr::new(account));
        let mut sid_length = 0_u32;
        let mut domain_length = 0_u32;
        let mut sid_use = 0_i32;
        // SAFETY: the first call obtains the required SID and domain lengths.
        unsafe {
            LookupAccountNameW(
                null(),
                account.as_ptr(),
                null_mut(),
                &mut sid_length,
                null_mut(),
                &mut domain_length,
                &mut sid_use,
            );
        }
        if sid_length == 0 {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        let mut sid = vec![0_u8; sid_length as usize];
        let mut domain = vec![0_u16; domain_length as usize];
        // SAFETY: buffers match the sizes returned by the query call.
        if unsafe {
            LookupAccountNameW(
                null(),
                account.as_ptr(),
                sid.as_mut_ptr().cast(),
                &mut sid_length,
                domain.as_mut_ptr(),
                &mut domain_length,
                &mut sid_use,
            )
        } == 0
        {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        sid_to_string(sid.as_mut_ptr().cast())
    }

    fn verify_firewall_rule(rule_name: &str, sid: &str) -> Result<(), IsolationError> {
        let system_root =
            std::env::var_os("SystemRoot").unwrap_or_else(|| OsString::from(r"C:\Windows"));
        let powershell = PathBuf::from(system_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let script = format!(
            "$r=@(Get-NetFirewallRule -Name '{rule_name}' -PolicyStore ActiveStore -ErrorAction Stop); \
             if($r.Count -ne 1 -or $r[0].Enabled -ne 'True' -or $r[0].Direction -ne 'Outbound' -or $r[0].Action -ne 'Block'){{exit 40}}; \
             $s=$r[0] | Get-NetFirewallSecurityFilter; if($null -eq $s -or $s.LocalUser -notlike '*{sid}*'){{exit 41}}; \
             $p=$r[0] | Get-NetFirewallPortFilter; if($p.Protocol -ne 'Any' -or $p.LocalPort -ne 'Any' -or $p.RemotePort -ne 'Any'){{exit 42}}; \
             $a=$r[0] | Get-NetFirewallAddressFilter; if($a.LocalAddress -ne 'Any' -or $a.RemoteAddress -ne 'Any'){{exit 43}}"
        );
        let output = Command::new(powershell)
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "RemoteSigned",
                "-Command",
                &script,
            ])
            .output()
            .map_err(IsolationError::Platform)?;
        if output.status.success() {
            Ok(())
        } else {
            Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "identity-scoped offline firewall rule {rule_name} is missing or drifted (exit {:?}): {}",
                    output.status.code(),
                    String::from_utf8_lossy(&output.stderr).trim()
                ),
            )))
        }
    }

    fn grant_acl(root: &Path, sid: &str) -> Result<(), IsolationError> {
        run_icacls(
            root,
            ["/grant", &format!("*{sid}:(OI)(CI)M"), "/T", "/C", "/Q"],
        )
    }

    fn grant_traverse(root: &Path, sid: &str) -> Result<(), IsolationError> {
        run_icacls(root, ["/grant", &format!("*{sid}:RX"), "/C", "/Q"])
    }

    fn grant_execute(program: &Path, sid: &str) -> Result<(), IsolationError> {
        run_icacls(program, ["/grant", &format!("*{sid}:RX"), "/C", "/Q"])
    }

    fn is_system_program(program: &Path) -> bool {
        [
            std::env::var_os("SystemRoot").map(PathBuf::from),
            std::env::var_os("ProgramFiles").map(PathBuf::from),
            std::env::var_os("ProgramFiles(x86)").map(PathBuf::from),
        ]
        .into_iter()
        .flatten()
        .filter_map(|root| root.canonicalize().ok())
        .any(|root| program.starts_with(root))
    }

    fn revoke_acl(root: &Path, sid: &str, recursive: bool) -> Result<(), IsolationError> {
        if !root.exists() {
            return Ok(());
        }
        if recursive {
            run_icacls(root, ["/remove:g", &format!("*{sid}"), "/T", "/C", "/Q"])
        } else {
            run_icacls(root, ["/remove:g", &format!("*{sid}"), "/C", "/Q"])
        }
    }

    fn run_icacls<const N: usize>(root: &Path, arguments: [&str; N]) -> Result<(), IsolationError> {
        let system_root =
            std::env::var_os("SystemRoot").unwrap_or_else(|| OsString::from(r"C:\Windows"));
        let icacls = PathBuf::from(system_root)
            .join("System32")
            .join("icacls.exe");
        let output = Command::new(icacls)
            .arg(root)
            .args(arguments)
            .output()
            .map_err(IsolationError::Platform)?;
        if output.status.success() {
            Ok(())
        } else {
            Err(IsolationError::Platform(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "icacls failed for {}: {}",
                    root.display(),
                    String::from_utf8_lossy(&output.stderr).trim()
                ),
            )))
        }
    }

    fn inheritable_output(path: &Path) -> Result<File, IsolationError> {
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)
            .map_err(IsolationError::Platform)?;
        make_inheritable(&file)?;
        Ok(file)
    }

    fn inheritable_input(path: &Path) -> Result<File, IsolationError> {
        let file = OpenOptions::new()
            .read(true)
            .open(path)
            .map_err(IsolationError::Platform)?;
        make_inheritable(&file)?;
        Ok(file)
    }

    fn make_inheritable(file: &File) -> Result<(), IsolationError> {
        let handle = raw_handle(file);
        // SAFETY: handle is live and owned by `file`.
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        Ok(())
    }

    fn raw_handle(file: &File) -> HANDLE {
        file.as_raw_handle().cast()
    }

    fn read_bounded(path: &Path, limit: usize) -> Result<(Vec<u8>, bool), IsolationError> {
        let file = File::open(path).map_err(IsolationError::Platform)?;
        let mut bytes = Vec::with_capacity(limit.min(64 * 1024));
        file.take((limit + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(IsolationError::Platform)?;
        let truncated = bytes.len() > limit;
        bytes.truncate(limit);
        Ok((bytes, truncated))
    }

    fn sid_to_string(sid: *mut c_void) -> Result<String, IsolationError> {
        let mut text = null_mut();
        // SAFETY: SID is valid and output is released with LocalFree.
        if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        let mut length = 0_usize;
        // SAFETY: returned SID string is NUL-terminated.
        unsafe {
            while *text.add(length) != 0 {
                length += 1;
            }
        }
        // SAFETY: buffer is valid for `length` UTF-16 units.
        let value = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
        // SAFETY: ConvertSidToStringSidW allocates with LocalAlloc.
        unsafe { LocalFree(text.cast()) };
        Ok(value)
    }

    fn resolve_program(program: &OsStr) -> Result<PathBuf, IsolationError> {
        let candidate = PathBuf::from(program);
        if candidate.is_absolute() {
            return candidate.canonicalize().map_err(IsolationError::Platform);
        }
        let filename = wide_null(program);
        let extension = wide_null(OsStr::new(".exe"));
        let mut buffer = vec![0_u16; 32_768];
        // SAFETY: output buffer is writable and all input strings are NUL-terminated.
        let length = unsafe {
            SearchPathW(
                null(),
                filename.as_ptr(),
                extension.as_ptr(),
                buffer.len() as u32,
                buffer.as_mut_ptr(),
                null_mut(),
            )
        };
        if length == 0 || length as usize >= buffer.len() {
            return Err(IsolationError::Platform(io::Error::last_os_error()));
        }
        buffer.truncate(length as usize);
        PathBuf::from(OsString::from_wide(&buffer))
            .canonicalize()
            .map_err(IsolationError::Platform)
    }

    fn win32_process_path(path: &Path) -> PathBuf {
        let text = path.as_os_str().to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{rest}"))
        } else if let Some(rest) = text.strip_prefix(r"\\?\") {
            PathBuf::from(rest)
        } else {
            path.to_owned()
        }
    }

    fn environment_block(
        program: &Path,
        worktree: &Path,
        scratch: &Path,
        temp: &Path,
        forwarded: &HashMap<String, String>,
    ) -> Vec<u16> {
        let system_root =
            std::env::var_os("SystemRoot").unwrap_or_else(|| OsString::from(r"C:\Windows"));
        let system32 = PathBuf::from(&system_root).join("System32");
        let mut path = OsString::from(system32);
        if let Some(parent) = program.parent() {
            path.push(";");
            path.push(parent);
        }
        let mut values = vec![
            (OsString::from("HOME"), scratch.as_os_str().to_owned()),
            (OsString::from("ORCHESTRA_SANDBOX"), OsString::from("1")),
            (OsString::from("PATH"), path),
            (OsString::from("SystemRoot"), system_root.clone()),
            (OsString::from("TEMP"), temp.as_os_str().to_owned()),
            (OsString::from("TMP"), temp.as_os_str().to_owned()),
            (
                OsString::from("USERPROFILE"),
                scratch.as_os_str().to_owned(),
            ),
            (OsString::from("WINDIR"), system_root),
        ];
        values.extend(
            forwarded
                .iter()
                .map(|(name, value)| (OsString::from(name), OsString::from(value))),
        );
        values.sort_by_key(|(name, _)| name.to_string_lossy().to_ascii_uppercase());
        let mut block = Vec::new();
        if let Some(Component::Prefix(prefix)) = worktree.components().next() {
            let drive = match prefix.kind() {
                Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some(letter),
                _ => None,
            };
            if let Some(letter) = drive {
                block.extend(
                    format!("={}:", char::from(letter).to_ascii_uppercase()).encode_utf16(),
                );
                block.push('=' as u16);
                block.extend(worktree.as_os_str().encode_wide());
                block.push(0);
            }
        }
        for (name, value) in values {
            block.extend(name.encode_wide());
            block.push('=' as u16);
            block.extend(value.encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    fn command_line(program: &OsStr, arguments: &[OsString]) -> Vec<u16> {
        let mut command = Vec::new();
        append_quoted(&mut command, program);
        for argument in arguments {
            command.push(' ' as u16);
            append_quoted(&mut command, argument);
        }
        command.push(0);
        command
    }

    fn append_quoted(output: &mut Vec<u16>, argument: &OsStr) {
        let value: Vec<u16> = argument.encode_wide().collect();
        let needs_quotes = value.is_empty()
            || value
                .iter()
                .any(|character| matches!(*character, 9 | 32 | 34));
        if !needs_quotes {
            output.extend(value);
            return;
        }
        output.push('"' as u16);
        let mut slashes = 0_usize;
        for character in value {
            if character == '\\' as u16 {
                slashes += 1;
            } else if character == '"' as u16 {
                output.extend(std::iter::repeat_n('\\' as u16, slashes * 2 + 1));
                output.push(character);
                slashes = 0;
            } else {
                output.extend(std::iter::repeat_n('\\' as u16, slashes));
                output.push(character);
                slashes = 0;
            }
        }
        output.extend(std::iter::repeat_n('\\' as u16, slashes * 2));
        output.push('"' as u16);
    }

    fn wide_null(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(once(0)).collect()
    }

    fn sandbox_nonce(worktree: &Path) -> String {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let mut hash = 0xcbf2_9ce4_8422_2325_u64;
        for unit in worktree.as_os_str().encode_wide() {
            hash ^= u64::from(unit);
            hash = hash.wrapping_mul(0x100_0000_01b3);
        }
        format!("{:x}.{:x}.{:x}", std::process::id(), timestamp, hash)
    }

    fn platform_error(message: impl Into<String>) -> IsolationError {
        IsolationError::Platform(io::Error::other(message.into()))
    }

    #[cfg(test)]
    mod tests {
        use super::{append_quoted, command_line};
        use std::ffi::{OsStr, OsString};
        use std::os::windows::ffi::OsStringExt;

        #[test]

        fn command_line_quotes_spaces_quotes_and_trailing_slashes() {
            let args = vec![
                OsString::from("plain"),
                OsString::from("two words"),
                OsString::from(r#"quote"inside"#),
                OsString::from(r"C:\trailing slash\"),
            ];
            let encoded = command_line(OsStr::new(r"C:\Program Files\tool.exe"), &args);
            let text = OsString::from_wide(&encoded[..encoded.len() - 1])
                .to_string_lossy()
                .into_owned();
            assert!(text.starts_with(r#""C:\Program Files\tool.exe" plain "two words""#));
            assert!(text.contains(r#""quote\"inside""#));
            assert!(text.ends_with(r#""C:\trailing slash\\""#));
        }

        #[test]

        fn empty_argument_is_preserved() {
            let mut encoded = Vec::new();
            append_quoted(&mut encoded, OsStr::new(""));
            assert_eq!(encoded, vec!['"' as u16, '"' as u16]);
        }
    }
}
