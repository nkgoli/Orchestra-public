//! Single-instance handling (Plan §2.0 desktop shell deliverable).
//!
//! Orchestra is a project cockpit backed by one local sidecar. A second copy of the shell
//! would present a second tray icon, a second notification host, and a second view of the
//! same runs — so a second launch must focus the window that already exists rather than
//! opening another one.
//!
//! A second launch may also carry a deep link. That argv is attacker-influenceable — a URL
//! scheme can be invoked by any local process or a web page — so the route is parsed and
//! validated with the same fail-closed posture as the rendezvous file, and reuses the
//! notification module's route validator rather than inventing a second rule.

use crate::notification::valid_route;

/// The scheme a deep link must use. Anything else is not ours.
const SCHEME: &str = "orchestra://";

/// Bounded so a hostile argv cannot force unbounded work.
const MAX_ARG_LENGTH: usize = 2048;

/// Extract the first valid internal route from a second launch's argv.
///
/// Returns `None` when the argv carries no deep link, or carries one that fails
/// validation. A malformed link focuses the window without navigating — it never falls
/// back to a guessed destination.
pub fn route_from_argv<S: AsRef<str>>(argv: &[S]) -> Option<String> {
    for argument in argv {
        let argument = argument.as_ref();
        if argument.len() > MAX_ARG_LENGTH {
            continue;
        }
        let Some(route) = normalize_deep_link(argument) else {
            continue;
        };
        if valid_route(&route) {
            return Some(route);
        }
    }
    None
}

/// Convert `orchestra://…` into the internal route form, without validating it.
///
/// Accepts both `orchestra:///project/p1` and `orchestra://project/p1` so a link written
/// either way resolves the same, and normalizes to a single leading slash.
fn normalize_deep_link(argument: &str) -> Option<String> {
    // Scheme comparison is case-insensitive; the rest is not.
    let prefix_len = SCHEME.len();
    if argument.len() < prefix_len {
        return None;
    }
    let (scheme, rest) = argument.split_at(prefix_len);
    if !scheme.eq_ignore_ascii_case(SCHEME) {
        return None;
    }

    let trimmed = rest.trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let route = format!("/{trimmed}");

    // Percent-encoded separators must not survive into a route. Decoding is deliberately
    // not performed here: the encoded form is rejected outright, and decoding would be a
    // second place traversal could slip through.
    if route.contains('%') {
        return None;
    }

    // Reject path traversal. `valid_route` checks the route's prefix but not its interior,
    // so "/project/../../secrets" satisfies it; this argv arrives from the OS and is
    // attacker-influenceable, so the check belongs here at the untrusted boundary.
    if route
        .split('/')
        .any(|segment| segment == ".." || segment == ".")
    {
        return None;
    }

    Some(route)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]

    fn extracts_a_valid_route_from_a_second_launch() {
        let argv = vec![
            "C:\\Program Files\\Orchestra\\orchestra.exe".to_string(),
            "orchestra:///project/p1/item/i1".to_string(),
        ];
        assert_eq!(
            route_from_argv(&argv),
            Some("/project/p1/item/i1".to_string())
        );
    }

    #[test]

    fn accepts_both_two_and_three_slash_forms() {
        assert_eq!(
            route_from_argv(&["orchestra://project/p1"]),
            Some("/project/p1".to_string())
        );
        assert_eq!(
            route_from_argv(&["orchestra:///project/p1"]),
            Some("/project/p1".to_string())
        );
        assert_eq!(
            route_from_argv(&["ORCHESTRA://project/p1"]),
            Some("/project/p1".to_string())
        );
    }

    #[test]

    fn accepts_the_dashboard() {
        assert_eq!(
            route_from_argv(&["orchestra:///dashboard"]),
            Some("/dashboard".to_string())
        );
    }

    #[test]

    fn returns_none_when_the_launch_carries_no_deep_link() {
        assert_eq!(route_from_argv(&["orchestra.exe"]), None);
        assert_eq!(route_from_argv::<&str>(&[]), None);
    }

    #[test]

    fn refuses_a_hostile_or_malformed_link_rather_than_guessing() {
        // A URL scheme can be invoked by any local process or a web page, so every one of
        // these is a plausible input, not a hypothetical.
        let hostile = [
            "orchestra:///../../etc/passwd",
            "orchestra:///project/../../secrets",
            "orchestra:///project/p1?token=abc",
            "orchestra:///project/p1#frag",
            "orchestra:///%2e%2e/secrets",
            "orchestra:///project/p1%2f..%2fother",
            "orchestra:///settings",
            "orchestra:///",
            "orchestra://",
            "https://evil.example.com/project/p1",
            "file:///C:/Windows/System32",
            "orchestra:///project\\p1",
            "orchestra:///project//p1",
        ];
        for argument in hostile {
            assert_eq!(
                route_from_argv(&[argument]),
                None,
                "{argument} must be refused"
            );
        }
    }

    #[test]

    fn ignores_an_oversized_argument() {
        let huge = format!("orchestra:///project/{}", "x".repeat(4000));
        assert_eq!(route_from_argv(&[huge]), None);
    }

    #[test]

    fn takes_the_first_valid_route_and_skips_junk_before_it() {
        let argv = vec![
            "orchestra.exe".to_string(),
            "--some-flag".to_string(),
            "orchestra:///project/p1".to_string(),
            "orchestra:///project/p2".to_string(),
        ];
        assert_eq!(route_from_argv(&argv), Some("/project/p1".to_string()));
    }
}
