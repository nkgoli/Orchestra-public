//! The running service, reached as the desktop shell reaches it: the shell's own rendezvous validation, then the authenticated
//! handshake, then the routes the app already calls (ADR-376 §2, §4). No route, field or authority is the command's own.

use std::time::Duration;

use orchestra_app_lib::terminal::{load_bootstrap, RendezvousError};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use crate::error::{CliError, Refusal};
use crate::http::{encode, BodyStream, Endpoint, HttpError, Response};
use crate::sse::{signal, FeedSignal, SseParser};

const READ_TIMEOUT: Duration = Duration::from_secs(60);
/// Recovery commands wait for the service to stop turns and file copies (ADR-373), which can take a while.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_REFUSAL_BYTES: usize = 64 * 1024;

pub const NOT_RUNNING: &str = "Orchestra is not running. Start the app, or run `orchestra open`.";

/// An authenticated connection to the local service.
pub struct Service {
    endpoint: Endpoint,
    pub service_version: String,
}

/// One cockpit read: the bounded projection and the feed cursor captured before it (ADR-301, ADR-375).
pub struct Cockpit {
    pub projection: Value,
    pub feed_cursor: Option<String>,
}

impl Service {
    /// Validate the rendezvous record exactly as the shell does, then prove the session with the handshake.
    pub fn connect() -> Result<Self, CliError> {
        let mut bootstrap = load_bootstrap().map_err(not_running)?;
        let session = Zeroizing::new(std::mem::take(&mut bootstrap.session_authorization));
        let endpoint = Endpoint::new(&bootstrap.service_base_url, session)
            .ok_or_else(|| not_running(RendezvousError::Malformed))?;
        let response = endpoint
            .request("GET", "/handshake", None, READ_TIMEOUT)
            .map_err(|_| CliError::NotRunning(NOT_RUNNING.to_owned()))?;
        if response.status != 200 {
            return Err(CliError::NotRunning(format!(
                "{NOT_RUNNING} (Its connection record names a service that did not accept this user's session.)"
            )));
        }
        let identity: Value = serde_json::from_slice(&response.body)
            .map_err(|_| CliError::NotRunning(NOT_RUNNING.to_owned()))?;
        if !bootstrap.instance_id.is_empty()
            && identity["instanceId"].as_str() != Some(bootstrap.instance_id.as_str())
        {
            return Err(CliError::NotRunning(
                "Orchestra restarted while this command connected. Run it again.".to_owned(),
            ));
        }
        Ok(Self {
            endpoint,
            service_version: identity["serviceVersion"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        })
    }

    pub fn get(&self, target: &str) -> Result<Value, CliError> {
        let response = self
            .endpoint
            .request("GET", target, None, READ_TIMEOUT)
            .map_err(|error| transport(error, false))?;
        accepted(response)
    }

    /// Send one command; a lost answer is reported as an unknown outcome, never retried with a new key.
    pub fn post(&self, target: &str, body: Option<&Value>) -> Result<Value, CliError> {
        let bytes = body.map(|body| body.to_string().into_bytes());
        let response = self
            .endpoint
            .request("POST", target, bytes.as_deref(), COMMAND_TIMEOUT)
            .map_err(|error| transport(error, true))?;
        accepted(response)
    }

    /// The registered projects; a service with none yet has no registry.
    pub fn projects(&self) -> Result<Vec<Value>, CliError> {
        match self.get("/projects") {
            Ok(value) => Ok(value["registry"]["projects"]
                .as_array()
                .cloned()
                .unwrap_or_default()),
            Err(CliError::Refused(refusal)) if refusal.status == 404 => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    /// The bounded cockpit without its detail views, as the phone chat reads it.
    pub fn cockpit(&self, project_id: &str) -> Result<Cockpit, CliError> {
        let mut envelope = self.get(&format!(
            "/client/cockpit?projectId={}&views=",
            encode(project_id)
        ))?;
        let projection = envelope["projection"].take();
        if text_of(&projection, "loadedProjectId") != project_id {
            return Err(CliError::Failed(
                "Orchestra answered for a different project.".to_owned(),
            ));
        }
        Ok(Cockpit {
            projection,
            feed_cursor: envelope["feedCursor"].as_str().map(str::to_owned),
        })
    }

    /// Whether the project runs in this app session (ADR-168): a paused project keeps messages until it is resumed.
    pub fn active(&self, project_id: &str) -> Result<bool, CliError> {
        let context = self.get(&format!(
            "/phase10/projects/{}/commands",
            encode(project_id)
        ))?;
        Ok(context["active"].as_bool().unwrap_or(false))
    }

    /// The newest Project Chat page.
    pub fn history(
        &self,
        project_id: &str,
        channel_id: &str,
        limit: u16,
    ) -> Result<Value, CliError> {
        self.get(&format!(
            "/client/cockpit/history?projectId={}&channelId={}&limit={limit}",
            encode(project_id),
            encode(channel_id)
        ))
    }

    /// One Task's complete item (ADR-375).
    pub fn task(&self, project_id: &str, work_item_id: &str) -> Result<Value, CliError> {
        self.get(&format!(
            "/projects/{}/tasks/{}",
            encode(project_id),
            encode(work_item_id)
        ))
    }

    /// Post to Project Chat as the human; returns the channel the service committed to.
    pub fn send_message(
        &self,
        project_id: &str,
        channel_id: &str,
        version: u64,
        content: &str,
    ) -> Result<Value, CliError> {
        let body = json!({
            "projectId": project_id,
            "expectedVersion": version.max(1),
            "content": content,
            "idempotencyKey": idempotency_key(),
        });
        let response = self.post(
            &format!("/phase3/channels/{}/messages", encode(channel_id)),
            Some(&body),
        )?;
        Ok(response["channel"].clone())
    }

    pub fn resume(&self, project_id: &str) -> Result<Value, CliError> {
        self.post(&format!("/projects/{}/activate", encode(project_id)), None)
    }

    pub fn retry(&self, project_id: &str) -> Result<Value, CliError> {
        self.post(
            &format!("/projects/{}/manager/retry", encode(project_id)),
            None,
        )
    }

    pub fn reset(&self, project_id: &str, work_item_ids: &[String]) -> Result<Value, CliError> {
        let mut body = json!({ "idempotencyKey": idempotency_key() });
        if !work_item_ids.is_empty() {
            body["workItemIds"] = json!(work_item_ids);
        }
        self.post(
            &format!("/projects/{}/reset", encode(project_id)),
            Some(&body),
        )
    }

    pub fn interrupt(
        &self,
        project_id: &str,
        agent_id: &str,
        agent_attempt_id: &str,
    ) -> Result<Value, CliError> {
        let body = json!({
            "action": "interrupt",
            "agentAttemptId": agent_attempt_id,
            "expectedVersion": 1,
            "idempotencyKey": idempotency_key(),
        });
        self.post(
            &format!(
                "/projects/{}/agents/{}/attempt-commands",
                encode(project_id),
                encode(agent_id)
            ),
            Some(&body),
        )
    }

    /// Follow the project's event feed from `after`, as the app's cockpit does.
    pub fn events(&self, project_id: &str, after: Option<&str>) -> Result<EventFeed, CliError> {
        let mut target = format!("/projects/{}/events?view=cockpit-v1", encode(project_id));
        if let Some(cursor) = after {
            target.push_str("&after=");
            target.push_str(&encode(cursor));
        }
        let (status, content_type, mut body) = self
            .endpoint
            .open_stream(&target)
            .map_err(|error| transport(error, false))?;
        if status != 200 {
            return Err(CliError::Refused(Refusal::from_body(
                status,
                &body.read_remaining(MAX_REFUSAL_BYTES),
            )));
        }
        if !content_type.starts_with("text/event-stream") {
            return Err(CliError::Failed(
                "Orchestra's event feed answered with something else.".to_owned(),
            ));
        }
        Ok(EventFeed {
            body,
            parser: SseParser::default(),
        })
    }
}

/// An open event feed.
pub struct EventFeed {
    body: BodyStream,
    parser: SseParser,
}

impl EventFeed {
    /// Wait up to `wait` for signals; `None` when the feed ended and should be reopened.
    pub fn signals(&mut self, wait: Duration) -> Result<Option<Vec<FeedSignal>>, CliError> {
        let lost = || CliError::Failed("Orchestra's event feed broke off.".to_owned());
        let Some(bytes) = self.body.next_bytes(wait).map_err(|_| lost())? else {
            return Ok(None);
        };
        let frames = self.parser.push(&bytes).map_err(|_| lost())?;
        Ok(Some(frames.iter().filter_map(signal).collect()))
    }
}

/// A key the service records so a repeated command is applied once (14.2).
fn idempotency_key() -> String {
    format!("cli-{}", uuid::Uuid::new_v4())
}

fn text_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

fn accepted(response: Response) -> Result<Value, CliError> {
    if !(200..300).contains(&response.status) {
        return Err(CliError::Refused(Refusal::from_body(
            response.status,
            &response.body,
        )));
    }
    if response.body.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&response.body).map_err(|_| {
        CliError::Failed("Orchestra sent an answer this command could not read.".to_owned())
    })
}

fn transport(error: HttpError, command: bool) -> CliError {
    match error {
        HttpError::Unreachable => CliError::NotRunning(NOT_RUNNING.to_owned()),
        HttpError::Lost if command => CliError::Failed(
            "Orchestra did not answer, so the command may or may not have taken effect. Check with `orchestra status`."
                .to_owned(),
        ),
        HttpError::Lost => CliError::Failed("Lost the connection to Orchestra.".to_owned()),
        HttpError::Invalid => CliError::Failed("Orchestra sent an answer this command could not read.".to_owned()),
    }
}

/// A missing or stale record means Orchestra is not running; a record that fails a safety check is named, never used.
fn not_running(error: RendezvousError) -> CliError {
    match error {
        RendezvousError::Unreadable | RendezvousError::StaleProcess | RendezvousError::UntrustedLocation => {
            CliError::NotRunning(NOT_RUNNING.to_owned())
        }
        other => CliError::NotRunning(format!(
            "{NOT_RUNNING} (Its connection record failed a safety check, {}, so this command did not use it.)",
            other.code()
        )),
    }
}
