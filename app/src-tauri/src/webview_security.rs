//! Exact-origin WebView policy binding (ADR-028 §2).

use std::borrow::Cow;
use std::sync::Mutex;

use tauri::http::{HeaderValue, Response};

const CSP_HEADER: &str = "Content-Security-Policy";
const CONTENT_LENGTH_HEADER: &str = "Content-Length";
const BASE_CONNECT_SOURCE: &str = "connect-src http://ipc.localhost";

#[derive(Default)]
struct ServicePolicy {
    verified: Option<String>,
    document: Option<String>,
}
static SERVICE_POLICY: Mutex<ServicePolicy> = Mutex::new(ServicePolicy {
    verified: None,
    document: None,
});

impl ServicePolicy {
    fn remember(&mut self, base: &str) -> bool {
        let origin = exact_loopback_origin(base);
        let reload = origin.is_some() && self.document != origin;
        self.verified = origin;
        reload
    }
}

/// Called only after native ownership/process validation, off the window/resource thread.
pub(crate) fn remember_verified_service_origin(base: &str) -> bool {
    SERVICE_POLICY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remember(base)
}

/// This handler fires on every resource the webview loads (HTML, JS, CSS, images), but only
/// a document response ever carries a CSP header to bind. Never validate a process/hash
/// on this path: the first document opens with its closed policy while the native worker
/// validates the service. Bootstrap then requests one exact-origin policy reload.
pub fn bind_current_service_origin(response: &mut Response<Cow<'static, [u8]>>) {
    let mut policy = SERVICE_POLICY.lock().unwrap_or_else(|e| e.into_inner());
    bind_verified_policy(response, &mut policy);
}

fn bind_verified_policy(response: &mut Response<Cow<'static, [u8]>>, policy: &mut ServicePolicy) {
    let Some(csp) = response.headers().get(CSP_HEADER) else {
        return;
    };
    let Ok(current) = csp.to_str() else {
        return;
    };
    let Some(origin) = policy.verified.clone() else {
        policy.document = None;
        return;
    };
    let base = format!("{origin}/");
    let Some(bound) = bind_service_origin(current, &base) else {
        return;
    };
    let Ok(value) = HeaderValue::from_str(&bound) else {
        return;
    };
    response.headers_mut().insert(CSP_HEADER, value);
    bind_embedded_policy(response, &base);
    policy.document = Some(origin);
}

fn bind_service_origin(policy: &str, service_base_url: &str) -> Option<String> {
    let origin = exact_loopback_origin(service_base_url)?;
    if policy.matches(BASE_CONNECT_SOURCE).count() != 1 {
        return None;
    }
    Some(policy.replace(
        BASE_CONNECT_SOURCE,
        &format!("{BASE_CONNECT_SOURCE} {origin}"),
    ))
}

fn bind_embedded_policy(response: &mut Response<Cow<'static, [u8]>>, service_base_url: &str) {
    let Ok(document) = std::str::from_utf8(response.body().as_ref()) else {
        return;
    };
    let Some(bound) = bind_service_origin(document, service_base_url) else {
        return;
    };
    let bytes = bound.into_bytes();
    let Ok(length) = HeaderValue::from_str(&bytes.len().to_string()) else {
        return;
    };
    *response.body_mut() = Cow::Owned(bytes);
    response.headers_mut().insert(CONTENT_LENGTH_HEADER, length);
}

fn exact_loopback_origin(service_base_url: &str) -> Option<String> {
    let without_scheme = service_base_url.strip_prefix("http://127.0.0.1:")?;
    let port = without_scheme.strip_suffix('/')?;
    let port: u16 = port.parse().ok()?;
    if port < 1024 {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLOSED: &str =
        "default-src 'none'; script-src 'self'; connect-src http://ipc.localhost; frame-src 'none'";

    #[test]
    fn first_document_is_available_with_closed_policy_before_service_validation() {
        let mut policy = ServicePolicy::default();
        let document =
            format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{CLOSED}\">UI frame");
        let mut response = Response::builder()
            .header(CSP_HEADER, CLOSED)
            .body(Cow::Owned(document.as_bytes().to_vec()))
            .unwrap();
        bind_verified_policy(&mut response, &mut policy);
        assert_eq!(response.headers()[CSP_HEADER], CLOSED);
        assert_eq!(response.body().as_ref(), document.as_bytes());
        assert!(policy.remember("http://127.0.0.1:49812/"));
        bind_verified_policy(&mut response, &mut policy);
        assert!(response.headers()[CSP_HEADER]
            .to_str()
            .unwrap()
            .contains("http://127.0.0.1:49812"));
        assert!(!policy.remember("http://127.0.0.1:49812/"));
    }

    #[test]
    fn background_verification_requires_one_policy_reload_and_rechecks_origin_changes() {
        let mut policy = ServicePolicy::default();
        assert!(policy.verified.is_none());
        assert!(policy.remember("http://127.0.0.1:49812/"));
        policy.document = policy.verified.clone();
        assert!(!policy.remember("http://127.0.0.1:49812/"));
        assert!(policy.remember("http://127.0.0.1:49813/"));
        assert_eq!(policy.document.as_deref(), Some("http://127.0.0.1:49812"));
        policy.remember("https://example.test/");
        assert!(policy.verified.is_none());
    }

    #[test]

    fn binds_only_the_exact_ephemeral_loopback_origin() {
        let bound = bind_service_origin(CLOSED, "http://127.0.0.1:49812/").expect("exact origin");
        assert!(bound.contains("connect-src http://ipc.localhost http://127.0.0.1:49812"));
        assert!(!bound.contains("127.0.0.1:*"));
        assert_eq!(bound.matches("connect-src").count(), 1);
    }

    #[test]

    fn refuses_off_host_ambiguous_and_privileged_sources() {
        for base in [
            "https://example.test/",
            "http://localhost:49812/",
            "http://127.0.0.1:80/",
            "http://127.0.0.1:49812/path",
        ] {
            assert_eq!(bind_service_origin(CLOSED, base), None);
        }
        assert_eq!(
            bind_service_origin(
                "connect-src http://ipc.localhost; connect-src http://ipc.localhost",
                "http://127.0.0.1:49812/",
            ),
            None,
        );
    }

    #[test]

    fn binds_the_embedded_meta_policy_and_updates_its_length() {
        let body = format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{CLOSED}\">");
        let mut response = Response::builder()
            .header(CSP_HEADER, CLOSED)
            .body(Cow::Owned(body.into_bytes()))
            .expect("response");
        bind_embedded_policy(&mut response, "http://127.0.0.1:49812/");
        let rendered = std::str::from_utf8(response.body().as_ref()).expect("utf8");
        assert!(rendered.contains("connect-src http://ipc.localhost http://127.0.0.1:49812"));
        assert_eq!(
            response.headers()[CONTENT_LENGTH_HEADER],
            rendered.len().to_string(),
        );
    }
}
