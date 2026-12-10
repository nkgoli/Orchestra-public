//! Isolated, offline qualification of WebView2's privacy extension API.
//! Uses a new temporary profile; never opens Orchestra or reads its data.
#[cfg(windows)]
fn main() {
    use std::{fs, time::Duration};
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    use webview2_com::{
        take_pwstr,
        Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2Profile7, ICoreWebView2_13},
        ProfileAddBrowserExtensionCompletedHandler, WebMessageReceivedEventHandler,
    };
    use windows::core::{Interface, HSTRING, PWSTR};
    let root = std::env::temp_dir().join(format!(
        "orchestra-privacy-smoke-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let extension = root.join("extension");
    fs::create_dir_all(&extension).unwrap();
    fs::write(extension.join("manifest.json"), r#"{"manifest_version":3,"name":"Orchestra privacy qualification","version":"1.0","permissions":["privacy"]}"#).unwrap();
    fs::write(
        extension.join("bootstrap.html"),
        r#"<!doctype html><script src="bootstrap.js"></script>"#,
    )
    .unwrap();
    fs::write(extension.join("bootstrap.js"), r#"
      (async () => {
        const policy = chrome.privacy?.network?.webRTCIPHandlingPolicy;
        if (!policy) { window.chrome.webview.postMessage('privacy-api-unavailable'); return; }
        try {
          await policy.set({value: 'disable_non_proxied_udp'});
          const value = await policy.get({});
          window.chrome.webview.postMessage(value.value === 'disable_non_proxied_udp' && value.levelOfControl === 'controlled_by_this_extension' ? 'privacy-policy-enforced' : 'privacy-policy-not-enforced');
        } catch (_) { window.chrome.webview.postMessage('privacy-policy-failed'); }
      })();
    "#).unwrap();
    let profile = root.join("profile");
    let result = tauri::Builder::default()
        .setup(move |app| {
            let control = WebviewWindowBuilder::new(
                app,
                "privacy-qualification",
                WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .visible(false)
            .data_directory(profile.clone())
            .browser_extensions_enabled(true)
            .devtools(false)
            .build()?;
            let handle = app.handle().clone();
            let deadline_handle = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(20));
                deadline_handle.exit(3);
            });
            control.with_webview(move |platform| {
                let result = (|| -> windows::core::Result<()> {
                    let core: ICoreWebView2 = unsafe { platform.controller().CoreWebView2()? };
                    let signal_handle = handle.clone();
                    let message =
                        WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                            if let Some(args) = args {
                                let mut text = PWSTR::null();
                                unsafe {
                                    args.TryGetWebMessageAsString(&mut text)?;
                                }
                                let text = take_pwstr(text);
                                if matches!(
                                    text.as_str(),
                                    "privacy-policy-enforced"
                                        | "privacy-api-unavailable"
                                        | "privacy-policy-not-enforced"
                                        | "privacy-policy-failed"
                                ) {
                                    println!("{text}");
                                    signal_handle.exit(if text == "privacy-policy-enforced" {
                                        0
                                    } else {
                                        2
                                    });
                                }
                            }
                            Ok(())
                        }));
                    let mut token = 0;
                    unsafe {
                        core.add_WebMessageReceived(&message, &mut token)?;
                    }
                    let core13: ICoreWebView2_13 = core.cast()?;
                    let profile: ICoreWebView2Profile7 = unsafe { core13.Profile()? }.cast()?;
                    let failure_handle = handle.clone();
                    let completed = ProfileAddBrowserExtensionCompletedHandler::create(Box::new(
                        move |status, extension| {
                            if status.is_err() || extension.is_none() {
                                println!("privacy-extension-unavailable");
                                failure_handle.exit(2);
                                return Ok(());
                            }
                            let extension = extension.unwrap();
                            let mut id = PWSTR::null();
                            unsafe {
                                extension.Id(&mut id)?;
                            }
                            let id = take_pwstr(id);
                            unsafe {
                                core.Navigate(&HSTRING::from(format!(
                                    "chrome-extension://{id}/bootstrap.html"
                                )))?;
                            }
                            Ok(())
                        },
                    ));
                    unsafe {
                        profile.AddBrowserExtension(
                            &HSTRING::from(extension.as_os_str()),
                            &completed,
                        )?;
                    }
                    Ok(())
                })();
                if result.is_err() {
                    println!("privacy-extension-native-failed");
                    handle.exit(2);
                }
            })?;
            Ok(())
        })
        .run(tauri::generate_context!());
    if result.is_err() {
        std::process::exit(2);
    }
}
#[cfg(not(windows))]
fn main() {
    std::process::exit(2);
}
