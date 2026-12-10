//! Opt-in UI-161 / NFR-REL-003 acceptance for the actual native BrowserTabHost.
//! Uses hidden windows and unique disposable data roots. Never starts Orchestra services.
//! Modes: normal, revoke, unavailable, shutdown, close-shutdown. Successful-start modes load only https://example.com/.
#![allow(dead_code)]
#[cfg(windows)]
use orchestra_app_lib::{browser_tab, diagnostics};

#[cfg(windows)]
fn main() {
    use sha2::{Digest, Sha256};
    use std::{
        fs,
        sync::{
            atomic::{AtomicI32, Ordering},
            Arc,
        },
        time::{Duration, Instant},
    };
    use tauri::{Manager, WindowBuilder};
    let mode = std::env::args().nth(1).unwrap_or_else(|| "normal".into());
    if !matches!(
        mode.as_str(),
        "normal" | "revoke" | "unavailable" | "shutdown" | "close-shutdown"
    ) {
        std::process::exit(2);
    }
    // Failure injection is local to this isolated test process and its own WebView2 children.
    // Never write registry/browser policies or the user's environment.
    if mode == "unavailable" {
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--disable-extensions",
        );
    }
    let shutdown_check = matches!(mode.as_str(), "shutdown" | "close-shutdown");
    let inspected_profile = Arc::new(std::sync::OnceLock::<std::path::PathBuf>::new());
    let inspect_after_run = inspected_profile.clone();
    let identity = uuid::Uuid::new_v4().simple().to_string();
    let scratch = std::env::temp_dir().join(format!("orchestra-browser-host-smoke-{identity}"));
    fs::create_dir_all(&scratch).unwrap();
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!("o.bs.{}", &identity[..12]);
    let result = Arc::new(AtomicI32::new(2));
    let final_result = result.clone();
    let app_result = tauri::Builder::default()
        .on_window_event(|_, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event { api.prevent_close(); }
        })
        .manage(browser_tab::BrowserTabWebviewHost::default())
        .manage(diagnostics::NativeDiagnostics::new(scratch.join("diagnostics")))
        .setup(move |app| {
            WindowBuilder::new(app, "main").visible(false).title("Browser acceptance").build()?;
            let app = app.handle().clone();
            let deadline = app.clone();
            std::thread::spawn(move || { std::thread::sleep(Duration::from_secs(45)); deadline.exit(3); });
            std::thread::spawn(move || {
                let run = || -> Result<(), &'static str> {
                    let cache = app.path().app_cache_dir().map_err(|_| "fixture-cache-unavailable")?;
                    let profiles = cache.join("browser-tab-profiles");
                    let _ = inspected_profile.set(profiles.clone());
                    let tab = "browser-host-acceptance";
                    let digest = hex::encode(Sha256::digest(tab.as_bytes()));
                    let label_prefix = format!("browser-tab-{}", &digest[..24]);
                    let request = serde_json::from_value(serde_json::json!({"tabId":tab,"url":"https://example.com/","bounds":{"x":0,"y":0,"width":640,"height":480}})).map_err(|_| "fixture-request-invalid")?;
                    let began = Instant::now();
                    let opened = tauri::async_runtime::block_on(browser_tab::browser_tab_webview_open(request, app.clone(), app.state(), app.state()));
                    if mode == "unavailable" {
                        if opened != Err("BROWSER_PRIVACY_UNAVAILABLE") { return Err("privacy-failure-injection-not-confirmed"); }
                        if began.elapsed() > Duration::from_secs(10) { return Err("privacy-failure-unbounded"); }
                        wait_views_absent(&app, &label_prefix)?;
                        let after_failure = tauri::async_runtime::block_on(browser_tab::browser_tab_webview_navigate(tab.into(), "https://example.com/".into(), app.clone(), app.state()));
                        if after_failure != Err("BROWSER_TAB_WEBVIEW_MISSING") { return Err("privacy-failure-left-session"); }
                        wait_profiles_empty(&profiles)?;
                        println!("browser-host-privacy-failure-cleaned");
                        return Ok(());
                    }
                    opened?;
                    let label = app.webviews().keys().find(|label| label.starts_with(&label_prefix) && !label.ends_with("-policy")).cloned().ok_or("browser-host-view-missing")?;
                    let control_label = app.webview_windows().keys().find(|label| label.starts_with(&label_prefix) && label.ends_with("-policy")).cloned().ok_or("privacy-control-missing")?;
                    let view = app.get_webview(&label).ok_or("browser-host-view-missing")?;
                    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
                    view.with_webview(move |platform| {
                        use webview2_com::{take_pwstr, NavigationCompletedEventHandler};
                        use windows::core::PWSTR;
                        let core = unsafe { platform.controller().CoreWebView2().unwrap() };
                        let handler = NavigationCompletedEventHandler::create(Box::new(move |source, args| {
                            if let (Some(core), Some(args)) = (source, args) {
                                let mut success = windows::core::BOOL::default();
                                let mut uri = PWSTR::null();
                                unsafe { args.IsSuccess(&mut success)?; core.Source(&mut uri)?; }
                                let matches_page = take_pwstr(uri) == "https://example.com/";
                                let mut status = webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_ERROR_STATUS::default();
                                unsafe { args.WebErrorStatus(&mut status)?; }
                                println!("host-navigation: success={} expected-page={} status={}", success.as_bool(), matches_page, status.0);
                                if success.as_bool() && matches_page {
                                    let _ = sender.try_send(());
                                }
                            }
                            Ok(())
                        }));
                        let mut token = 0;
                        unsafe { core.add_NavigationCompleted(&handler, &mut token).unwrap(); }
                    }).map_err(|_| "fixture-load-observer-unavailable")?;
                    tauri::async_runtime::block_on(browser_tab::browser_tab_webview_navigate(tab.into(), "https://example.com/".into(), app.clone(), app.state()))?;
                    receiver.recv_timeout(Duration::from_secs(15)).map_err(|_| "browser-host-https-not-confirmed")?;
                    println!("browser-host-https-succeeded");
                    if mode == "shutdown" { return Ok(()); }
                    if mode == "revoke" {
                        let control = app.get_webview_window(&control_label).ok_or("privacy-control-missing")?;
                        // Trusted test-only eval changes the exact isolated extension's policy.
                        control.eval("void chrome.privacy.network.webRTCIPHandlingPolicy.set({value:'default'})").map_err(|_| "privacy-revocation-injection-failed")?;
                        let deadline = Instant::now() + Duration::from_secs(5);
                        while app.get_webview(&label).is_some() {
                            if Instant::now() >= deadline { return Err("privacy-revocation-left-browser-open"); }
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        let denied = tauri::async_runtime::block_on(browser_tab::browser_tab_webview_navigate(tab.into(), "https://example.com/".into(), app.clone(), app.state()));
                        if denied != Err("BROWSER_TAB_WEBVIEW_MISSING") { return Err("privacy-revocation-did-not-close-gate"); }
                        println!("browser-host-policy-revocation-closed");
                    }
                    browser_tab::browser_tab_webview_close(tab.into(), app.clone(), app.state())?;
                    if mode == "close-shutdown" { return Ok(()); }
                    wait_views_absent(&app, &label_prefix)?;
                    let after_close = tauri::async_runtime::block_on(browser_tab::browser_tab_webview_navigate(tab.into(), "https://example.com/".into(), app.clone(), app.state()));
                    if after_close != Err("BROWSER_TAB_WEBVIEW_MISSING") { return Err("browser-close-left-session"); }
                    wait_profiles_empty(&profiles)?;
                    println!("browser-host-close-cleaned");
                    Ok(())
                };
                match run() {
                    Ok(()) => { result.store(0, Ordering::Release); app.exit(0); }
                    Err(code) => { println!("{code}"); app.exit(2); }
                }
            });
            Ok(())
        }).build(context);
    match app_result {
        Ok(app) => {
            app.run_return(|handle, event| {
                if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                    if handle
                        .state::<browser_tab::BrowserTabWebviewHost>()
                        .defer_exit(handle.clone(), code.unwrap_or(0))
                    {
                        api.prevent_exit();
                    }
                }
            });
            if shutdown_check && final_result.load(Ordering::Acquire) == 0 {
                if inspect_after_run
                    .get()
                    .is_none_or(|path| wait_profiles_empty(path).is_err())
                {
                    println!("browser-host-shutdown-left-profile");
                    std::process::exit(2);
                }
                println!("browser-host-shutdown-cleaned");
            }
            std::process::exit(final_result.load(Ordering::Acquire));
        }
        Err(_) => std::process::exit(2),
    }

    fn wait_views_absent(app: &tauri::AppHandle, prefix: &str) -> Result<(), &'static str> {
        let deadline = Instant::now() + Duration::from_secs(5);
        while app.webviews().keys().any(|label| label.starts_with(prefix))
            || app
                .webview_windows()
                .keys()
                .any(|label| label.starts_with(prefix))
        {
            if Instant::now() >= deadline {
                return Err("browser-close-left-native-view");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    }
    fn wait_profiles_empty(profiles: &std::path::Path) -> Result<(), &'static str> {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            match fs::read_dir(profiles) {
                Ok(mut entries) => {
                    if entries.next().is_none() {
                        return Ok(());
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                _ => {}
            }
            if Instant::now() >= deadline {
                return Err("browser-profile-cleanup-not-confirmed");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
#[cfg(not(windows))]
fn main() {
    std::process::exit(2);
}
