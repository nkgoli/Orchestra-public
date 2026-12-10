//! Content-free native failure evidence. Never retain stderr, panic payloads or paths.

use std::io::Read;
use std::sync::{
    atomic::{AtomicBool, AtomicU8, Ordering},
    mpsc, Arc,
};

/// A streaming recognizer with constant storage, including across read boundaries.
/// These exact runtime signatures are evidence of a fatal runtime category only.
pub(crate) struct FatalStderrClassifier {
    tail: Vec<u8>,
    category: u8,
}

impl FatalStderrClassifier {
    pub(crate) fn new() -> Self {
        Self {
            tail: Vec::with_capacity(256),
            category: 0,
        }
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) {
        const SIGNATURES: &[(&[u8], u8)] = &[
            (b"FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", 1),
            (b"FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory", 1),
            (b"FATAL ERROR: NewSpace::Rebalance Allocation failed - JavaScript heap out of memory", 1),
            (b"Fatal process out of memory", 1),
            (b"Assertion failed:", 2),
        ];
        for byte in bytes {
            self.tail.push(*byte);
            if self.tail.len() > 192 {
                self.tail.remove(0);
            }
            for (signature, category) in SIGNATURES {
                if self.tail.ends_with(signature) && (self.category == 0 || *category == 1) {
                    self.category = *category;
                }
            }
        }
    }
}

/// Drain all output so a full pipe cannot block the service. Retain only one enum.
pub(crate) struct FatalStderrDrain {
    category: Arc<AtomicU8>,
    done: mpsc::Receiver<()>,
    stop: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl FatalStderrDrain {
    fn stop_and_join(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            worker.thread().unpark();
            let _ = worker.join();
        }
    }
}

impl Drop for FatalStderrDrain {
    fn drop(&mut self) {
        self.stop_and_join();
    }
}

#[cfg(windows)]
fn read_ready(reader: &mut std::process::ChildStderr, bytes: &mut [u8]) -> std::io::Result<usize> {
    use std::os::windows::io::AsRawHandle;
    // This signature is the Win32 PeekNamedPipe ABI. It never consumes bytes or
    // waits for a writer, unlike ReadFile on an empty inherited anonymous pipe.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn PeekNamedPipe(
            pipe: *mut core::ffi::c_void,
            buffer: *mut core::ffi::c_void,
            size: u32,
            read: *mut u32,
            available: *mut u32,
            left: *mut u32,
        ) -> i32;
    }
    let mut available = 0;
    if unsafe {
        PeekNamedPipe(
            reader.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut available,
            std::ptr::null_mut(),
        )
    } == 0
    {
        let error = std::io::Error::last_os_error();
        return if error.raw_os_error() == Some(109) {
            Ok(0)
        } else {
            Err(error)
        };
    }
    if available == 0 {
        return Err(std::io::ErrorKind::WouldBlock.into());
    }
    let count = bytes.len().min(available as usize);
    reader.read(&mut bytes[..count])
}

#[cfg(not(windows))]
fn read_ready(reader: &mut std::process::ChildStderr, bytes: &mut [u8]) -> std::io::Result<usize> {
    reader.read(bytes)
}

#[cfg(unix)]
fn prepare_nonblocking(reader: &std::process::ChildStderr) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    unsafe extern "C" {
        fn fcntl(fd: i32, command: i32, ...) -> i32;
    }
    #[cfg(target_os = "macos")]
    const NONBLOCK: i32 = 4;
    #[cfg(not(target_os = "macos"))]
    const NONBLOCK: i32 = 2048;
    let flags = unsafe { fcntl(reader.as_raw_fd(), 3) };
    if flags == -1 || unsafe { fcntl(reader.as_raw_fd(), 4, flags | NONBLOCK) } == -1 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
fn prepare_nonblocking(_reader: &std::process::ChildStderr) -> std::io::Result<()> {
    Ok(())
}

impl FatalStderrDrain {
    pub(crate) fn after_exit(&self) -> u8 {
        // Wait only for the final buffered bytes. A descendant retaining stderr must
        // never suspend exit reporting or keep the renderer waiting indefinitely.
        let _ = self
            .done
            .recv_timeout(std::time::Duration::from_millis(250));
        self.category.load(Ordering::Relaxed)
    }
}

pub(crate) fn drain_fatal_stderr(reader: std::process::ChildStderr) -> Option<FatalStderrDrain> {
    prepare_nonblocking(&reader).ok()?;
    let category = Arc::new(AtomicU8::new(0));
    let observed = category.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = stop.clone();
    let (done, receiver) = mpsc::sync_channel(1);
    let worker = std::thread::Builder::new()
        .name("sidecar-fatal-observer".into())
        .spawn(move || {
            let mut reader = reader;
            let mut classifier = FatalStderrClassifier::new();
            let mut bytes = [0_u8; 4096];
            while !stopping.load(Ordering::Acquire) {
                match read_ready(&mut reader, &mut bytes) {
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::park_timeout(std::time::Duration::from_millis(10));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Ok(0) | Err(_) => {
                        break;
                    }
                    Ok(count) => {
                        classifier.push(&bytes[..count]);
                        observed.store(classifier.category, Ordering::Relaxed);
                        bytes[..count].fill(0);
                    }
                }
            }
            bytes.fill(0);
            let _ = done.send(());
        })
        .ok()?;
    Some(FatalStderrDrain {
        category,
        done: receiver,
        stop,
        worker: Some(worker),
    })
}

pub(crate) fn sidecar_exit_reason(code: Option<i32>, fatal: u8) -> &'static str {
    if fatal == 1 {
        return "SIDECAR_V8_HEAP_EXHAUSTED";
    }
    if fatal == 2 {
        return "SIDECAR_NATIVE_ASSERTION";
    }
    match code.map(|value| value as u32) {
        Some(0xC0000017 | 0xC000012D) => "SIDECAR_NATIVE_MEMORY_EXHAUSTED",
        Some(0xC0000005) => "SIDECAR_ACCESS_VIOLATION",
        Some(0xC00000FD) => "SIDECAR_STACK_OVERFLOW",
        Some(0xC0000409) => "SIDECAR_NATIVE_FAIL_FAST",
        Some(0x40000015) => "SIDECAR_NATIVE_ABORT",
        Some(0xC000013A) => "SIDECAR_CONTROL_TERMINATION",
        None => "SIDECAR_SIGNAL_EXIT",
        _ => "SIDECAR_NONZERO_EXIT",
    }
}

#[cfg(windows)]
pub(crate) fn observe_main_webview(
    window: &tauri::WebviewWindow,
    diagnostics: crate::diagnostics::NativeDiagnostics,
    generation: u64,
) {
    use tauri::Manager;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND,
            COREWEBVIEW2_PROCESS_FAILED_REASON,
        },
        ProcessFailedEventHandler,
    };
    use windows::core::Interface;
    let fallback = diagnostics.clone();
    let recovery_app = window.app_handle().clone();
    let result = window.with_webview(move |platform| {
        let attached = (|| -> windows::core::Result<()> {
            let core = unsafe { platform.controller().CoreWebView2()? };
            let observed = diagnostics.clone();
            let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(-1);
                let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON(-1);
                let mut exit = None;
                if let Some(args) = args {
                    let _ = unsafe { args.ProcessFailedKind(&mut kind) };
                    if let Ok(details) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                        let _ = unsafe { details.Reason(&mut reason) };
                        let mut value = 0;
                        if unsafe { details.ExitCode(&mut value) }.is_ok() {
                            exit = Some(value);
                        }
                    }
                }
                observed.record_webview_failure(kind.0, reason.0, exit);
                // Recover only the main renderer/browser. GPU and frame failures
                // are handled by WebView2 and must not create a reload loop.
                if matches!(kind.0, 0..=2) {
                    let app = recovery_app.clone();
                    let dispatcher = app.clone();
                    let browser_exited = kind.0 == 0;
                    let _ = dispatcher.run_on_main_thread(move || {
                        crate::main_window::process_failed(&app, generation, browser_exited);
                    });
                }
                Ok(())
            }));
            let mut token = 0;
            unsafe {
                core.add_ProcessFailed(&handler, &mut token)?;
            }
            Ok(())
        })();
        if attached.is_err() {
            let _ = diagnostics.record_internal(
                crate::diagnostics::DiagnosticSeverity::Warning,
                "DESKTOP_WEBVIEW_OBSERVER_UNAVAILABLE",
                None,
                None,
            );
        }
    });
    if result.is_err() {
        let _ = fallback.record_internal(
            crate::diagnostics::DiagnosticSeverity::Warning,
            "DESKTOP_WEBVIEW_OBSERVER_UNAVAILABLE",
            None,
            None,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nfr_rel_001_stderr_writer_fixture() {
        if std::env::var("ORCHESTRA_TEST_HOLD_STDERR").as_deref() == Ok("1") {
            std::thread::sleep(std::time::Duration::from_secs(30));
        }
    }

    #[test]
    fn nfr_rel_001_stderr_observer_closes_while_an_inherited_writer_remains_open() {
        use std::process::{Command, Stdio};
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "process_diagnostics::tests::nfr_rel_001_stderr_writer_fixture",
            ])
            .env("ORCHESTRA_TEST_HOLD_STDERR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut drain = drain_fatal_stderr(child.stderr.take().unwrap()).unwrap();
        let start = std::time::Instant::now();
        let category = drain.after_exit();
        drain.stop_and_join();
        let writer_still_alive = child.try_wait().unwrap().is_none();
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(category, 0);
        assert!(writer_still_alive);
        assert!(start.elapsed() < std::time::Duration::from_secs(2));
        assert!(drain.worker.is_none());
        assert!(
            drain.done.try_recv().is_ok(),
            "the actual reader thread completed, not only its controller"
        );
    }

    #[test]
    fn nfr_rel_001_fatal_classifier_is_bounded_split_safe_and_content_free() {
        let mut classifier = FatalStderrClassifier::new();
        for _ in 0..100 {
            classifier.push(&[b'x'; 8192]);
        }
        assert!(classifier.tail.len() <= 192);
        assert_eq!(classifier.category, 0);
        classifier.push(b"secret-file-and-token FATAL ERROR: Reached heap lim");
        classifier.push(b"it Allocation failed - JavaScript heap out of memory\nprivate stack");
        assert_eq!(
            sidecar_exit_reason(Some(134), classifier.category),
            "SIDECAR_V8_HEAP_EXHAUSTED"
        );
        classifier.push(b"Assertion failed: private-output");
        assert_eq!(
            classifier.category, 1,
            "memory evidence outranks a later assertion"
        );
    }

    #[test]
    fn nfr_rel_001_native_status_is_exact_and_does_not_invent_a_cause() {
        assert_eq!(
            sidecar_exit_reason(Some(0xC0000005_u32 as i32), 0),
            "SIDECAR_ACCESS_VIOLATION"
        );
        assert_eq!(
            sidecar_exit_reason(Some(0xC0000017_u32 as i32), 0),
            "SIDECAR_NATIVE_MEMORY_EXHAUSTED"
        );
        assert_eq!(sidecar_exit_reason(Some(9), 0), "SIDECAR_NONZERO_EXIT");
        assert_eq!(sidecar_exit_reason(None, 0), "SIDECAR_SIGNAL_EXIT");
    }
}
