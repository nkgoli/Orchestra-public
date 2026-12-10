//! Chat with the Agent in Project Chat (ADR-376 §3). The command posts as the human, then prints what the service commits: woken
//! by the project's event feed, it re-reads the bounded cockpit (ADR-375) and shows the outcome conversation the app shows
//! (ADR-282). It decides nothing; whether the Agent's turn has ended is what the service projects.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, IsTerminal};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::args::MAX_MESSAGE_BYTES;
use crate::error::CliError;
use crate::project::Chosen;
use crate::render::{self, Team};
use crate::service::{Cockpit, EventFeed, Service};
use crate::sse::FeedSignal;

const FEED_WAIT: Duration = Duration::from_millis(250);
/// Changes that arrive together are read once.
const COALESCE: Duration = Duration::from_millis(150);
/// Read the cockpit at least this often, in case a change came without a signal.
const REFRESH_AT_LEAST: Duration = Duration::from_secs(15);
/// After the Agent replied but its turn still runs, read this often: a turn's end commits nothing to signal.
const REFRESH_DURING_TURN: Duration = Duration::from_secs(2);
/// Without an open feed the cockpit is read this often.
const POLL_WITHOUT_FEED: Duration = Duration::from_secs(2);
const MAX_REOPEN_WAIT: Duration = Duration::from_secs(10);
/// Say the command is still waiting when the Agent has not started after this long.
const STILL_WAITING: Duration = Duration::from_secs(60);
const ACTIVITY_KINDS: [&str; 3] = ["publicCommentary", "toolActivity", "runtimeStatus"];

/// One message this command sent, and what has become of the Agent's turn for it.
struct Turn {
    message_id: String,
    sent_at: Instant,
    replied: bool,
    stopped: Option<String>,
    continues: bool,
    told_waiting: bool,
}

impl Turn {
    fn new(message_id: String) -> Self {
        Self {
            message_id,
            sent_at: Instant::now(),
            replied: false,
            stopped: None,
            continues: false,
            told_waiting: false,
        }
    }
}

enum Outcome {
    Replied,
    Stopped(String),
}

/// A committed Project Chat entry this command had not shown, and the message it follows.
struct Seen {
    entry: Value,
    after_message: Option<String>,
}

struct Feed {
    cursor: Option<String>,
    stream: Option<EventFeed>,
    failures: u32,
    reopen_at: Instant,
}

/// Project Chat for one project, followed from the moment the command opened it.
struct ProjectChat<'a> {
    service: &'a Service,
    project_id: String,
    channel_id: String,
    channel_version: u64,
    team: Team,
    known: HashSet<String>,
    errors: HashMap<String, String>,
    activity: HashSet<String>,
    sent: HashSet<String>,
    agent: Value,
    feed: Feed,
    last_read: Instant,
    active: bool,
    /// Set by the first read: what was already there is history, not news.
    primed: bool,
}

impl<'a> ProjectChat<'a> {
    fn open(service: &'a Service, project_id: &str) -> Result<Self, CliError> {
        let cockpit = service.cockpit(project_id)?;
        let channel_id = project_room(&cockpit.projection)?;
        let active = service.active(project_id)?;
        let mut chat = Self {
            service,
            project_id: project_id.to_owned(),
            channel_id,
            channel_version: 1,
            team: Team::default(),
            known: HashSet::new(),
            errors: HashMap::new(),
            activity: HashSet::new(),
            sent: HashSet::new(),
            agent: Value::Null,
            feed: Feed {
                cursor: None,
                stream: None,
                failures: 0,
                reopen_at: Instant::now(),
            },
            last_read: Instant::now(),
            active,
            primed: false,
        };
        chat.absorb(cockpit);
        chat.open_feed();
        Ok(chat)
    }

    /// Post as the human and remember the message, so its own echo is not printed back.
    fn send(&mut self, content: &str) -> Result<String, CliError> {
        if content.len() > MAX_MESSAGE_BYTES {
            return Err(CliError::Usage(
                "the message is longer than 64 KiB".to_owned(),
            ));
        }
        let channel = self.service.send_message(
            &self.project_id,
            &self.channel_id,
            self.channel_version,
            content,
        )?;
        if let Some(version) = channel["version"].as_u64() {
            self.channel_version = version;
        }
        let message_id = channel["messages"]
            .as_array()
            .and_then(|messages| messages.last())
            .and_then(|message| message["messageId"].as_str())
            .ok_or_else(|| {
                CliError::Failed(
                    "Orchestra accepted the message but did not say which it was.".to_owned(),
                )
            })?
            .to_owned();
        self.sent.insert(message_id.clone());
        Ok(message_id)
    }

    /// Read the cockpit and return what is new in Project Chat and in the Agent's public activity.
    fn refresh(&mut self) -> Result<(Vec<Seen>, Vec<String>), CliError> {
        let cockpit = self.service.cockpit(&self.project_id)?;
        Ok(self.absorb(cockpit))
    }

    fn absorb(&mut self, cockpit: Cockpit) -> (Vec<Seen>, Vec<String>) {
        let projection = cockpit.projection;
        self.last_read = Instant::now();
        if self.feed.cursor.is_none() {
            self.feed.cursor = cockpit.feed_cursor;
        }
        if render::text(&projection, "selectedChannelId") == self.channel_id {
            if let Some(version) = projection["selectedChannelVersion"].as_u64() {
                self.channel_version = version;
            }
        }
        self.agent = projection["managerCommunication"].clone();
        self.team = Team::from_projection(&projection);
        let first = !self.primed;
        self.primed = true;
        let mut seen = Vec::new();
        let mut previous_message = None;
        for entry in projection["committed"].as_array().into_iter().flatten() {
            if render::text(entry, "channelId") != self.channel_id {
                continue;
            }
            let event_id = render::text(entry, "eventId").to_owned();
            let fresh = if render::text(entry, "kind") == "error" {
                // A stopped turn keeps its entry and changes its summary as Orchestra continues it (ADR-373).
                let summary = render::text(entry, "summary").to_owned();
                self.known.insert(event_id.clone());
                self.errors.insert(event_id, summary.clone()).as_ref() != Some(&summary)
            } else {
                self.known.insert(event_id)
            };
            if fresh && !first {
                seen.push(Seen {
                    entry: entry.clone(),
                    after_message: previous_message.clone(),
                });
            }
            previous_message = (render::text(entry, "kind") == "message")
                .then(|| render::text(entry, "messageId").to_owned());
        }
        let mut activity = Vec::new();
        let agent = projection["agentActivity"]["agents"]
            .as_array()
            .and_then(|agents| {
                agents
                    .iter()
                    .find(|agent| render::text(agent, "responsibility") == "manager")
            });
        for item in agent
            .and_then(|agent| agent["liveStream"].as_array())
            .into_iter()
            .flatten()
        {
            let fresh = self
                .activity
                .insert(render::text(item, "streamId").to_owned());
            if fresh
                && !first
                && render::text(item, "source") == "runtime"
                && ACTIVITY_KINDS.contains(&render::text(item, "kind"))
            {
                activity.push(render::shorten(
                    &render::clean_line(render::text(item, "body")),
                    160,
                ));
            }
        }
        (seen, activity)
    }

    /// Whether the message's turn has ended, as the service projects it.
    fn outcome(&self, turn: &Turn) -> Option<Outcome> {
        if matches!(
            render::text(&self.agent, "state"),
            "starting" | "responding"
        ) {
            return None;
        }
        if turn.replied {
            return Some(Outcome::Replied);
        }
        match &turn.stopped {
            Some(summary) if !turn.continues => Some(Outcome::Stopped(summary.clone())),
            _ => None,
        }
    }

    /// Note a new entry against the sent message: the Agent's reply, or the turn stopping.
    fn observe(&self, turn: &mut Turn, seen: &Seen) {
        let entry = &seen.entry;
        match render::text(entry, "kind") {
            "message"
                if !self.sent.contains(render::text(entry, "messageId"))
                    && self.team.is_agent(entry) =>
            {
                turn.replied = true
            }
            "error" if seen.after_message.as_deref() == Some(turn.message_id.as_str()) => {
                let summary = render::text(entry, "summary");
                turn.continues = summary.contains("on its own");
                turn.stopped = Some(format!(
                    "{} ({})",
                    render::clean_line(summary),
                    render::clean_line(render::text(entry, "stableCode"))
                ));
            }
            _ => {}
        }
    }

    /// True for an entry the default Project Chat shows that this command did not send.
    fn visible(&self, seen: &Seen) -> bool {
        !self.sent.contains(render::text(&seen.entry, "messageId")) && self.team.shows(&seen.entry)
    }

    fn refresh_due(&self, turn: Option<&Turn>) -> bool {
        let interval = if self.feed.stream.is_none() {
            POLL_WITHOUT_FEED
        } else if turn.is_some_and(|turn| turn.replied && self.outcome(turn).is_none()) {
            REFRESH_DURING_TURN
        } else {
            REFRESH_AT_LEAST
        };
        self.last_read.elapsed() >= interval
    }

    /// Wait up to `budget` for the feed to say the projection changed.
    fn wait(&mut self, budget: Duration) -> bool {
        if self.feed.stream.is_none() && Instant::now() >= self.feed.reopen_at {
            self.open_feed();
        }
        let Some(stream) = self.feed.stream.as_mut() else {
            std::thread::sleep(budget);
            return false;
        };
        let mut deadline = Instant::now() + budget;
        let mut changed = false;
        let mut reopen = None;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match stream.signals(remaining) {
                Ok(Some(signals)) => {
                    for signal in signals {
                        if !changed {
                            changed = true;
                            deadline = deadline.min(Instant::now() + COALESCE);
                        }
                        match signal {
                            FeedSignal::Changed {
                                cursor: Some(cursor),
                            } => self.feed.cursor = Some(cursor),
                            FeedSignal::Changed { cursor: None } => {}
                            FeedSignal::Resync | FeedSignal::Closed => {
                                self.feed.cursor = None;
                                reopen = Some(Duration::ZERO);
                            }
                        }
                    }
                    if reopen.is_some() {
                        break;
                    }
                }
                Ok(None) => {
                    changed = true;
                    reopen = Some(Duration::from_millis(250));
                    break;
                }
                Err(_) => {
                    self.feed.failures += 1;
                    reopen = Some(backoff(self.feed.failures));
                    break;
                }
            }
        }
        if let Some(delay) = reopen {
            self.feed.stream = None;
            self.feed.reopen_at = Instant::now() + delay;
        }
        changed
    }

    /// Open the feed from the cursor captured before the last read, so nothing between them is missed; failures fall back
    /// to reading the cockpit on a timer and try again later.
    fn open_feed(&mut self) {
        match self
            .service
            .events(&self.project_id, self.feed.cursor.as_deref())
        {
            Ok(stream) => {
                self.feed.stream = Some(stream);
                self.feed.failures = 0;
            }
            Err(CliError::Refused(refusal))
                if refusal.status == 400 && self.feed.cursor.is_some() =>
            {
                self.feed.cursor = None;
                self.feed.reopen_at = Instant::now();
            }
            Err(_) => {
                self.feed.failures += 1;
                self.feed.reopen_at = Instant::now() + backoff(self.feed.failures);
            }
        }
    }
}

fn backoff(failures: u32) -> Duration {
    Duration::from_millis(250u64.saturating_mul(1 << failures.min(6))).min(MAX_REOPEN_WAIT)
}

/// The project's main conversation.
fn project_room(projection: &Value) -> Result<String, CliError> {
    projection["channels"]
        .as_array()
        .and_then(|channels| {
            channels
                .iter()
                .find(|channel| render::text(channel, "kind") == "projectRoom")
        })
        .and_then(|channel| channel["id"].as_str())
        .map(str::to_owned)
        .ok_or_else(|| CliError::Failed("This project has no Project Chat.".to_owned()))
}

fn print_entry(seen: &Seen) {
    if let Some(text) = render::chat_entry(&seen.entry) {
        render::out(&text);
    }
}

/// `orchestra chat <message>`: send, then print the Agent's reply as it is committed.
pub fn send(
    service: &Service,
    project: &Chosen,
    message: &str,
    wait: bool,
    as_json: bool,
) -> Result<(), CliError> {
    let mut chat = ProjectChat::open(service, &project.id)?;
    let message_id = chat.send(message)?;
    if !chat.active || !wait {
        if as_json {
            render::json(&json!({ "messageId": message_id, "active": chat.active, "entries": [] }));
        } else if chat.active {
            render::note("Sent.");
        } else {
            render::note("Sent. The project is paused, so the Agent reads it when you resume the project: `orchestra resume`.");
        }
        return Ok(());
    }
    let progress = !as_json && std::io::stderr().is_terminal();
    let mut turn = Turn::new(message_id.clone());
    let mut entries = Vec::new();
    loop {
        if chat.wait(FEED_WAIT) || chat.refresh_due(Some(&turn)) {
            let (seen, activity) = chat.refresh()?;
            for item in &seen {
                chat.observe(&mut turn, item);
                if chat.visible(item) {
                    if as_json {
                        entries.push(item.entry.clone());
                    } else {
                        print_entry(item);
                    }
                }
            }
            if progress {
                activity
                    .iter()
                    .for_each(|line| render::note(&format!("  · {line}")));
            }
        }
        match chat.outcome(&turn) {
            Some(Outcome::Replied) => break,
            Some(Outcome::Stopped(summary)) => {
                return Err(CliError::Failed(format!(
                    "The Agent stopped before replying: {summary}. Run `orchestra retry`, or send a follow-up."
                )));
            }
            None => still_waiting(&mut chat, &mut turn)?,
        }
        if !chat.active {
            render::note("The project was paused, so the Agent reads the message when you resume it: `orchestra resume`.");
            break;
        }
    }
    if as_json {
        render::json(
            &json!({ "messageId": message_id, "active": chat.active, "agent": chat.agent, "entries": entries }),
        );
    }
    Ok(())
}

/// After a minute without the Agent starting, check the project is still running and say the command is still waiting.
fn still_waiting(chat: &mut ProjectChat<'_>, turn: &mut Turn) -> Result<(), CliError> {
    if turn.told_waiting || turn.replied || turn.sent_at.elapsed() < STILL_WAITING {
        return Ok(());
    }
    turn.told_waiting = true;
    chat.active = chat.service.active(&chat.project_id)?;
    if chat.active {
        render::note("Still waiting for the Agent. The message is sent; Ctrl+C stops waiting.");
    }
    Ok(())
}

/// `orchestra chat`: send each line read, printing Project Chat as it changes. A terminal sends lines as they are typed; piped
/// input waits for each reply before sending the next line.
pub fn converse(service: &Service, project: &Chosen) -> Result<(), CliError> {
    let mut chat = ProjectChat::open(service, &project.id)?;
    let terminal = std::io::stdin().is_terminal();
    if terminal {
        render::note(&format!(
            "Chatting with the Agent in {}. Type a message and press Enter; end with Ctrl+D (Ctrl+Z, Enter on Windows).",
            project.label()
        ));
    }
    if !chat.active {
        render::note("The project is paused: the Agent reads messages after `orchestra resume`.");
    }
    let progress = std::io::stderr().is_terminal();
    let lines = input_lines();
    let mut turn: Option<Turn> = None;
    let mut ended = false;
    loop {
        let pending = chat.active
            && turn
                .as_ref()
                .is_some_and(|turn| chat.outcome(turn).is_none());
        if terminal || !pending {
            loop {
                match lines.try_recv() {
                    Ok(Some(line)) => {
                        let line = line.trim();
                        if line.is_empty() {
                            continue;
                        }
                        if matches!(line, "/exit" | "/quit") {
                            return Ok(());
                        }
                        turn = Some(Turn::new(chat.send(line)?));
                        if !terminal {
                            break;
                        }
                    }
                    Ok(None) | Err(TryRecvError::Disconnected) => {
                        ended = true;
                        break;
                    }
                    Err(TryRecvError::Empty) => break,
                }
            }
        }
        let pending = chat.active
            && turn
                .as_ref()
                .is_some_and(|turn| chat.outcome(turn).is_none());
        if ended && (terminal || !pending) {
            return Ok(());
        }
        if chat.wait(FEED_WAIT) || chat.refresh_due(turn.as_ref()) {
            let (seen, activity) = chat.refresh()?;
            for item in &seen {
                if let Some(turn) = turn.as_mut() {
                    chat.observe(turn, item);
                }
                if chat.visible(item) {
                    print_entry(item);
                }
            }
            if progress {
                activity
                    .iter()
                    .for_each(|line| render::note(&format!("  · {line}")));
            }
        }
        match turn.as_ref().and_then(|turn| chat.outcome(turn)) {
            Some(Outcome::Stopped(summary)) => {
                render::note(&format!("The Agent stopped before replying: {summary}. Run `orchestra retry`, or send a follow-up."));
                turn = None;
            }
            Some(Outcome::Replied) => turn = None,
            None => {
                if let Some(turn) = turn.as_mut() {
                    still_waiting(&mut chat, turn)?;
                }
            }
        }
    }
}

/// Lines from stdin on their own thread, so Project Chat keeps printing while the person types; `None` ends the input.
fn input_lines() -> Receiver<Option<String>> {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if sender.send(Some(line)).is_err() {
                return;
            }
        }
        let _ = sender.send(None);
    });
    receiver
}
