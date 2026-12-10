//! Explicit native acceptance: fresh temporary profile, fixed privacy extension,
//! native proxy 407 credentials, and one public HTTPS page. Never loads Orchestra data.
#[path = "../src/browser_privacy.rs"]
mod privacy;
#[path = "../src/browser_public_address.rs"]
mod public_address;
#[path = "../src/browser_proxy.rs"]
mod transport;
#[cfg(windows)]
fn main() {
    use std::{
        sync::{
            atomic::{AtomicI32, Ordering},
            Arc,
        },
        time::Duration,
    };
    use tauri::{webview::NewWindowResponse, WebviewUrl, WebviewWindowBuilder};
    use webview2_com::NavigationCompletedEventHandler;
    let result = Arc::new(AtomicI32::new(2));
    let result_run = result.clone();
    let app_result = tauri::Builder::default()
        .setup(move |app| {
            let app = app.handle().clone();
            let timeout = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(20));
                timeout.exit(3);
            });
            std::thread::spawn(move || {
                let run = || -> Result<(), &'static str> {
                    let root = std::env::temp_dir().join(format!(
                        "orchestra-browser-smoke-{}",
                        uuid::Uuid::new_v4().simple()
                    ));
                    let profile = root.join("profile");
                    let proxy = Arc::new(transport::BrowserProxy::start()?);
                    let guard = privacy::PrivacyGuard::prepare(&profile)?;
                    let nav_guard = guard.clone();
                    let args = format!(
                        "--proxy-server={} --proxy-bypass-list=<-loopback> --disable-quic",
                        proxy.url()
                    );
                    let control = WebviewWindowBuilder::new(
                        &app,
                        "privacy-qualification",
                        WebviewUrl::External("about:blank".parse().unwrap()),
                    )
                    .visible(false)
                    .data_directory(profile.clone())
                    .browser_extensions_enabled(true)
                    .devtools(false)
                    .additional_browser_args(&args)
                    .on_navigation(move |url| nav_guard.navigation_allowed(url.as_str()))
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .on_download(|_, _| false)
                    .build()
                    .map_err(|_| "qualification-control-failed")?;
                    let revoke_proxy = proxy.clone();
                    let revoke_app = app.clone();
                    privacy::install(
                        control.as_ref(),
                        guard,
                        Arc::new(move || {
                            revoke_proxy.stop();
                            revoke_app.exit(2);
                        }),
                    )?;
                    println!("privacy-policy-enforced");
                    let visible = WebviewWindowBuilder::new(
                        &app,
                        "transport-qualification",
                        WebviewUrl::External("about:blank".parse().unwrap()),
                    )
                    .visible(false)
                    .data_directory(profile)
                    .browser_extensions_enabled(true)
                    .devtools(false)
                    .additional_browser_args(&args)
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .on_download(|_, _| false)
                    .build()
                    .map_err(|_| "qualification-browser-failed")?;
                    transport::install_credentials(visible.as_ref(), proxy.credentials())?;
                    let completed_app = app.clone();
                    let completed_result = result_run.clone();
                    let counters = proxy.clone();
                    visible
                        .with_webview(move |platform| {
                            let core = unsafe { platform.controller().CoreWebView2().unwrap() };
                            let handler = NavigationCompletedEventHandler::create(Box::new(
                                move |_, args| {
                                    if let Some(args) = args {
                                        let mut success = windows::core::BOOL::default();
                                        unsafe {
                                            args.IsSuccess(&mut success)?;
                                        }
                                        // WebView2 emits an intermediate failed completion during 407,
                                        // then automatically retries after the native auth callback.
                                        if success.as_bool() {
                                            let counts = counters.stats();
                                            if counts[0] > 0
                                                && counts[1] > 0
                                                && counts[2] > 0
                                                && counts[3] > 0
                                            {
                                                println!("proxy-https-navigation-succeeded");
                                                completed_result.store(0, Ordering::Release);
                                                completed_app.exit(0);
                                            }
                                        }
                                    }
                                    Ok(())
                                },
                            ));
                            let mut token = 0;
                            unsafe {
                                core.add_NavigationCompleted(&handler, &mut token).unwrap();
                            }
                        })
                        .map_err(|_| "qualification-navigation-hook-failed")?;
                    visible
                        .navigate("https://example.com/".parse().unwrap())
                        .map_err(|_| "qualification-navigation-failed")?;
                    // Session owns both native windows and transport until app exit.
                    std::thread::sleep(Duration::from_secs(20));
                    proxy.stop();
                    Ok(())
                };
                if let Err(code) = run() {
                    println!("{code}");
                    app.exit(2);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!());
    std::process::exit(if app_result.is_ok() {
        result.load(Ordering::Acquire)
    } else {
        2
    });
}
#[cfg(not(windows))]
fn main() {
    std::process::exit(2);
}
