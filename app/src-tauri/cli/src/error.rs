//! What stops a command, how it is told to a person or a script, and its exit code: 0 done, 1 refused or failed, 2 usage,
//! 3 Orchestra not running (ADR-376 §3).

use std::process::ExitCode;

use serde_json::{json, Value};

use crate::render;

#[derive(Debug)]
pub enum CliError {
    /// The command line asks for something the command does not do.
    Usage(String),
    /// Orchestra is not running for this user, or its connection record cannot be trusted.
    NotRunning(String),
    /// The service refused the command with its error envelope.
    Refused(Refusal),
    /// Anything else that stopped the command.
    Failed(String),
    /// The command already said what happened; it ends with this exit code.
    Exit(u8),
}

/// The service's error envelope (14.5): content-free, with correlation identifiers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub code: String,
    pub title: String,
    pub diagnostic_id: Option<String>,
}

impl Refusal {
    /// Read an error envelope; a body that is not one is described by its status alone.
    pub fn from_body(status: u16, body: &[u8]) -> Self {
        let envelope = serde_json::from_slice::<Value>(body).unwrap_or(Value::Null);
        let text = |key: &str, limit: usize| {
            envelope[key]
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= limit)
                .map(str::to_owned)
        };
        Self {
            status,
            code: text("code", 128)
                .filter(|code| {
                    code.bytes().all(|byte| {
                        byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'
                    })
                })
                .unwrap_or_else(|| format!("HTTP_{status}")),
            title: text("title", 300).unwrap_or_default(),
            diagnostic_id: text("diagnosticId", 128),
        }
    }
}

impl CliError {
    pub fn exit_code(&self) -> u8 {
        match self {
            Self::Usage(_) => 2,
            Self::NotRunning(_) => 3,
            Self::Refused(_) | Self::Failed(_) => 1,
            Self::Exit(code) => *code,
        }
    }

    fn code(&self) -> &str {
        match self {
            Self::Usage(_) => "USAGE",
            Self::NotRunning(_) => "ORCHESTRA_NOT_RUNNING",
            Self::Refused(refusal) => &refusal.code,
            Self::Failed(_) | Self::Exit(_) => "COMMAND_FAILED",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::Usage(message) | Self::NotRunning(message) | Self::Failed(message) => {
                message.clone()
            }
            Self::Refused(refusal) => refusal_message(refusal),
            Self::Exit(_) => String::new(),
        }
    }
}

/// Plain words for the refusals a person can act on; anything else names the service's code and title.
fn refusal_message(refusal: &Refusal) -> String {
    let message = match refusal.code.as_str() {
        "PROJECT_PAUSED_RESUME_REQUIRED" => {
            "The project is paused. Resume it with `orchestra resume`.".to_owned()
        }
        "PROJECT_ACTIVATION_PENDING" => {
            "The project is still starting. Try again in a moment.".to_owned()
        }
        "AGENT_ATTEMPT_NOT_CURRENT" | "AGENT_ATTEMPT_NOT_FOUND" => {
            "That turn has already ended, so there is nothing to stop.".to_owned()
        }
        "PROJECT_RESET_TASKS_INVALID" => {
            format!("Reset takes 1 to {} Tasks.", crate::args::MAX_RESET_TASKS)
        }
        "RESOURCE_NOT_FOUND" | "HTTP_404" => "Orchestra has no such project or Task.".to_owned(),
        code if refusal.title.is_empty() => format!("Orchestra refused the command ({code})."),
        code => format!(
            "Orchestra refused the command: {} ({code}).",
            render::clean(&refusal.title)
        ),
    };
    match &refusal.diagnostic_id {
        Some(diagnostic) => format!("{message} Diagnostic: {}.", render::clean(diagnostic)),
        None => message,
    }
}

/// Tell the person on stderr, or a script as JSON on stdout, and return the exit code.
pub fn report(error: &CliError, as_json: bool) -> ExitCode {
    if matches!(error, CliError::Exit(_)) {
        return ExitCode::from(error.exit_code());
    }
    if as_json {
        let mut body = json!({ "error": { "code": error.code(), "message": error.message() } });
        if let CliError::Refused(refusal) = error {
            body["error"]["status"] = refusal.status.into();
            if let Some(diagnostic) = &refusal.diagnostic_id {
                body["error"]["diagnosticId"] = diagnostic.clone().into();
            }
        }
        render::json(&body);
    } else {
        render::note(&format!("orchestra: {}", error.message()));
        if matches!(error, CliError::Usage(_)) {
            render::note("Run `orchestra help` to see the commands.");
        }
    }
    ExitCode::from(error.exit_code())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_follow_the_adr() {
        assert_eq!(CliError::Usage(String::new()).exit_code(), 2);
        assert_eq!(CliError::NotRunning(String::new()).exit_code(), 3);
        assert_eq!(CliError::Failed(String::new()).exit_code(), 1);
        assert_eq!(
            CliError::Refused(Refusal::from_body(409, b"")).exit_code(),
            1
        );
    }

    #[test]
    fn refusals_read_the_error_envelope() {
        let body = br#"{"type":"urn:orchestra:problem:x","title":"Conflict","status":409,"code":"PROJECT_PAUSED_RESUME_REQUIRED","correlationId":"c","retryable":false,"requestId":"r","diagnosticId":"diagnostic-1"}"#;
        let refusal = Refusal::from_body(409, body);
        assert_eq!(refusal.code, "PROJECT_PAUSED_RESUME_REQUIRED");
        assert_eq!(refusal.diagnostic_id.as_deref(), Some("diagnostic-1"));
        assert_eq!(
            refusal_message(&refusal),
            "The project is paused. Resume it with `orchestra resume`. Diagnostic: diagnostic-1."
        );
    }

    #[test]
    fn refusals_without_an_envelope_name_their_status() {
        let refusal = Refusal::from_body(502, b"<html>");
        assert_eq!(refusal.code, "HTTP_502");
        assert_eq!(
            refusal_message(&refusal),
            "Orchestra refused the command (HTTP_502)."
        );
        let odd = Refusal::from_body(400, br#"{"code":"lower case","title":"Bad \u001b[31m"}"#);
        assert_eq!(odd.code, "HTTP_400");
        assert_eq!(
            refusal_message(&odd),
            "Orchestra refused the command: Bad ?[31m (HTTP_400)."
        );
    }
}
