//! ADR-318: a fixed profile extension closes WebRTC's direct network channel.
//! Only a native-verified extension page can acknowledge the setting or revoke it.
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU8, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

pub(super) struct PrivacyGuard {
    directory: PathBuf,
    nonce: String,
    source: Mutex<Option<String>>,
    state: AtomicU8,
}
const WAITING: u8 = 0;
const READY: u8 = 1;
const REVOKED: u8 = 2;

impl PrivacyGuard {
    pub fn prepare(profile_directory: &Path) -> Result<Arc<Self>, &'static str> {
        let directory = profile_directory.join("orchestra-network-policy");
        fs::create_dir_all(&directory).map_err(|_| "BROWSER_PRIVACY_UNAVAILABLE")?;
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        fs::write(directory.join("manifest.json"), r#"{"manifest_version":3,"name":"Orchestra browser network policy","version":"1.0","permissions":["privacy"]}"#).map_err(|_| "BROWSER_PRIVACY_UNAVAILABLE")?;
        fs::write(
            directory.join("bootstrap.html"),
            r#"<!doctype html><meta charset="utf-8"><script src="bootstrap.js"></script>"#,
        )
        .map_err(|_| "BROWSER_PRIVACY_UNAVAILABLE")?;
        let script = SCRIPT.replace("__NATIVE_NONCE__", &nonce);
        fs::write(directory.join("bootstrap.js"), script)
            .map_err(|_| "BROWSER_PRIVACY_UNAVAILABLE")?;
        Ok(Arc::new(Self {
            directory,
            nonce,
            source: Mutex::new(None),
            state: AtomicU8::new(WAITING),
        }))
    }
    pub fn navigation_allowed(&self, url: &str) -> bool {
        match self.source.lock() {
            Ok(source) => match source.as_ref() {
                Some(source) => source == url,
                None => url == "about:blank",
            },
            Err(_) => false,
        }
    }
    fn resource_allowed(&self, url: &str) -> bool {
        if url == "about:blank" {
            return true;
        }
        self.source
            .lock()
            .ok()
            .and_then(|source| {
                source.as_ref().map(|source| {
                    url == source || url == source.replace("/bootstrap.html", "/bootstrap.js")
                })
            })
            .unwrap_or(false)
    }
    fn accept_message(&self, source: &str, message: &str) -> Option<bool> {
        if self.source.lock().ok()?.as_deref() != Some(source)
            || self.state.load(Ordering::Acquire) == REVOKED
        {
            return None;
        }
        if message == format!("{}:ready", self.nonce) {
            return Some(true);
        }
        if message == format!("{}:blocked", self.nonce) {
            return Some(false);
        }
        None
    }
    /// A timeout or policy loss is terminal for this exact profile. A late ready
    /// callback cannot revive the transport after another thread revokes it.
    fn mark_ready(&self) -> bool {
        self.state
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |state| {
                (state != REVOKED).then_some(READY)
            })
            .is_ok()
    }
    pub fn is_ready(&self) -> bool {
        self.state.load(Ordering::Acquire) == READY
    }
    fn revoke(&self) {
        self.state.store(REVOKED, Ordering::Release);
    }
}
const SCRIPT: &str = r#"
(() => {
  const nonce = '__NATIVE_NONCE__';
  const setting = chrome.privacy?.network?.webRTCIPHandlingPolicy;
  let blocked = false;
  const fail = () => { blocked = true; window.chrome.webview.postMessage(nonce + ':blocked'); };
  const verify = async () => {
    if (blocked) return;
    try {
      const current = await setting.get({});
      if (current.value !== 'disable_non_proxied_udp' || current.levelOfControl !== 'controlled_by_this_extension') { fail(); return; }
      window.chrome.webview.postMessage(nonce + ':ready');
    } catch (_) { fail(); }
  };
  if (!setting) { fail(); return; }
  setting.onChange.addListener(() => { void verify(); });
  void (async () => {
    try { await setting.set({value: 'disable_non_proxied_udp'}); await verify(); }
    catch (_) { fail(); }
  })();
})();
"#;

#[cfg(windows)]
pub(super) fn install(
    control: &tauri::Webview,
    guard: Arc<PrivacyGuard>,
    on_revoked: Arc<dyn Fn() + Send + Sync>,
) -> Result<(), &'static str> {
    use webview2_com::{
        take_pwstr,
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2, ICoreWebView2Profile7, ICoreWebView2_13,
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        },
        ProcessFailedEventHandler, ProfileAddBrowserExtensionCompletedHandler,
        WebMessageReceivedEventHandler, WebResourceRequestedEventHandler,
    };
    use windows::core::{Interface, HSTRING, PWSTR};
    let (sender, receiver) = mpsc::sync_channel(1);
    let sender = Arc::new(Mutex::new(Some(sender)));
    let deadline_guard = guard.clone();
    let deadline_revoke = on_revoked.clone();
    control
        .with_webview(move |platform| {
            let result = (|| -> windows::core::Result<()> {
                let core: ICoreWebView2 = unsafe { platform.controller().CoreWebView2()? };
                unsafe {
                    core.Settings()?.SetAreHostObjectsAllowed(false)?;
                }
                let message_guard = guard.clone();
                let message_sender = sender.clone();
                let message_revoke = on_revoked.clone();
                let message = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let mut source = PWSTR::null();
                    let mut text = PWSTR::null();
                    unsafe {
                        args.Source(&mut source)?;
                        args.TryGetWebMessageAsString(&mut text)?;
                    }
                    let source = take_pwstr(source);
                    let text = take_pwstr(text);
                    match message_guard.accept_message(&source, &text) {
                        Some(true) => {
                            if !message_guard.mark_ready() {
                                return Ok(());
                            }
                            if let Ok(mut sender) = message_sender.lock() {
                                if let Some(sender) = sender.take() {
                                    let _ = sender.send(Ok(()));
                                }
                            }
                        }
                        Some(false) => {
                            message_guard.revoke();
                            message_revoke();
                            if let Ok(mut sender) = message_sender.lock() {
                                if let Some(sender) = sender.take() {
                                    let _ = sender.send(Err(()));
                                }
                            }
                        }
                        None => {}
                    }
                    Ok(())
                }));
                let resource_guard = guard.clone();
                let environment = platform.environment();
                let resource =
                    WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            let mut uri = PWSTR::null();
                            unsafe {
                                args.Request()?.Uri(&mut uri)?;
                                if !resource_guard.resource_allowed(&take_pwstr(uri)) {
                                    args.SetResponse(&environment.CreateWebResourceResponse(
                                        None,
                                        403,
                                        &HSTRING::from("Forbidden"),
                                        &HSTRING::from("Cache-Control: no-store"),
                                    )?)?;
                                }
                            }
                        }
                        Ok(())
                    }));
                let crash_guard = guard.clone();
                let crash_revoke = on_revoked.clone();
                let crash = ProcessFailedEventHandler::create(Box::new(move |_, _| {
                    crash_guard.revoke();
                    crash_revoke();
                    Ok(())
                }));
                unsafe {
                    let mut token = 0;
                    core.add_WebMessageReceived(&message, &mut token)?;
                    core.AddWebResourceRequestedFilter(
                        &HSTRING::from("*"),
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    )?;
                    core.add_WebResourceRequested(&resource, &mut token)?;
                    core.add_ProcessFailed(&crash, &mut token)?;
                }
                let core13: ICoreWebView2_13 = core.cast()?;
                let profile: ICoreWebView2Profile7 = unsafe { core13.Profile()? }.cast()?;
                let install_guard = guard.clone();
                let install_sender = sender.clone();
                let install_revoke = on_revoked.clone();
                let completed = ProfileAddBrowserExtensionCompletedHandler::create(Box::new(
                    move |status, extension| {
                        let result = (|| -> windows::core::Result<()> {
                            status?;
                            let Some(extension) = extension else {
                                return Err(windows::core::Error::from_hresult(
                                    windows::core::HRESULT(-2147467259),
                                ));
                            };
                            let mut id = PWSTR::null();
                            unsafe {
                                extension.Id(&mut id)?;
                            }
                            let source =
                                format!("chrome-extension://{}/bootstrap.html", take_pwstr(id));
                            if let Ok(mut expected) = install_guard.source.lock() {
                                *expected = Some(source.clone());
                            }
                            unsafe {
                                core.Navigate(&HSTRING::from(source))?;
                            }
                            Ok(())
                        })();
                        if result.is_err() {
                            install_guard.revoke();
                            install_revoke();
                            if let Ok(mut sender) = install_sender.lock() {
                                if let Some(sender) = sender.take() {
                                    let _ = sender.send(Err(()));
                                }
                            }
                        }
                        Ok(())
                    },
                ));
                unsafe {
                    profile.AddBrowserExtension(
                        &HSTRING::from(guard.directory.as_os_str()),
                        &completed,
                    )?;
                }
                Ok(())
            })();
            if result.is_err() {
                guard.revoke();
                on_revoked();
                if let Ok(mut sender) = sender.lock() {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(Err(()));
                    }
                }
            }
        })
        .map_err(|_| "BROWSER_PRIVACY_UNAVAILABLE")?;
    match receiver.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) if deadline_guard.is_ready() => Ok(()),
        _ => {
            deadline_guard.revoke();
            deadline_revoke();
            Err("BROWSER_PRIVACY_UNAVAILABLE")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn guard() -> PrivacyGuard {
        PrivacyGuard {
            directory: PathBuf::new(),
            nonce: "fixed-test".into(),
            source: Mutex::new(Some("chrome-extension://fixed/bootstrap.html".into())),
            state: AtomicU8::new(WAITING),
        }
    }
    #[test]
    fn only_exact_extension_source_and_nonce_can_open_gate() {
        let guard = guard();
        assert_eq!(
            guard.accept_message("https://attacker.example", "fixed-test:ready"),
            None
        );
        assert_eq!(
            guard.accept_message("chrome-extension://fixed/bootstrap.html", "wrong:ready"),
            None
        );
        assert_eq!(
            guard.accept_message(
                "chrome-extension://fixed/bootstrap.html",
                "fixed-test:ready"
            ),
            Some(true)
        );
        guard.revoke();
        assert_eq!(
            guard.accept_message(
                "chrome-extension://fixed/bootstrap.html",
                "fixed-test:ready"
            ),
            None
        );
        assert!(!guard.is_ready());
        assert!(!guard.mark_ready());
        assert!(!guard.is_ready());
    }
    #[test]
    fn timeout_between_message_validation_and_ready_is_terminal() {
        let guard = guard();
        assert_eq!(
            guard.accept_message(
                "chrome-extension://fixed/bootstrap.html",
                "fixed-test:ready"
            ),
            Some(true)
        );
        guard.revoke();
        assert!(!guard.mark_ready());
        assert!(!guard.is_ready());
    }
    #[test]
    fn control_page_cannot_navigate_or_load_external_resources() {
        let guard = guard();
        assert!(guard.navigation_allowed("chrome-extension://fixed/bootstrap.html"));
        assert!(!guard.navigation_allowed("https://example.com"));
        assert!(!guard.navigation_allowed("about:blank"));
        assert!(guard.resource_allowed("chrome-extension://fixed/bootstrap.js"));
        assert!(!guard.resource_allowed("chrome-extension://fixed/other.js"));
        assert!(!guard.resource_allowed("https://example.com"));
    }
}

#[cfg(not(windows))]
pub(super) fn install(
    _control: &tauri::Webview,
    _guard: Arc<PrivacyGuard>,
    _on_revoked: Arc<dyn Fn() + Send + Sync>,
) -> Result<(), &'static str> {
    Err("BROWSER_PRIVACY_UNAVAILABLE")
}
