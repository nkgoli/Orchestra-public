//! The desktop's independent service must not inherit its caller's kill-on-close
//! lifetime. ACP Task jobs are separate and deliberately never use this launcher.

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

#[cfg(windows)]
pub(crate) fn current_job_limits() -> Result<Option<u32>, ()> {
    use windows_sys::Win32::System::{
        JobObjects::{
            IsProcessInJob, JobObjectExtendedLimitInformation, QueryInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        },
        Threading::GetCurrentProcess,
    };
    let mut in_job = 0;
    if unsafe { IsProcessInJob(GetCurrentProcess(), std::ptr::null_mut(), &mut in_job) } == 0 {
        return Err(());
    }
    if in_job == 0 {
        return Ok(None);
    }
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe {
        QueryInformationJobObject(
            std::ptr::null_mut(),
            JobObjectExtendedLimitInformation,
            (&mut limits as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(());
    }
    Ok(Some(limits.BasicLimitInformation.LimitFlags))
}

#[cfg(windows)]
fn background_flags(limits: Option<u32>) -> u32 {
    use windows_sys::Win32::System::JobObjects::JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    CREATE_NO_WINDOW
        | if limits.is_some_and(|flags| flags & JOB_OBJECT_LIMIT_BREAKAWAY_OK != 0) {
            CREATE_BREAKAWAY_FROM_JOB
        } else {
            0
        }
}

pub(crate) fn record_desktop_lifetime(diagnostics: &crate::diagnostics::NativeDiagnostics) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::JobObjects::{
            JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
        };
        let reason = match current_job_limits() {
            Ok(None) => "DESKTOP_OUTSIDE_CALLER_JOB",
            Ok(Some(flags))
                if flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE != 0
                    && flags & JOB_OBJECT_LIMIT_BREAKAWAY_OK != 0 =>
            {
                "DESKTOP_KILL_ON_CLOSE_BREAKAWAY_ALLOWED"
            }
            Ok(Some(flags)) if flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE != 0 => {
                "DESKTOP_KILL_ON_CLOSE_BOUND"
            }
            Ok(Some(flags)) if flags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK != 0 => {
                "DESKTOP_PARENT_JOB_SILENT_BREAKAWAY"
            }
            Ok(Some(_)) => "DESKTOP_PARENT_JOB_RETAINED",
            Err(()) => "DESKTOP_PARENT_JOB_QUERY_UNAVAILABLE",
        };
        let _ = diagnostics.record_internal(
            crate::diagnostics::DiagnosticSeverity::Info,
            "DESKTOP_PROCESS_LIFETIME",
            Some(reason),
            None,
        );
    }
    #[cfg(not(windows))]
    let _ = diagnostics;
}

pub(crate) fn configure_background(
    command: &mut std::process::Command,
    diagnostics: Option<&crate::diagnostics::NativeDiagnostics>,
) {
    #[cfg(windows)]
    {
        use crate::diagnostics::DiagnosticSeverity;
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::JobObjects::{
            JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
        };
        let observed = current_job_limits();
        let reason = match observed {
            Ok(Some(flags)) if flags & JOB_OBJECT_LIMIT_BREAKAWAY_OK != 0 => {
                Some("PARENT_JOB_BREAKAWAY_ALLOWED")
            }
            Ok(Some(flags)) if flags & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK != 0 => {
                Some("PARENT_JOB_SILENT_BREAKAWAY")
            }
            Ok(Some(flags)) if flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE != 0 => {
                Some("PARENT_JOB_LIFETIME_RESTRICTED")
            }
            Err(()) => Some("PARENT_JOB_OBSERVATION_UNAVAILABLE"),
            _ => None,
        };
        // An explicit breakaway is requested only when that job authorizes it.
        // Windows still enforces every outer job. A denied spawn is not retried
        // by silently attaching the independent service to a destructive lifetime.
        command.creation_flags(background_flags(observed.ok().flatten()));
        if let (Some(diagnostics), Some(reason)) = (diagnostics, reason) {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Info,
                "NATIVE_BACKGROUND_LIFETIME_OBSERVED",
                Some(reason),
                None,
            );
        }
    }
    #[cfg(not(windows))]
    let _ = (command, diagnostics);
}

/// An allowed inner breakaway does not prove that every inherited job released
/// the child. Query its actual pinned process handle after successful creation.
pub(crate) fn record_spawned_lifetime(
    child: &std::process::Child,
    diagnostics: Option<&crate::diagnostics::NativeDiagnostics>,
) {
    #[cfg(windows)]
    if let Some(diagnostics) = diagnostics {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::IsProcessInJob;
        let mut member = 0;
        let reason = if unsafe {
            IsProcessInJob(
                child.as_raw_handle().cast(),
                std::ptr::null_mut(),
                &mut member,
            )
        } == 0
        {
            "CHILD_JOB_QUERY_UNAVAILABLE"
        } else if member != 0 {
            "CHILD_JOB_LIFETIME_UNCONFIRMED"
        } else {
            "CHILD_OUTSIDE_CALLER_JOB"
        };
        diagnostics.record_child_lifetime(child.id(), reason);
    }
    #[cfg(not(windows))]
    let _ = (child, diagnostics);
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    };
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::{
        Foundation::{FILETIME, HANDLE, WAIT_TIMEOUT},
        Storage::Packaging::Appx::GetCurrentPackageFullName,
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
                JobObjectExtendedLimitInformation, SetInformationJobObject,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::{
                CreateProcessW, GetProcessTimes, OpenProcess, ResumeThread, TerminateProcess,
                WaitForSingleObject, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
                PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
                PROCESS_TERMINATE, STARTUPINFOW,
            },
        },
    };

    const FIXTURE: &str = "process_lifetime::tests::background_process_fixture";

    fn created(handle: HANDLE) -> u64 {
        let mut creation = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut exit = creation;
        let mut kernel = creation;
        let mut user = creation;
        assert_ne!(
            unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) },
            0
        );
        (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime)
    }

    struct FixtureProcess(OwnedHandle);
    impl Drop for FixtureProcess {
        fn drop(&mut self) {
            let handle = self.0.as_raw_handle().cast();
            if unsafe { WaitForSingleObject(handle, 0) } == WAIT_TIMEOUT {
                unsafe {
                    TerminateProcess(handle, 0);
                    WaitForSingleObject(handle, 5_000);
                }
            }
        }
    }

    #[test]
    fn background_process_fixture() {
        let Ok(mode) = std::env::var("ORCHESTRA_TEST_JOB_MODE") else {
            return;
        };
        if mode == "service" {
            let report =
                std::path::PathBuf::from(std::env::var_os("ORCHESTRA_TEST_JOB_REPORT").unwrap())
                    .with_extension("service.json");
            let mut package_chars = 0;
            let package_status =
                unsafe { GetCurrentPackageFullName(&mut package_chars, std::ptr::null_mut()) };
            std::fs::write(report, serde_json::to_vec(&serde_json::json!({"pid":std::process::id(),
                "packageStatus":package_status, "nonce":std::env::var("ORCHESTRA_TEST_JOB_NONCE").unwrap()})).unwrap()).unwrap();
            std::thread::sleep(Duration::from_secs(30));
            return;
        }
        assert_eq!(mode, "launcher");
        let report = std::env::var_os("ORCHESTRA_TEST_JOB_REPORT").unwrap();
        let nonce = std::env::var("ORCHESTRA_TEST_JOB_NONCE").unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", FIXTURE])
            .env("ORCHESTRA_TEST_JOB_MODE", "service")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if std::env::var("ORCHESTRA_TEST_JOB_FIXED").as_deref() == Ok("1") {
            configure_background(&mut command, None);
        } else {
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let child = command.spawn().unwrap();
        let creation = created(child.as_raw_handle().cast());
        let mut package_chars = 0;
        let package_status =
            unsafe { GetCurrentPackageFullName(&mut package_chars, std::ptr::null_mut()) };
        let service_report = std::path::PathBuf::from(&report).with_extension("service.json");
        let deadline = Instant::now() + Duration::from_secs(5);
        let service_record = loop {
            if let Ok(bytes) = std::fs::read(&service_report) {
                if let Ok(record) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    break record;
                }
            }
            assert!(
                Instant::now() < deadline,
                "service fixture did not announce its package identity"
            );
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(service_record["pid"].as_u64(), Some(child.id() as u64));
        assert_eq!(service_record["nonce"].as_str(), Some(nonce.as_str()));
        std::fs::write(
            report,
            serde_json::to_vec(&serde_json::json!({"pid":child.id(),
            "creation":creation.to_string(), "nonce":nonce, "launcherPackageStatus":package_status,
            "servicePackageStatus":service_record["packageStatus"]}))
            .unwrap(),
        )
        .unwrap();
        // The owning test closes this exact disposable job, rather than waiting.
        std::thread::sleep(Duration::from_secs(30));
        drop(child);
    }

    fn launcher_in_job(
        job: HANDLE,
        report: &std::path::Path,
        nonce: &str,
        fixed: bool,
    ) -> FixtureProcess {
        let executable = std::env::current_exe().unwrap();
        let application: Vec<u16> = executable
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let mut command: Vec<u16> = format!("\"{}\" --exact {FIXTURE}", executable.display())
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut environment: Vec<(std::ffi::OsString, std::ffi::OsString)> = std::env::vars_os()
            .filter(|(name, _)| !name.to_string_lossy().starts_with("ORCHESTRA_TEST_JOB_"))
            .collect();
        environment.extend([
            ("ORCHESTRA_TEST_JOB_MODE".into(), "launcher".into()),
            (
                "ORCHESTRA_TEST_JOB_REPORT".into(),
                report.as_os_str().to_owned(),
            ),
            ("ORCHESTRA_TEST_JOB_NONCE".into(), nonce.into()),
            (
                "ORCHESTRA_TEST_JOB_FIXED".into(),
                if fixed { "1".into() } else { "0".into() },
            ),
        ]);
        environment.sort_by_key(|(name, _)| name.to_string_lossy().to_uppercase());
        let mut block = Vec::<u16>::new();
        for (name, value) in environment {
            block.extend(name.encode_wide());
            block.push(b'=' as u16);
            block.extend(value.encode_wide());
            block.push(0);
        }
        block.push(0);
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of_val(&startup) as u32;
        let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        assert_ne!(
            unsafe {
                CreateProcessW(
                    application.as_ptr(),
                    command.as_mut_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    0,
                    CREATE_SUSPENDED
                        | CREATE_UNICODE_ENVIRONMENT
                        | background_flags(current_job_limits().ok().flatten()),
                    block.as_ptr().cast(),
                    std::ptr::null(),
                    &startup,
                    &mut process,
                )
            },
            0,
            "create owned fixture"
        );
        let parent =
            FixtureProcess(unsafe { OwnedHandle::from_raw_handle(process.hProcess.cast()) });
        let thread = unsafe { OwnedHandle::from_raw_handle(process.hThread.cast()) };
        assert_ne!(
            unsafe { AssignProcessToJobObject(job, parent.0.as_raw_handle().cast()) },
            0
        );
        assert_ne!(
            unsafe { ResumeThread(thread.as_raw_handle().cast()) },
            u32::MAX
        );
        parent
    }

    #[test]
    fn nfr_rel_001_independent_service_survives_the_launchers_disposable_job_closing() {
        for fixed in [false, true] {
            let nonce = uuid::Uuid::new_v4().to_string();
            let root = std::env::temp_dir().join(format!("orchestra-job-lifetime-{nonce}"));
            std::fs::create_dir_all(&root).unwrap();
            let report = root.join("child.json");
            let raw_job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            assert!(!raw_job.is_null());
            let job = unsafe { OwnedHandle::from_raw_handle(raw_job.cast()) };
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            assert_ne!(
                unsafe {
                    SetInformationJobObject(
                        job.as_raw_handle().cast(),
                        JobObjectExtendedLimitInformation,
                        (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                        std::mem::size_of_val(&limits) as u32,
                    )
                },
                0
            );
            let launcher = launcher_in_job(job.as_raw_handle().cast(), &report, &nonce, fixed);
            let deadline = Instant::now() + Duration::from_secs(10);
            let record = loop {
                if let Ok(bytes) = std::fs::read(&report) {
                    if let Ok(record) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                        break record;
                    }
                }
                assert!(
                    Instant::now() < deadline,
                    "fixture launch report was not delivered"
                );
                std::thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(record["nonce"].as_str(), Some(nonce.as_str()));
            let mut package_chars = 0;
            let expected_package =
                unsafe { GetCurrentPackageFullName(&mut package_chars, std::ptr::null_mut()) };
            assert_eq!(
                record["launcherPackageStatus"].as_i64(),
                Some(expected_package as i64)
            );
            assert_eq!(
                record["servicePackageStatus"].as_i64(),
                Some(expected_package as i64)
            );
            let pid = record["pid"].as_u64().unwrap() as u32;
            let raw = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | PROCESS_TERMINATE,
                    0,
                    pid,
                )
            };
            assert!(!raw.is_null());
            let service_handle = unsafe { OwnedHandle::from_raw_handle(raw.cast()) };
            assert_eq!(
                created(service_handle.as_raw_handle().cast()).to_string(),
                record["creation"].as_str().unwrap()
            );
            // Only after exact creation-time proof may cleanup own a terminate
            // capability; a reused PID must merely close the read handle.
            let service = FixtureProcess(service_handle);
            let mut in_job = 0;
            assert_ne!(
                unsafe {
                    IsProcessInJob(
                        service.0.as_raw_handle().cast(),
                        job.as_raw_handle().cast(),
                        &mut in_job,
                    )
                },
                0
            );
            assert_eq!(in_job != 0, !fixed);
            assert_eq!(
                unsafe { WaitForSingleObject(service.0.as_raw_handle().cast(), 0) },
                WAIT_TIMEOUT
            );
            drop(job); // Kills only this fixture launcher and its inherited children.
            assert_eq!(
                unsafe { WaitForSingleObject(launcher.0.as_raw_handle().cast(), 5_000) },
                0
            );
            if fixed {
                assert_eq!(
                    unsafe { WaitForSingleObject(service.0.as_raw_handle().cast(), 100) },
                    WAIT_TIMEOUT,
                    "the independent service must survive launcher-job teardown"
                );
            } else {
                assert_eq!(
                    unsafe { WaitForSingleObject(service.0.as_raw_handle().cast(), 5_000) },
                    0,
                    "the legacy service must reproduce the inherited-lifetime failure"
                );
            }
            drop(service);
            drop(launcher);
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[test]
    fn nfr_rel_001_background_breakaway_requires_the_parent_jobs_permission() {
        assert_eq!(background_flags(None), CREATE_NO_WINDOW);
        assert_eq!(background_flags(Some(0x2000)), CREATE_NO_WINDOW);
        assert_eq!(
            background_flags(Some(0x2800)),
            CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB
        );
        assert_eq!(background_flags(Some(0x3000)), CREATE_NO_WINDOW);
    }

    #[test]
    fn nfr_rel_001_actual_spawned_child_reports_retained_job_after_creation() {
        let root =
            std::env::temp_dir().join(format!("orchestra-child-lifetime-{}", uuid::Uuid::new_v4()));
        let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        assert!(!raw.is_null());
        let job = unsafe { OwnedHandle::from_raw_handle(raw.cast()) };
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        assert_ne!(
            unsafe {
                SetInformationJobObject(
                    job.as_raw_handle().cast(),
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )
            },
            0
        );
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "process_diagnostics::tests::nfr_rel_001_stderr_writer_fixture",
            ])
            .env("ORCHESTRA_TEST_HOLD_STDERR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let assigned = unsafe {
            AssignProcessToJobObject(job.as_raw_handle().cast(), child.as_raw_handle().cast())
        };
        if assigned == 0 {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert_ne!(assigned, 0);
        let diagnostics = crate::diagnostics::NativeDiagnostics::new(root.clone());
        record_spawned_lifetime(&child, Some(&diagnostics));
        drop(job);
        let _ = child.wait().unwrap();
        let evidence = std::fs::read_to_string(root.join("logs").join("desktop.jsonl")).unwrap();
        assert!(evidence.contains("NATIVE_CHILD_PROCESS_LIFETIME"));
        assert!(evidence.contains("CHILD_JOB_LIFETIME_UNCONFIRMED"));
        assert!(evidence.contains("\"severity\":\"warning\""));
        assert!(evidence.contains(&format!("\"childProcessId\":{}", child.id())));
        assert!(!evidence.contains("orchestra-child-lifetime"));
        let _ = std::fs::remove_dir_all(root);
    }
}
