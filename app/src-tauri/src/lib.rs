//! Compose the Tauri shell, native IPC adapters, tray lifetime and dependency-installer entry; product state remains behind the service boundary.

pub mod acp_supervision;
mod agent_downloads;
mod bootstrap_read;
pub mod browser_tab;
pub mod checkout_idle;
pub mod credential;
mod credential_broker_rebind;
pub mod data_root;
pub mod delivery_preview;
pub mod design_view;
pub mod development_quit;
pub mod diagnostics;
mod github;
mod github_cli;
mod github_git;
mod github_http;
pub mod gpu_pressure;
mod installed_codex;
mod installed_muse;
#[allow(dead_code)]
#[path = "../cli/src/http.rs"]
mod loopback_http;
mod main_window;
pub mod materialization;
mod mcp_oauth_browser;
pub mod notification;
pub mod package_identity;
mod process_diagnostics;
mod process_lifetime;
mod project_archive;
mod project_navigation;
mod project_workspace;
pub mod release_trust;
pub mod remote_pairing_credentials;
mod rendezvous;
mod rendezvous_fs;
pub mod runtime_dependencies;
pub mod runtime_setup;
pub mod service_lifecycle;
mod single_instance;
pub mod support_bundle;
mod webview_security;
mod window_chrome;
#[cfg(windows)]
pub mod windows_release_trust;

/// ADR-376: the `orchestra` terminal command reaches the running service through the rendezvous record the shell validates,
/// with the same location, owner, process and listener checks; it never reads the record itself.
pub mod terminal {
    pub use crate::data_root::orchestra_data_root;
    pub use crate::rendezvous::{ConnectionBootstrap, RendezvousError};
    pub use crate::rendezvous_fs::load_bootstrap;
}

use browser_tab::BrowserTabWebviewHost;
use credential::{CredentialMetadata, CredentialVault, VaultError};
use delivery_preview::DeliveryPreviewWebviewHost;
use design_view::DesignViewWebviewHost;
use diagnostics::{
    DiagnosticReceipt, DiagnosticRecordRequest, DiagnosticSeverity, NativeDiagnostics,
};
use notification::{NativeNotificationState, PresentAttentionRequest, PresentationOutcome};
use remote_pairing_credentials::RemotePairingCredentialBroker;
use runtime_dependencies::{NativeRuntimeDependencies, RuntimeDependencyObservation};
use runtime_setup::{NativeRuntimeSetup, RuntimeSetupStatus};
use serde::Deserialize;
use service_lifecycle::{
    LifecycleObservation, LifecycleOperation, LifecycleRequestAccepted, NativeServiceLifecycle,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;

const INSTALL_RUNTIME_DEPENDENCIES: &str = "--install-agent-dependencies";
const INSTALL_RUNTIME_DEPENDENCIES_FROM: &str = "--install-agent-dependencies-from";
const PREPARE_DEVELOPMENT_DEPENDENCIES_FROM: &str = "--prepare-development-agent-dependencies-from";

pub use rendezvous::{ConnectionBootstrap, RendezvousError};

/// ADR-021 §2 — the only renderer bootstrap exception.
///
/// The shell host validates the rendezvous file's location, owner/access boundary,
/// process identity, and shape, then supplies connection facts only. Failures return a
/// stable, non-disclosing code: the renderer learns that bootstrap failed and roughly why,
/// never a path, a port, or a token.

#[tauri::command]
async fn connection_bootstrap(
    diagnostics: State<'_, NativeDiagnostics>,
    lifecycle: State<'_, NativeServiceLifecycle>,
    broker: State<'_, RemotePairingCredentialBroker>,
    rebind: State<'_, credential_broker_rebind::NativeBrokerRebindState>,
    app: AppHandle,
) -> Result<BootstrapReceipt, &'static str> {
    let read = bootstrap_read::BootstrapRead::begin()?;
    let diagnostics = diagnostics.inner().clone();
    let lifecycle = lifecycle.inner().clone();
    let launch = broker.launch();
    let rebind = rebind.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _read = read;
        let operation = format!("bootstrap-{}", uuid::Uuid::new_v4());
        let started = std::time::Instant::now();
        let _ = diagnostics.record_internal(
            DiagnosticSeverity::Info,
            "NATIVE_BOOTSTRAP_STARTED",
            None,
            Some(&operation),
        );
        let result = (|| {
            let bootstrap = rendezvous_fs::load_bootstrap().map_err(|error| {
                // Missing/stale rendezvous is expected while the supervised lifecycle starts or
                // replaces the sidecar. The renderer owns the bounded wait and records a single
                // terminal startup failure. Keep trust/shape violations visible here without
                // emitting five operational errors per second during normal cold start.
                if should_record_connection_bootstrap_failure(&error) {
                    let _ = diagnostics.record_internal(
                        DiagnosticSeverity::Error,
                        "CONNECTION_BOOTSTRAP_FAILED",
                        Some(error.code()),
                        None,
                    );
                }
                error.code()
            })?;
            lifecycle
                .remember_validated_service_origin(&bootstrap.service_base_url)
                .map_err(|error| error.code())?;
            rendezvous_fs::observe_validated_service_exit(
                &diagnostics,
                Box::new(move || {
                    if rendezvous_fs::load_bootstrap().is_err() {
                        let _ = app.emit("orchestra-sidecar-exited", ());
                    }
                }),
            );
            if let Some(launch) = launch {
                let state = rebind;
                let connection = bootstrap.clone();
                let observer = diagnostics.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(code) = state.reconnect(&connection, &launch) {
                        let _ = observer.record_internal(
                            DiagnosticSeverity::Warning,
                            "NATIVE_BROKER_REBIND_FAILED",
                            Some(code),
                            None,
                        );
                    }
                });
            }
            let requires_policy_reload =
                webview_security::remember_verified_service_origin(&bootstrap.service_base_url);
            Ok(BootstrapReceipt {
                connection: bootstrap,
                requires_policy_reload,
            })
        })();
        let _ = diagnostics.record_bootstrap(
            if result.is_ok() {
                "NATIVE_BOOTSTRAP_COMPLETED"
            } else {
                "NATIVE_BOOTSTRAP_FAILED"
            },
            result.as_ref().err().copied(),
            &operation,
            started.elapsed().as_millis().min(600_000) as u64,
        );
        result
    })
    .await
    .map_err(|_| "CONNECTION_BOOTSTRAP_UNAVAILABLE")?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapReceipt {
    #[serde(flatten)]
    connection: ConnectionBootstrap,
    requires_policy_reload: bool,
}

/// Suppress expected missing/stale rendezvous observations while retaining trust and shape failures.
fn should_record_connection_bootstrap_failure(error: &RendezvousError) -> bool {
    !matches!(
        error,
        RendezvousError::Unreadable | RendezvousError::StaleProcess
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Native secure-entry labels and confirmation reference, with no renderer-supplied secret.
struct BeginCredentialRequest {
    provider: String,
    connection_label: String,
    confirmation_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Exact credential version and secure-entry labels for a native rotation request.
struct RotateCredentialRequest {
    credential_ref: String,
    expected_vault_version: u64,
    provider: String,
    connection_label: String,
    confirmation_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Exact credential version and confirmation coordinates for deletion.
struct DeleteCredentialRequest {
    credential_ref: String,
    expected_vault_version: u64,
    connection_label: String,
    confirmation_id: String,
}

#[cfg(windows)]
type PlatformVault = credential::WindowsCredentialVault;

#[cfg(not(windows))]
#[derive(Default)]
/// Unavailable vault placeholder for platforms without the Windows implementation.
struct PlatformVault;

/// Validate confirmation shape, collect the secret natively and return only newly created vault metadata.
#[tauri::command]
async fn credential_begin_secure_entry(
    request: BeginCredentialRequest,
    vault: State<'_, PlatformVault>,
) -> Result<CredentialMetadata, &'static str> {
    validate_confirmation(&request.connection_label, &request.confirmation_id)?;
    #[cfg(windows)]
    {
        let secret =
            credential::prompt_for_secret_async(request.provider, request.connection_label)
                .await
                .map_err(VaultError::code)?;
        vault.create(&secret).map_err(VaultError::code)
    }
    #[cfg(not(windows))]
    {
        let _ = (&request.provider, vault);
        Err(VaultError::Unavailable.code())
    }
}

/// Collect replacement bytes in native UI and rotate only the requested vault version.
#[tauri::command]
async fn credential_rotate_secure_entry(
    request: RotateCredentialRequest,
    vault: State<'_, PlatformVault>,
) -> Result<CredentialMetadata, &'static str> {
    validate_confirmation(&request.connection_label, &request.confirmation_id)?;
    #[cfg(windows)]
    {
        let secret =
            credential::prompt_for_secret_async(request.provider, request.connection_label)
                .await
                .map_err(VaultError::code)?;
        vault
            .replace(
                &request.credential_ref,
                request.expected_vault_version,
                &secret,
            )
            .map_err(VaultError::code)
    }
    #[cfg(not(windows))]
    {
        let _ = (
            &request.credential_ref,
            request.expected_vault_version,
            vault,
        );
        Err(VaultError::Unavailable.code())
    }
}

/// Return credential metadata through the native vault without exposing stored bytes to IPC.
#[tauri::command]
fn credential_metadata(
    credential_ref: String,
    vault: State<'_, PlatformVault>,
) -> Result<CredentialMetadata, &'static str> {
    #[cfg(windows)]
    {
        vault.metadata(&credential_ref).map_err(VaultError::code)
    }
    #[cfg(not(windows))]
    {
        let _ = (credential_ref, vault);
        Err(VaultError::Unavailable.code())
    }
}

/// Validate confirmation coordinates and delete only the exact native credential version.
#[tauri::command]
fn credential_delete(
    request: DeleteCredentialRequest,
    vault: State<'_, PlatformVault>,
) -> Result<(), &'static str> {
    validate_confirmation(&request.connection_label, &request.confirmation_id)?;
    #[cfg(windows)]
    {
        vault
            .delete(&request.credential_ref, request.expected_vault_version)
            .map_err(VaultError::code)
    }
    #[cfg(not(windows))]
    {
        let _ = (
            &request.credential_ref,
            request.expected_vault_version,
            vault,
        );
        Err(VaultError::Unavailable.code())
    }
}

/// Delegate typed attention presentation to the native notification host.
#[tauri::command]
fn notification_present_attention(
    request: PresentAttentionRequest,
    state: State<'_, NativeNotificationState>,
    app: AppHandle,
) -> Result<PresentationOutcome, &'static str> {
    notification::present_attention(&app, &state, request)
}

/// Drain validated notification/second-instance routes pending renderer startup.
#[tauri::command]
fn deep_link_take_pending(
    state: State<'_, NativeNotificationState>,
) -> Result<Vec<String>, &'static str> {
    state.take_pending()
}

/// Return native service lifecycle observations and record bounded failures.
#[tauri::command]
async fn service_lifecycle_observe(
    state: State<'_, NativeServiceLifecycle>,
    diagnostics: State<'_, NativeDiagnostics>,
) -> Result<LifecycleObservation, &'static str> {
    let read = bootstrap_read::BootstrapRead::observation()?;
    let state = state.inner().clone();
    let diagnostics = diagnostics.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _read = read;
        state.observe().map_err(|error| {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Error,
                "SERVICE_LIFECYCLE_OBSERVE_FAILED",
                Some(error.code()),
                None,
            );
            error.code()
        })
    })
    .await
    .map_err(|_| "SERVICE_LIFECYCLE_OBSERVE_FAILED")?
}

/// Dispatch a confirmed lifecycle operation on a blocking worker with its credential broker and exit observation callback.
#[tauri::command]
async fn service_lifecycle_request(
    operation: LifecycleOperation,
    confirmation_id: String,
    state: State<'_, NativeServiceLifecycle>,
    diagnostics: State<'_, NativeDiagnostics>,
    credential_broker: State<'_, RemotePairingCredentialBroker>,
    app: AppHandle,
) -> Result<LifecycleRequestAccepted, &'static str> {
    let lifecycle = state.inner().clone();
    let diagnostics = diagnostics.inner().clone();
    let broker_launch = credential_broker.launch();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = diagnostics.record_internal(
            DiagnosticSeverity::Info,
            "SERVICE_LIFECYCLE_REQUESTED",
            None,
            None,
        );
        let exit_app = app.clone();
        let on_sidecar_exit = Box::new(move || {
            // A duplicate launch can lose the process lease while the real sidecar remains
            // healthy. Emit only when native rendezvous validation confirms there is no
            // replacement service for the renderer to keep using.
            if rendezvous_fs::load_bootstrap().is_err() {
                let _ = exit_app.emit("orchestra-sidecar-exited", ());
            }
        });
        match lifecycle.request_with_credential_broker(
            operation,
            &confirmation_id,
            Some(&diagnostics),
            Some(on_sidecar_exit),
            broker_launch.as_ref(),
        ) {
            Ok(accepted) => {
                let _ = diagnostics.record_internal(
                    DiagnosticSeverity::Info,
                    "SERVICE_LIFECYCLE_ACCEPTED",
                    None,
                    Some(&accepted.operation_id),
                );
                Ok(accepted)
            }
            Err(error) => {
                let _ = diagnostics.record_internal(
                    DiagnosticSeverity::Error,
                    "SERVICE_LIFECYCLE_FAILED",
                    Some(error.code()),
                    None,
                );
                Err(error.code())
            }
        }
    })
    .await
    .map_err(|_| "SERVICE_LIFECYCLE_UNAVAILABLE")?
}

/// Verify the installed dependency-manifest digest before observing native dependency state off the IPC caller.
#[tauri::command]
async fn runtime_dependencies_observe(
    state: State<'_, NativeRuntimeDependencies>,
    lifecycle: State<'_, NativeServiceLifecycle>,
) -> Result<RuntimeDependencyObservation, &'static str> {
    let dependencies = state.inner().clone();
    let lifecycle = lifecycle.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let expected_manifest_sha256 = lifecycle
            .verified_runtime_dependency_manifest_sha256()
            .map_err(|error| error.code())?;
        dependencies
            .observe(&expected_manifest_sha256)
            .map_err(|error| error.code())
    })
    .await
    .map_err(|_| "RUNTIME_DEPENDENCIES_UNAVAILABLE")?
}

/// ADR-329: the agent tools' latest setup status, for a window that opens after work began.
#[tauri::command]
fn runtime_dependencies_status(setup: State<'_, NativeRuntimeSetup>) -> RuntimeSetupStatus {
    setup.status()
}

/// ADR-329: Try again or Repair — re-verify every file and replace a missing or damaged generation
/// through the manifest's exact URLs.
#[tauri::command]
fn runtime_dependencies_install(
    app: AppHandle,
    setup: State<'_, NativeRuntimeSetup>,
) -> Result<(), &'static str> {
    setup.start(&app, None)
}

/// ADR-329: install from a folder of downloaded packs that the human picks in the native dialog;
/// only the manifest-named files are read from it. Returns false when the picker is cancelled.
#[tauri::command]
async fn runtime_dependencies_install_from_folder(
    app: AppHandle,
    setup: State<'_, NativeRuntimeSetup>,
) -> Result<bool, &'static str> {
    let selected = app
        .dialog()
        .file()
        .set_title("Choose the folder with Orchestra's agent tool packs")
        .blocking_pick_folder();
    let Some(selected) = selected else {
        return Ok(false);
    };
    let path = selected
        .into_path()
        .map_err(|_| "RUNTIME_DEPENDENCY_FOLDER_INVALID")?;
    if !path.is_absolute() || !path.is_dir() {
        return Err("RUNTIME_DEPENDENCY_FOLDER_INVALID");
    }
    setup.start(&app, Some(path)).map(|()| true)
}

/// Pass renderer records through native diagnostic validation and return a content-free receipt.
#[tauri::command]
fn diagnostics_record(
    request: DiagnosticRecordRequest,
    diagnostics: State<'_, NativeDiagnostics>,
) -> Result<DiagnosticReceipt, &'static str> {
    diagnostics
        .record_renderer(&request)
        .map_err(|error| error.code())
}

/// Reveal the native diagnostic location through the shell adapter.
#[tauri::command]
fn diagnostics_reveal(diagnostics: State<'_, NativeDiagnostics>) -> Result<(), &'static str> {
    diagnostics.reveal().map_err(|error| error.code())
}

/// Validate confirmation ID and label shape; this helper does not independently prove user consent.
fn validate_confirmation(label: &str, confirmation_id: &str) -> Result<(), &'static str> {
    if label.is_empty()
        || label.len() > 128
        || label.chars().any(char::is_control)
        || confirmation_id.len() < 16
        || confirmation_id.len() > 128
        || !confirmation_id
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || value == '-')
    {
        return Err(VaultError::InvalidRequest.code());
    }
    Ok(())
}

/// Start native brokers, install shell plugins and IPC handlers, create the privileged window and retain tray-based lifetime.
pub fn run() {
    let diagnostics = NativeDiagnostics::default();
    let panic_diagnostics = diagnostics.clone();
    // Payloads and backtraces may include source, credentials and user content.
    // Retain only the fixed category, without waiting for a held writer mutex.
    std::panic::set_hook(Box::new(move |_| panic_diagnostics.record_desktop_panic()));
    // ADR-329: the first data-root lookup above moved a pre-MSIX folder if there was one.
    match data_root::legacy_data_move() {
        data_root::LegacyDataMove::Moved => {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Info,
                "DATA_ROOT_MOVED",
                None,
                None,
            );
        }
        data_root::LegacyDataMove::Deferred => {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Warning,
                "DATA_ROOT_MOVE_DEFERRED",
                None,
                None,
            );
        }
        data_root::LegacyDataMove::NotNeeded => {}
    }
    #[cfg(windows)]
    let credential_broker = match RemotePairingCredentialBroker::start_with_diagnostics(
        credential::WindowsCredentialVault::default(),
        Some(diagnostics.clone()),
    ) {
        Ok(broker) => broker,
        Err(_) => {
            let _ = diagnostics.record_internal(
                DiagnosticSeverity::Warning,
                "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE",
                None,
                None,
            );
            RemotePairingCredentialBroker::unavailable()
        }
    };
    #[cfg(not(windows))]
    let credential_broker = RemotePairingCredentialBroker::unavailable();
    let fatal_diagnostics = diagnostics.clone();
    let result = tauri::Builder::default()
        // Registered first so a second launch is resolved before any other setup runs.
        // Orchestra hosts one tray icon and one notification host per user, both bound to
        // a single local sidecar; a second shell would duplicate them against the same
        // runs.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(quit) = development_quit::secondary_action(&argv, std::process::id()) {
                if quit {
                    app.exit(0);
                }
                return;
            }
            main_window::show(app);
            // A deep link on the second launch navigates the window that already exists.
            // An invalid link focuses without navigating rather than guessing a target.
            if let Some(route) = single_instance::route_from_argv(&argv) {
                if let Some(state) = app.try_state::<NativeNotificationState>() {
                    // Queue first, then emit: a renderer that is still starting up will
                    // drain the pending queue on mount, and one already running receives
                    // the event. Same contract the notification activation path uses.
                    let _ = state.queue_activation(route.clone());
                    let _ = app.emit("orchestra-deep-link", route);
                }
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(PlatformVault::default())
        .manage(NativeNotificationState::default())
        .manage(main_window::MainWindowRecovery::default())
        .manage(NativeServiceLifecycle::default())
        .manage(NativeRuntimeDependencies::default())
        .manage(NativeRuntimeSetup::default())
        .manage(credential_broker)
        .manage(credential_broker_rebind::NativeBrokerRebindState::default())
        .manage(DeliveryPreviewWebviewHost::default())
        .manage(DesignViewWebviewHost::default())
        .manage(BrowserTabWebviewHost::default())
        .manage(diagnostics)
        .setup(|app| {
            if let Some(diagnostics) = app.try_state::<NativeDiagnostics>() {
                diagnostics.begin_desktop_session();
                process_lifetime::record_desktop_lifetime(diagnostics.inner());
                let _ = diagnostics.record_internal(
                    DiagnosticSeverity::Info,
                    "DESKTOP_SHELL_STARTED",
                    None,
                    None,
                );
            }
            main_window::create(app.handle())?;
            // ADR-329: an MSIX install cannot run setup steps, so the first launch (or the first
            // launch after an update with a new manifest) installs the agent tools here.
            if let Some(setup) = app.try_state::<NativeRuntimeSetup>() {
                setup.start_if_missing(app.handle());
            }
            let open = MenuItem::with_id(app, "open", "Open Orchestra", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit Orchestra", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::new()
                .tooltip("Orchestra — background runs continue when windows are closed")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => main_window::show(app),
                    // Explicit quit stops the shell and native delivery. It deliberately
                    // does not issue any sidecar stop command (ADR-026 §7).
                    "quit" => {
                        if shell_lifetime_action(ShellExitIntent::ExplicitQuit)
                            == ShellLifetimeAction::ExitShell
                        {
                            app.exit(0);
                        }
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        main_window::show(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Window close is not shell quit. Keep the tray host alive so attention
                // delivery continues while the sidecar runs independently.
                if window.label() == "main"
                    && shell_lifetime_action(ShellExitIntent::WindowClose)
                        == ShellLifetimeAction::HideAndRemain
                {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            mcp_oauth_browser::mcp_oauth_open_browser,
            agent_downloads::agent_download_open,
            project_navigation::project_navigation_read,
            project_navigation::project_navigation_write,
            window_chrome::window_chrome_observe,
            window_chrome::window_chrome_request,
            connection_bootstrap,
            credential_begin_secure_entry,
            credential_rotate_secure_entry,
            credential_delete,
            credential_metadata,
            notification_present_attention,
            deep_link_take_pending,
            service_lifecycle_observe,
            service_lifecycle_request,
            runtime_dependencies_observe,
            runtime_dependencies_status,
            runtime_dependencies_install,
            runtime_dependencies_install_from_folder,
            diagnostics_record,
            diagnostics_reveal,
            support_bundle::support_bundle_save,
            project_workspace::project_workspace_select,
            project_archive::project_archive_select,
            delivery_preview::delivery_preview_webview_open,
            delivery_preview::delivery_preview_webview_layout,
            delivery_preview::delivery_preview_webview_set_shell_obscured,
            delivery_preview::delivery_preview_webview_probe_readiness,
            delivery_preview::delivery_preview_webview_capture,
            delivery_preview::delivery_preview_webview_close,
            design_view::design_view_webview_open,
            design_view::design_view_webview_layout,
            design_view::design_view_webview_set_shell_obscured,
            design_view::design_view_webview_close,
            browser_tab::browser_tab_webview_open,
            browser_tab::browser_tab_webview_layout,
            browser_tab::browser_tab_webview_navigate,
            browser_tab::browser_tab_webview_back,
            browser_tab::browser_tab_webview_forward,
            browser_tab::browser_tab_webview_reload,
            browser_tab::browser_tab_webview_close
        ])
        .build(tauri::generate_context!())
        .map(|app| {
            app.run(|handle, event| {
                // RunEvent follows Tauri's removal of the old window/label. A
                // window listener can run too early to reuse that same label.
                if matches!(&event, tauri::RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } if label == "main") {
                    main_window::destroyed(handle);
                }
                if let tauri::RunEvent::Exit = event {
                    handle.state::<NativeDiagnostics>().finish_desktop_session();
                }
                if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                    // Losing/replacing the last window does not quit the tray host.
                    // Explicit Quit still exits; neither path stops the sidecar.
                    if code.is_none() {
                        api.prevent_exit();
                        return;
                    }
                    main_window::quitting(handle);
                    handle
                        .state::<NativeDiagnostics>()
                        .record_desktop_exit_requested(code);
                    // Keep the UI loop available while owned browser controllers are destroyed.
                    // Cleanup touches only browser resources, never the independently running sidecar.
                    if handle
                        .state::<BrowserTabWebviewHost>()
                        .defer_exit(handle.clone(), code.unwrap_or(0))
                    {
                        api.prevent_exit();
                    }
                }
            })
        });
    if result.is_err() {
        let _ = fatal_diagnostics.record_internal(
            DiagnosticSeverity::Error,
            "DESKTOP_SHELL_FAILED",
            None,
            None,
        );
        panic!("DESKTOP_SHELL_FAILED");
    }
}

/// Handle the exact non-interactive commands that install the agent tools, or prepare a
/// Development build, from the command line. ADR-329 retired the installer hooks that ran them;
/// the MSIX app installs the agent tools itself on first launch.
///
/// `None` means ordinary desktop startup. A returned code must be used as the
/// process exit code; zero is the only successful installation/preparation result.
pub fn runtime_dependency_installer_command(args: &[std::ffi::OsString]) -> Option<i32> {
    let prepare_development = args
        .first()
        .is_some_and(|command| command == PREPARE_DEVELOPMENT_DEPENDENCIES_FROM);
    if prepare_development && !cfg!(feature = "development-bundle") {
        return Some(64);
    }
    let local_pack_root = match args {
        [command] if command == INSTALL_RUNTIME_DEPENDENCIES => None,
        [command, root] if command == INSTALL_RUNTIME_DEPENDENCIES_FROM || prepare_development => {
            let root = std::path::PathBuf::from(root);
            if !root.is_absolute() || !root.is_dir() {
                return Some(64);
            }
            Some(root)
        }
        _ if prepare_development => return Some(64),
        _ => return None,
    };
    let lifecycle = NativeServiceLifecycle::default();
    let expected_manifest_sha256 = match lifecycle.verified_runtime_dependency_manifest_sha256() {
        Ok(digest) => digest,
        Err(_) => return Some(20),
    };
    let installer = NativeRuntimeDependencies::for_installer(local_pack_root);
    let outcome = if prepare_development {
        installer.prepare_development_installation(&expected_manifest_sha256)
    } else {
        installer.install(&expected_manifest_sha256).map(|_| ())
    };
    Some(match outcome {
        Ok(_) if prepare_development => match lifecycle.prepare_development_installation() {
            Ok(()) => 0,
            Err(_) => 28,
        },
        Ok(_) => 0,
        Err(error) => match error {
            runtime_dependencies::RuntimeDependencyError::Unavailable => 21,
            runtime_dependencies::RuntimeDependencyError::ManifestInvalid => 22,
            runtime_dependencies::RuntimeDependencyError::DownloadUnavailable => 23,
            runtime_dependencies::RuntimeDependencyError::DownloadFailed => 24,
            runtime_dependencies::RuntimeDependencyError::IntegrityFailed => 25,
            runtime_dependencies::RuntimeDependencyError::InstallFailed => 26,
            runtime_dependencies::RuntimeDependencyError::InstallInProgress => 27,
        },
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// Distinguish closing a window from explicitly quitting the shell.
enum ShellExitIntent {
    WindowClose,
    ExplicitQuit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
/// Resulting shell lifetime policy without any sidecar stop operation.
enum ShellLifetimeAction {
    HideAndRemain,
    ExitShell,
}

/// Hide on window close and exit only for explicit quit.
const fn shell_lifetime_action(intent: ShellExitIntent) -> ShellLifetimeAction {
    match intent {
        ShellExitIntent::WindowClose => ShellLifetimeAction::HideAndRemain,
        ShellExitIntent::ExplicitQuit => ShellLifetimeAction::ExitShell,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        runtime_dependency_installer_command, shell_lifetime_action,
        should_record_connection_bootstrap_failure, RendezvousError, ShellExitIntent,
        ShellLifetimeAction,
    };

    #[test]

    /// Pin the distinction between window close and explicit shell termination.
    fn window_close_keeps_the_tray_notification_host_resident() {
        assert_eq!(
            shell_lifetime_action(ShellExitIntent::WindowClose),
            ShellLifetimeAction::HideAndRemain
        );
        assert_eq!(
            shell_lifetime_action(ShellExitIntent::ExplicitQuit),
            ShellLifetimeAction::ExitShell
        );
    }

    #[test]

    /// Suppress expected startup gaps while retaining malformed or untrusted bootstrap failures.
    fn expected_startup_rendezvous_states_do_not_create_an_error_storm() {
        assert!(!should_record_connection_bootstrap_failure(
            &RendezvousError::Unreadable
        ));
        assert!(!should_record_connection_bootstrap_failure(
            &RendezvousError::StaleProcess
        ));
        assert!(should_record_connection_bootstrap_failure(
            &RendezvousError::UntrustedOwner
        ));
        assert!(should_record_connection_bootstrap_failure(
            &RendezvousError::Malformed
        ));
    }

    #[test]

    /// Reject malformed development/offline installation arguments without launching installation.
    fn installer_command_rejects_ambient_or_relative_offline_sources() {
        assert_eq!(
            runtime_dependency_installer_command(&["--unknown".into()]),
            None
        );
        assert_eq!(
            runtime_dependency_installer_command(&[
                "--install-agent-dependencies-from".into(),
                "relative-runtime-packs".into(),
            ]),
            Some(64)
        );
        assert_eq!(
            runtime_dependency_installer_command(&[
                "--prepare-development-agent-dependencies-from".into(),
                "relative-runtime-packs".into(),
            ]),
            Some(64)
        );
        assert_eq!(
            runtime_dependency_installer_command(&[
                "--prepare-development-agent-dependencies-from".into(),
            ]),
            Some(64)
        );
    }
}
