//! Readable output: plain text without colour, every service string cleaned of terminal control characters, and the same
//! outcome conversation the app's Project Chat shows (ADR-282). `--json` prints the service's own JSON instead.

use std::borrow::Cow;
use std::io::Write;

use serde_json::Value;

/// Write one line to stdout; a closed pipe ends the command quietly, as for any terminal tool.
pub fn out(text: &str) {
    let mut stdout = std::io::stdout().lock();
    if writeln!(stdout, "{text}")
        .and_then(|()| stdout.flush())
        .is_err()
    {
        std::process::exit(0);
    }
}

/// Write one line to stderr: progress and notes stay out of what a pipe receives.
pub fn note(text: &str) {
    let _ = writeln!(std::io::stderr().lock(), "{text}");
}

pub fn json(value: &Value) {
    out(&serde_json::to_string_pretty(value).unwrap_or_else(|_| "null".to_owned()));
}

/// Replace terminal control characters (escape sequences, C1 controls) and bidirectional overrides with `?`, keeping newlines
/// and tabs and dropping carriage returns. Model and tool output reaches the terminal only through this.
pub fn clean(text: &str) -> Cow<'_, str> {
    if !text
        .chars()
        .any(|character| character == '\r' || is_unsafe(character))
    {
        return Cow::Borrowed(text);
    }
    Cow::Owned(
        text.chars()
            .filter(|character| *character != '\r')
            .map(|character| if is_unsafe(character) { '?' } else { character })
            .collect(),
    )
}

/// `clean`, on one line.
pub fn clean_line(text: &str) -> String {
    clean(text).replace(['\n', '\t'], " ")
}

fn is_unsafe(character: char) -> bool {
    (character.is_control() && character != '\n' && character != '\t' && character != '\r')
        || matches!(character, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200E}' | '\u{200F}' | '\u{061C}')
}

/// A string field, or empty.
pub fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

/// Shorten to `limit` characters with an ellipsis.
pub fn shorten(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    let mut shortened: String = text.chars().take(limit.saturating_sub(1)).collect();
    shortened.push('…');
    shortened
}

/// Columns padded to their widest cell; the last column is never padded.
pub fn table(header: &[&str], rows: &[Vec<String>]) -> String {
    let mut widths: Vec<usize> = header.iter().map(|cell| cell.chars().count()).collect();
    for row in rows {
        for (index, cell) in row.iter().enumerate() {
            if let Some(width) = widths.get_mut(index) {
                *width = (*width).max(cell.chars().count());
            }
        }
    }
    let line = |cells: Vec<&str>| {
        let last = cells.len().saturating_sub(1);
        let mut text = String::new();
        for (index, cell) in cells.into_iter().enumerate() {
            text.push_str(cell);
            if index < last {
                let pad = widths[index].saturating_sub(cell.chars().count()) + 2;
                text.push_str(&" ".repeat(pad));
            }
        }
        text.trim_end().to_owned()
    };
    let mut lines = vec![line(header.to_vec())];
    lines.extend(
        rows.iter()
            .map(|row| line(row.iter().map(String::as_str).collect())),
    );
    lines.join("\n")
}

/// The Work view's lifecycle in the app's words; a state this command does not know is shown as sent, cleaned.
pub fn task_state(state: &str) -> String {
    match state {
        "BACKLOG" => "backlog",
        "READY" => "ready",
        "CLAIMED" => "starting",
        "IN_PROGRESS" => "working",
        "VERIFYING" => "checking",
        "RESOLVED" => "submitted",
        "CLOSED" => "done",
        "CANCELLED" => "cancelled",
        other => return clean_line(other),
    }
    .to_owned()
}

/// True for a Task that is still open.
pub fn task_is_open(item: &Value) -> bool {
    !matches!(text(item, "state"), "CLOSED" | "CANCELLED")
}

pub fn agent_status(status: &str) -> String {
    match status {
        "awaitingReview" => "awaiting review".to_owned(),
        "attention" => "needs attention".to_owned(),
        other => clean_line(other),
    }
}

/// The Agent's communication state, with its reason when it failed.
pub fn agent_state(communication: &Value) -> String {
    match (
        text(communication, "state"),
        communication["reasonCode"].as_str(),
    ) {
        ("", _) => "unknown".to_owned(),
        ("failed", Some(reason)) => format!("failed ({})", clean_line(reason)),
        (state, _) => clean_line(state),
    }
}

/// One Project Chat entry as transcript text: messages by speaker, errors and finals marked; other entries are left out.
pub fn chat_entry(entry: &Value) -> Option<String> {
    match text(entry, "kind") {
        "message" => {
            let author = &entry["author"];
            let name = if text(author, "kind") == "human" {
                "You".to_owned()
            } else {
                match clean_line(text(author, "displayName")) {
                    name if name.is_empty() => "Agent".to_owned(),
                    name => name,
                }
            };
            Some(speaker(&name, &clean(text(entry, "body"))))
        }
        "error" => Some(format!(
            "! {} ({})",
            clean_line(text(entry, "summary")),
            clean_line(text(entry, "stableCode"))
        )),
        "final" => Some(format!("* {}", clean_line(text(entry, "summary")))),
        _ => None,
    }
}

/// `Name: first line`, with the following lines indented.
fn speaker(name: &str, body: &str) -> String {
    let mut lines = body.trim_end().lines();
    let mut text = format!("{name}: {}", lines.next().unwrap_or(""));
    for line in lines {
        text.push('\n');
        if !line.is_empty() {
            text.push_str("  ");
            text.push_str(line);
        }
    }
    text
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Member {
    Agent,
    Subagent,
}

/// The project's team, for the outcome conversation: the Agent talks with the human; subagent traffic stays in the dashboard.
#[derive(Debug, Default)]
pub struct Team {
    agent: Option<(String, String)>,
    subagents: Vec<(String, String)>,
}

impl Team {
    pub fn from_projection(projection: &Value) -> Self {
        let team = &projection["workspaceTeam"];
        let member = |binding: &Value| {
            binding["id"]
                .as_str()
                .map(|id| (id.to_owned(), text(binding, "name").to_lowercase()))
        };
        Self {
            agent: member(&team["manager"]),
            subagents: team["consultants"]
                .as_array()
                .map(|bindings| bindings.iter().filter_map(member).collect())
                .unwrap_or_default(),
        }
    }

    pub fn agent_id(&self) -> Option<&str> {
        self.agent.as_ref().map(|(id, _)| id.as_str())
    }

    /// True for a message the Agent wrote, shown or not.
    pub fn is_agent(&self, entry: &Value) -> bool {
        text(entry, "kind") == "message"
            && text(&entry["author"], "kind") == "agent"
            && (self.agent_id().is_some()
                && entry["author"]["attribution"]["logicalAgentId"].as_str() == self.agent_id()
                || self.member(entry) == Some(Member::Agent))
    }

    /// The app's `isOutcomeConversationEntry`: true for what the default Project Chat shows.
    pub fn shows(&self, entry: &Value) -> bool {
        if text(entry, "kind") != "message" || text(&entry["author"], "kind") != "agent" {
            return true;
        }
        if entry["taskUpdate"].is_object() {
            return text(&entry["taskUpdate"], "audience") == "human";
        }
        let author_id = entry["author"]["attribution"]["logicalAgentId"].as_str();
        let member = self.member(entry);
        if let Some(agent_id) = self.agent_id() {
            if author_id == Some(agent_id) || member == Some(Member::Agent) {
                let addresses_others = entry["addressedAgentIds"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|id| id.as_str() != Some(agent_id)));
                return entry["humanCommandReceipt"].is_object() || !addresses_others;
            }
        }
        !(author_id.is_some_and(|id| id.contains(".sub-")) || member.is_some())
    }

    /// The app's `workspaceAgentForMessage`, without its legacy role keywords.
    fn member(&self, entry: &Value) -> Option<Member> {
        let attribution = &entry["author"]["attribution"];
        let author_id = attribution["logicalAgentId"].as_str();
        let name = text(&entry["author"], "displayName").to_lowercase();
        let role = text(attribution, "logicalRole").to_lowercase();
        let is_agent = |(id, agent_name): &(String, String)| {
            Some(id.as_str()) == author_id || *agent_name == name
        };
        if self.agent.as_ref().is_some_and(is_agent) {
            return Some(Member::Agent);
        }
        if self.subagents.iter().any(is_agent) {
            return Some(Member::Subagent);
        }
        if author_id == Some("agent:project-lead")
            || role.contains("project-lead")
            || role.contains("project lead")
        {
            return self.agent.as_ref().map(|_| Member::Agent);
        }
        if author_id.is_some_and(|id| id.starts_with("agent:orchestra"))
            || role.contains("orchestra guide")
        {
            return None;
        }
        let profile = author_id.map(|id| id.split_once(".sub-").map_or(id, |(profile, _)| profile));
        if self
            .subagents
            .iter()
            .any(|(id, _)| Some(id.as_str()) == profile)
            || self.subagents.len() == 1
        {
            return Some(Member::Subagent);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn terminal_controls_are_cleaned() {
        assert_eq!(clean("plain\ttext\nline"), "plain\ttext\nline");
        assert_eq!(clean("red \u{1b}[31mX\u{1b}[0m"), "red ?[31mX?[0m");
        assert_eq!(clean("crlf\r\nline"), "crlf\nline");
        assert_eq!(clean("\u{9b}31m \u{202E}evil"), "?31m ?evil");
        assert_eq!(clean_line("two\nlines"), "two lines");
        assert_eq!(task_state("IN_PROGRESS"), "working");
        assert_eq!(task_state("NEW\u{1b}[2J"), "NEW?[2J");
        assert_eq!(agent_status("awaitingReview"), "awaiting review");
        assert_eq!(agent_status("odd\u{7}"), "odd?");
        assert_eq!(
            agent_state(
                &serde_json::json!({ "state": "failed", "reasonCode": "AGENT_START_FAILED" })
            ),
            "failed (AGENT_START_FAILED)"
        );
        assert_eq!(agent_state(&Value::Null), "unknown");
    }

    #[test]
    fn tables_pad_all_but_the_last_column() {
        let rows = vec![vec![
            "EMB-1".to_owned(),
            "working".to_owned(),
            "Build it".to_owned(),
        ]];
        assert_eq!(
            table(&["KEY", "STATE", "TITLE"], &rows),
            "KEY    STATE    TITLE\nEMB-1  working  Build it"
        );
    }

    #[test]
    fn transcript_entries_name_their_speaker() {
        let agent = json!({ "kind": "message", "author": { "kind": "agent", "displayName": "Mischief Manager" }, "body": "On it.\n\nTwo Tasks." });
        assert_eq!(
            chat_entry(&agent).unwrap(),
            "Mischief Manager: On it.\n\n  Two Tasks."
        );
        let human = json!({ "kind": "message", "author": { "kind": "human", "displayName": "Ann" }, "body": "Go" });
        assert_eq!(chat_entry(&human).unwrap(), "You: Go");
        let error =
            json!({ "kind": "error", "stableCode": "AGENT_TURN_FAILED", "summary": "Stopped." });
        assert_eq!(
            chat_entry(&error).unwrap(),
            "! Stopped. (AGENT_TURN_FAILED)"
        );
        assert_eq!(chat_entry(&json!({ "kind": "toolGroup" })), None);
        assert_eq!(shorten("abcdef", 4), "abc…");
    }

    #[test]
    fn outcome_conversation_matches_the_app() {
        let team = Team::from_projection(&json!({ "workspaceTeam": {
            "manager": { "id": "lead", "name": "Mischief Manager" },
            "consultants": [{ "id": "coder", "name": "Coder" }, { "id": "tester", "name": "Tester" }],
        } }));
        let agent = |extra: Value| {
            let mut entry = json!({ "kind": "message", "author": { "kind": "agent", "displayName": "Mischief Manager",
                "attribution": { "logicalAgentId": "lead", "logicalRole": "manager" } }, "body": "x" });
            for (key, value) in extra.as_object().unwrap() {
                entry[key] = value.clone();
            }
            entry
        };
        assert!(team.shows(&agent(json!({}))));
        assert!(!team.shows(&agent(json!({ "addressedAgentIds": ["coder.sub-1a2b"] }))));
        assert!(team.shows(&agent(json!({ "addressedAgentIds": ["coder.sub-1a2b"], "humanCommandReceipt": { "status": "committed" } }))));
        let subagent = json!({ "kind": "message", "author": { "kind": "agent", "displayName": "Coder",
            "attribution": { "logicalAgentId": "coder.sub-1a2b", "logicalRole": "consultant" } }, "body": "done" });
        assert!(!team.shows(&subagent));
        let mut for_human = subagent.clone();
        for_human["taskUpdate"] =
            json!({ "audience": "human", "kind": "question", "workItemId": "w", "summary": "?" });
        assert!(team.shows(&for_human));
        assert!(team.shows(&json!({ "kind": "message", "author": { "kind": "human", "displayName": "You" }, "body": "hi" })));
        assert!(team.shows(&json!({ "kind": "error", "stableCode": "X", "summary": "y" })));
    }
}
