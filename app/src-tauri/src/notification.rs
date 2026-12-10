//! Native attention presentation with generic text, bounded in-process delivery receipts and validated activation routes.

use std::{
    collections::{HashSet, VecDeque},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_notification::{NotificationExt, PermissionState};

const RECEIPT_CAPACITY: usize = 1_024;
const MAX_OPAQUE_ID: usize = 128;
const MAX_ROUTE: usize = 2_048;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Coordinates for one desktop attention delivery; notification text is selected natively from category and severity.
pub struct PresentAttentionRequest {
    attention_id: String,
    generation: u64,
    delivery_class: DeliveryClass,
    subject: String,
    category: AttentionCategory,
    severity: AttentionSeverity,
    route: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
/// Supported native delivery channel included in the receipt identity.
enum DeliveryClass {
    Desktop,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
/// Typed attention reason used to select a generic notification body.
enum AttentionCategory {
    Approval,
    ApprovalExpiring,
    BudgetHardStop,
    EmergencyStop,
    RunFailed,
    RunDegraded,
    RunRecovered,
    PolicyDenied,
    FinalError,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
/// Presentation urgency used to select the native title.
enum AttentionSeverity {
    Info,
    Warning,
    Urgent,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
/// Report whether this attempt displayed, deduplicated or lacked OS permission.
pub struct PresentationOutcome {
    status: PresentationStatus,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
/// Observable presentation result; successful display is not a human acknowledgement.
enum PresentationStatus {
    Presented,
    Deduplicated,
    PermissionDenied,
}

#[derive(Default)]
/// Bounded FIFO set of delivery identities remembered for this process.
struct ReceiptCache {
    order: VecDeque<String>,
    keys: HashSet<String>,
}

#[derive(Default)]
/// Serialize notification presentation and retain a bounded queue of validated activation routes.
pub struct NativeNotificationState {
    receipts: Mutex<ReceiptCache>,
    pending_routes: Mutex<VecDeque<String>>,
}

impl NativeNotificationState {
    /// Validate and deduplicate under the receipt lock; remember a delivery only after the platform accepts it.
    fn present(
        &self,
        request: PresentAttentionRequest,
        show: impl FnOnce(&str, &str) -> Result<(), ()>,
    ) -> Result<PresentationOutcome, &'static str> {
        request.validate()?;
        let key = request.delivery_key();
        let mut receipts = self
            .receipts
            .lock()
            .map_err(|_| "NOTIFICATION_STATE_UNAVAILABLE")?;
        if receipts.keys.contains(&key) {
            return Ok(PresentationOutcome {
                status: PresentationStatus::Deduplicated,
            });
        }

        show(request.title(), request.body()).map_err(|_| "NOTIFICATION_UNAVAILABLE")?;
        receipts.insert(key);
        Ok(PresentationOutcome {
            status: PresentationStatus::Presented,
        })
    }

    /// Validate an internal route and append it, evicting the oldest route when the queue is full.
    pub(crate) fn queue_activation(&self, route: String) -> Result<(), &'static str> {
        if !valid_route(&route) {
            return Err("INVALID_NOTIFICATION_ROUTE");
        }
        let mut pending = self
            .pending_routes
            .lock()
            .map_err(|_| "NOTIFICATION_STATE_UNAVAILABLE")?;
        if pending.len() == RECEIPT_CAPACITY {
            pending.pop_front();
        }
        pending.push_back(route);
        Ok(())
    }

    /// Drain queued activation routes so startup consumption does not replay them.
    pub fn take_pending(&self) -> Result<Vec<String>, &'static str> {
        let mut pending = self
            .pending_routes
            .lock()
            .map_err(|_| "NOTIFICATION_STATE_UNAVAILABLE")?;
        Ok(pending.drain(..).collect())
    }
}

impl ReceiptCache {
    /// Remember a new delivery key and evict FIFO entries beyond the fixed capacity.
    fn insert(&mut self, key: String) {
        if self.keys.insert(key.clone()) {
            self.order.push_back(key);
        }
        while self.order.len() > RECEIPT_CAPACITY {
            if let Some(evicted) = self.order.pop_front() {
                self.keys.remove(&evicted);
            }
        }
    }
}

impl PresentAttentionRequest {
    /// Require a positive generation, bounded opaque coordinates and an allowed internal route.
    fn validate(&self) -> Result<(), &'static str> {
        if self.generation == 0
            || !valid_opaque_id(&self.attention_id)
            || !valid_opaque_id(&self.subject)
            || !valid_route(&self.route)
        {
            return Err("INVALID_NOTIFICATION_REQUEST");
        }
        Ok(())
    }

    /// Hash length-prefixed attention, generation, channel and subject fields to avoid concatenation ambiguity.
    fn delivery_key(&self) -> String {
        let delivery_class = match self.delivery_class {
            DeliveryClass::Desktop => "desktop",
        };
        let mut digest = Sha256::new();
        for part in [
            self.attention_id.as_str(),
            &self.generation.to_string(),
            delivery_class,
            self.subject.as_str(),
        ] {
            digest.update((part.len() as u64).to_be_bytes());
            digest.update(part.as_bytes());
        }
        hex::encode(digest.finalize())
    }

    /// Select a generic title from urgency without exposing project or Task content.
    fn title(&self) -> &'static str {
        match self.severity {
            AttentionSeverity::Urgent => "Orchestra — urgent attention",
            AttentionSeverity::Info | AttentionSeverity::Warning => "Orchestra",
        }
    }

    /// Select generic category text without copying authored content into the OS notification.
    fn body(&self) -> &'static str {
        match self.category {
            AttentionCategory::Approval | AttentionCategory::ApprovalExpiring => {
                "An approval needs your attention. Open Orchestra to review it."
            }
            AttentionCategory::BudgetHardStop => {
                "A budget limit needs your attention. Open Orchestra to review it."
            }
            AttentionCategory::EmergencyStop => {
                "An emergency stop needs your attention. Open Orchestra to review it."
            }
            AttentionCategory::RunFailed
            | AttentionCategory::RunDegraded
            | AttentionCategory::RunRecovered => {
                "A run changed state. Open Orchestra to review it."
            }
            AttentionCategory::PolicyDenied => {
                "A policy decision needs your attention. Open Orchestra to review it."
            }
            AttentionCategory::FinalError => {
                "An operation needs your attention. Open Orchestra to review it."
            }
        }
    }
}

/// Check existing OS permission, then present through the receipt cache without prompting for permission here.
pub fn present_attention<R: Runtime>(
    app: &AppHandle<R>,
    state: &NativeNotificationState,
    request: PresentAttentionRequest,
) -> Result<PresentationOutcome, &'static str> {
    let permission = app
        .notification()
        .permission_state()
        .map_err(|_| "NOTIFICATION_UNAVAILABLE")?;
    if permission != PermissionState::Granted {
        return Ok(PresentationOutcome {
            status: PresentationStatus::PermissionDenied,
        });
    }

    let route = request.route.clone();
    state.present(request, |title, body| {
        show_platform_notification(app, title, body, route)
    })
}

#[cfg(windows)]
/// Show a Windows toast whose activation queues the route, focuses Orchestra and emits its deep-link event.
fn show_platform_notification<R: Runtime>(
    app: &AppHandle<R>,
    title: &str,
    body: &str,
    route: String,
) -> Result<(), ()> {
    use tauri_winrt_notification::Toast;

    let app_handle = app.clone();
    // ADR-329: an MSIX install identifies its toasts by the package's app identity.
    let app_id = crate::package_identity::app_user_model_id()
        .unwrap_or_else(|| app.config().identifier.clone());
    Toast::new(&app_id)
        .title(title)
        .text1(body)
        .on_activated(move |_| {
            let state = app_handle.state::<NativeNotificationState>();
            let _ = state.queue_activation(route.clone());
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            let _ = app_handle.emit("orchestra-deep-link", route.clone());
            Ok(())
        })
        .show()
        .map_err(|_| ())
}

#[cfg(not(windows))]

/// Use the cross-platform notification plugin; this fallback does not attach route activation handling.
fn show_platform_notification<R: Runtime>(
    app: &AppHandle<R>,
    title: &str,
    body: &str,
    _route: String,
) -> Result<(), ()> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|_| ())
}

/// Accept bounded identifier characters with punctuation forbidden in the first position.
fn valid_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_OPAQUE_ID
        && value.bytes().enumerate().all(|(index, byte)| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => true,
            b'.' | b'_' | b':' | b'-' => index > 0,
            _ => false,
        })
}

/// Accept dashboard/project route shapes without queries, fragments, URL schemes or control characters; this is not project authorization.
pub(crate) fn valid_route(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_ROUTE
        || !value.starts_with('/')
        || value.contains('?')
        || value.contains('#')
        || value.contains("://")
        || value.contains('\\')
        || value.contains("//")
        || value.chars().any(char::is_control)
    {
        return false;
    }
    value == "/dashboard" || value.starts_with("/project/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Build a valid attention request whose generation can vary between test deliveries.
    fn request(generation: u64) -> PresentAttentionRequest {
        PresentAttentionRequest {
            attention_id: "attn_01".into(),
            generation,
            delivery_class: DeliveryClass::Desktop,
            subject: "subject_01".into(),
            category: AttentionCategory::Approval,
            severity: AttentionSeverity::Warning,
            route: "/project/project_01/item/item_01".into(),
        }
    }

    #[test]

    /// Verify that a repeated cached delivery does not call the platform twice.
    fn same_generation_is_presented_at_most_once() {
        let state = NativeNotificationState::default();
        let calls = AtomicUsize::new(0);
        let show = |_: &str, _: &str| {
            calls.fetch_add(1, Ordering::Relaxed);
            Ok(())
        };

        assert_eq!(
            state.present(request(4), show).unwrap().status,
            PresentationStatus::Presented
        );
        assert_eq!(
            state.present(request(4), show).unwrap().status,
            PresentationStatus::Deduplicated
        );
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[test]

    /// Verify that increasing the attention generation permits another presentation.
    fn a_new_generation_is_a_new_delivery() {
        let state = NativeNotificationState::default();
        let calls = AtomicUsize::new(0);
        let show = |_: &str, _: &str| {
            calls.fetch_add(1, Ordering::Relaxed);
            Ok(())
        };

        state.present(request(4), show).unwrap();
        state.present(request(5), show).unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[test]

    /// Verify that platform failure leaves the delivery eligible for another attempt.
    fn failed_delivery_is_retryable_and_never_receipted() {
        let state = NativeNotificationState::default();
        assert_eq!(
            state.present(request(4), |_, _| Err(())),
            Err("NOTIFICATION_UNAVAILABLE")
        );
        assert_eq!(
            state.present(request(4), |_, _| Ok(())).unwrap().status,
            PresentationStatus::Presented
        );
    }

    #[test]

    /// Keep project, subject and attention identifiers out of displayed text.
    fn native_text_is_generic_and_request_has_no_text_fields() {
        let request = request(4);
        assert_eq!(request.title(), "Orchestra");
        assert!(!request.body().contains("project_01"));
        assert!(!request.body().contains("subject_01"));
        assert!(!request.body().contains("attn_01"));
    }

    #[test]

    /// Reject malformed identity and external or parameterized route inputs before presentation.
    fn hostile_coordinates_and_routes_fail_closed() {
        let state = NativeNotificationState::default();
        for mut invalid in [request(0), request(1), request(2), request(3), request(4)] {
            match invalid.generation {
                0 => {}
                1 => invalid.attention_id = "../secret".into(),
                2 => invalid.subject = "".into(),
                3 => invalid.route = "/project/p/item/i?token=secret".into(),
                _ => invalid.route = "https://example.test/project/p".into(),
            }
            assert_eq!(
                state.present(invalid, |_, _| Ok(())),
                Err("INVALID_NOTIFICATION_REQUEST")
            );
        }
    }

    #[test]

    /// Verify route validation and drain-on-read activation consumption.
    fn activation_routes_are_bounded_validated_and_taken_once() {
        let state = NativeNotificationState::default();
        state
            .queue_activation("/project/project_01/item/item_01".into())
            .unwrap();
        assert_eq!(
            state.take_pending().unwrap(),
            vec!["/project/project_01/item/item_01"]
        );
        assert!(state.take_pending().unwrap().is_empty());
        assert_eq!(
            state.queue_activation("/project/p?token=secret".into()),
            Err("INVALID_NOTIFICATION_ROUTE")
        );
    }
}
