//! The commands (ADR-376 §3). Each reads what the service projects, or sends one of the human's own commands (ADR-171), and
//! shows the result; none decides anything for the Agent.

use std::io::{BufRead, IsTerminal, Write};

use orchestra_app_lib::terminal::orchestra_data_root;
use serde_json::{json, Value};

use crate::args::{Command, Invocation, USAGE};
use crate::chat;
use crate::error::CliError;
use crate::project::{self, Chosen};
use crate::render::{self, clean, clean_line, text, Team};
use crate::service::Service;

pub fn run(invocation: Invocation) -> Result<(), CliError> {
    let Invocation {
        command,
        project,
        json,
    } = invocation;
    match command {
        Command::Help => {
            render::out(USAGE);
            Ok(())
        }
        Command::Version => {
            render::out(&format!("orchestra {}", env!("CARGO_PKG_VERSION")));
            Ok(())
        }
        Command::Open => crate::open::run(json),
        Command::Projects => projects(json),
        Command::Use(name) => use_project(&name, json),
        command => {
            let service = Service::connect()?;
            let chosen = choose(&service, project.as_deref())?;
            match command {
                Command::Status => status(&service, &chosen, json),
                Command::Tasks { all } => tasks(&service, &chosen, all, json),
                Command::Task(key) => task(&service, &chosen, &key, json),
                Command::Agents => agents(&service, &chosen, json),
                Command::Messages { limit, all } => messages(&service, &chosen, limit, all, json),
                Command::Chat {
                    message: Some(message),
                    wait,
                } => chat::send(&service, &chosen, &message, wait, json),
                Command::Chat { message: None, .. } => chat::converse(&service, &chosen),
                Command::Resume => resume(&service, &chosen, json),
                Command::Retry => retry(&service, &chosen, json),
                Command::Reset { tasks, yes } => reset(&service, &chosen, &tasks, yes, json),
                Command::Stop(target) => stop(&service, &chosen, &target, json),
                Command::Help
                | Command::Version
                | Command::Open
                | Command::Projects
                | Command::Use(_) => Ok(()),
            }
        }
    }
}

fn choose(service: &Service, option: Option<&str>) -> Result<Chosen, CliError> {
    let projects = service.projects()?;
    let requested = project::requested(option);
    let remembered = project::remembered(orchestra_data_root().as_deref());
    project::choose(&projects, requested.as_deref(), remembered.as_deref())
}

fn projects(as_json: bool) -> Result<(), CliError> {
    let service = Service::connect()?;
    let projects = service.projects()?;
    let remembered = project::remembered(orchestra_data_root().as_deref())
        .filter(|id| projects.iter().any(|project| text(project, "id") == id));
    if as_json {
        render::json(&json!({ "projects": projects, "default": remembered }));
        return Ok(());
    }
    if projects.is_empty() {
        render::out("No projects yet. Create one in the Orchestra app.");
        return Ok(());
    }
    let rows: Vec<Vec<String>> = projects
        .iter()
        .map(|project| {
            let marker = if remembered.as_deref() == Some(text(project, "id")) {
                "*"
            } else {
                ""
            };
            vec![
                marker.to_owned(),
                clean_line(text(project, "name")),
                clean_line(text(project, "id")),
            ]
        })
        .collect();
    render::out(&render::table(&["", "NAME", "ID"], &rows));
    Ok(())
}

fn use_project(name: &str, as_json: bool) -> Result<(), CliError> {
    let service = Service::connect()?;
    let chosen = project::choose(&service.projects()?, Some(name), None)?;
    let data_root = orchestra_data_root().ok_or_else(|| {
        CliError::Failed("Orchestra's data folder is not known for this user.".to_owned())
    })?;
    project::remember(&data_root, &chosen.id)?;
    if as_json {
        render::json(&json!({ "project": { "id": chosen.id, "name": chosen.name } }));
    } else {
        render::out(&format!("Using {} by default.", chosen.label()));
    }
    Ok(())
}

/// The Tasks the bounded cockpit carries, open and closed (ADR-375).
fn tasks_of(projection: &Value) -> Vec<&Value> {
    projection["workHierarchy"]["items"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|item| text(item, "level") == "task")
                .collect()
        })
        .unwrap_or_default()
}

/// A Task by its key, ignoring case, or its ID.
fn find_task<'a>(projection: &'a Value, wanted: &str) -> Option<&'a Value> {
    tasks_of(projection)
        .into_iter()
        .find(|item| text(item, "key").eq_ignore_ascii_case(wanted) || text(item, "id") == wanted)
}

fn needs_you(item: &Value) -> Option<&'static str> {
    if item["signInRequired"] == true {
        Some("sign in under Settings → Agents, then choose Resume after sign-in in Work")
    } else if item["usageLimit"] == "provider" {
        Some("provider usage limit reached. Choose Recovery options in Work")
    } else if item["usageLimit"] == "task" {
        Some("Task token budget reached. Review Token usage in Work")
    } else if item["recovery"] == "needsYou" {
        Some("every recovery step is used up; decide in the app, or reset it")
    } else if item["takeover"].is_object() {
        Some("takeover requested. Review the request in Project Chat")
    } else {
        None
    }
}

/// The Task's state in the app's words, with what holds it.
fn state_of(item: &Value) -> String {
    let state = render::task_state(text(item, "state"));
    if needs_you(item).is_some() {
        return format!("{state}, needs you");
    }
    match text(&item["overlay"], "kind") {
        "" => state,
        "atRisk" => format!("{state}, at risk"),
        kind => format!("{state}, {kind}"),
    }
}

/// An agent ID as its team name: the Agent, or the subagent profile a spawned subagent came from.
fn agent_name(projection: &Value, agent_id: &str) -> String {
    let team = &projection["workspaceTeam"];
    let profile = agent_id
        .split_once(".sub-")
        .map_or(agent_id, |(profile, _)| profile);
    std::iter::once(&team["manager"])
        .chain(team["consultants"].as_array().into_iter().flatten())
        .find(|binding| text(binding, "id") == profile)
        .map(|binding| clean_line(text(binding, "name")))
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| clean_line(agent_id))
}

fn owner_of(projection: &Value, item: &Value) -> String {
    match item["assignedTo"]["id"].as_str() {
        Some(id) if text(&item["assignedTo"], "kind") == "human" => {
            format!("you ({})", clean_line(id))
        }
        Some(id) => agent_name(projection, id),
        None => "-".to_owned(),
    }
}

/// Only an immediate default for this exact approval takes it out of the human's inbox.
fn phase_reviews_needing_you(projection: &Value) -> usize {
    let plan = &projection["workHierarchy"]["plan"];
    let reviews = match plan["reviews"].as_array() {
        Some(reviews) => reviews.as_slice(),
        None if plan["review"].is_object() => std::slice::from_ref(&plan["review"]),
        None => return 0,
    };
    let Some(defaults) = projection["humanWaitDefaults"].as_array() else {
        return reviews.len();
    };
    reviews
        .iter()
        .filter(|review| {
            let id = text(review, "approvalId");
            id.is_empty()
                || !defaults.iter().any(|wait| {
                    wait["kind"] == "review" && wait["id"] == id && wait["immediate"] == true
                })
        })
        .count()
}

fn status(service: &Service, chosen: &Chosen, as_json: bool) -> Result<(), CliError> {
    let cockpit = service.cockpit(&chosen.id)?;
    let active = service.active(&chosen.id)?;
    let projection = &cockpit.projection;
    let open: Vec<&Value> = tasks_of(projection)
        .into_iter()
        .filter(|item| render::task_is_open(item))
        .collect();
    let stuck: Vec<&Value> = open
        .iter()
        .copied()
        .filter(|item| needs_you(item).is_some())
        .collect();
    let plan = &projection["workHierarchy"]["plan"];
    let questions = projection["agentQuestions"].as_array().map_or(0, Vec::len);
    let reviews = phase_reviews_needing_you(projection);
    let plan_change = plan["proposal"].is_object();
    let your_tasks = plan["yourTasks"].as_array().map_or(0, Vec::len);
    if as_json {
        render::json(&json!({
            "serviceVersion": service.service_version,
            "project": { "id": chosen.id, "name": chosen.name, "active": active },
            "agent": projection["managerCommunication"],
            "startupRecovery": projection["startupRecovery"],
            "openTasks": open.len(),
            "tasksNeedingYou": stuck.iter().map(|item| item["key"].clone()).collect::<Vec<_>>(),
            "questions": questions,
            "phaseReviews": reviews,
            "planChange": plan_change,
            "yourTasks": your_tasks,
        }));
        return Ok(());
    }
    render::out(&format!(
        "Orchestra {} is running.",
        clean_line(&service.service_version)
    ));
    render::out(&format!(
        "Project: {}, {}",
        chosen.label(),
        if active {
            "running"
        } else {
            "paused. Resume it with `orchestra resume`."
        }
    ));
    let agent = projection["agentActivity"]["agents"]
        .as_array()
        .and_then(|agents| {
            agents
                .iter()
                .find(|entry| text(entry, "responsibility") == "manager")
        });
    let communication = &projection["managerCommunication"];
    let state = match (text(communication, "state"), agent) {
        ("", Some(entry)) => render::agent_status(text(entry, "status")),
        _ => render::agent_state(communication),
    };
    let mut line = match agent.map(|entry| clean_line(text(&entry["agent"], "name"))) {
        Some(name) if !name.is_empty() => format!("Agent: {name}, {state}"),
        _ => format!("Agent: {state}"),
    };
    if let Some(retry_at) = communication["retryAt"].as_str() {
        line.push_str(&format!(
            ". Orchestra tries to start it again at {}",
            clean_line(retry_at)
        ));
    }
    render::out(&line);
    let startup = &projection["startupRecovery"];
    if startup.is_object() && text(startup, "status") != "ready" {
        render::out(&format!(
            "Starting up: {} of {} steps ({})",
            startup["completedSteps"],
            startup["totalSteps"],
            clean_line(text(startup, "status"))
        ));
    }
    let mut states: Vec<(String, usize)> = Vec::new();
    for item in &open {
        let state = render::task_state(text(item, "state"));
        match states.iter_mut().find(|(known, _)| *known == state) {
            Some((_, count)) => *count += 1,
            None => states.push((state, 1)),
        }
    }
    let breakdown: Vec<String> = states
        .iter()
        .map(|(state, count)| format!("{count} {state}"))
        .collect();
    render::out(&match breakdown.as_slice() {
        [] => "Tasks: none open".to_owned(),
        _ => format!("Tasks: {} open ({})", open.len(), breakdown.join(", ")),
    });
    let mut waiting = Vec::new();
    let mut count = |number: usize, one: &str, many: &str| match number {
        0 => {}
        1 => waiting.push(format!("1 {one}")),
        number => waiting.push(format!("{number} {many}")),
    };
    count(questions, "question", "questions");
    count(reviews, "phase review", "phase reviews");
    count(usize::from(plan_change), "plan change", "plan changes");
    count(your_tasks, "task of yours", "tasks of yours");
    count(stuck.len(), "stuck Task", "stuck Tasks");
    if !waiting.is_empty() {
        render::out(&format!(
            "Waiting on you: {}. Decide in the app.",
            waiting.join(", ")
        ));
    }
    for item in stuck {
        render::out(&format!(
            "  {} {}: {}",
            clean_line(text(item, "key")),
            render::shorten(&clean_line(text(item, "title")), 60),
            needs_you(item).unwrap_or_default()
        ));
    }
    Ok(())
}

fn tasks(service: &Service, chosen: &Chosen, all: bool, as_json: bool) -> Result<(), CliError> {
    let cockpit = service.cockpit(&chosen.id)?;
    let projection = &cockpit.projection;
    let items: Vec<&Value> = tasks_of(projection)
        .into_iter()
        .filter(|item| all || render::task_is_open(item))
        .collect();
    if as_json {
        render::json(
            &json!({ "tasks": items, "truncated": projection["workHierarchy"]["truncated"] }),
        );
        return Ok(());
    }
    if items.is_empty() {
        render::out(if all {
            "No Tasks yet."
        } else {
            "No open Tasks. `orchestra tasks --all` shows finished ones."
        });
        return Ok(());
    }
    let rows: Vec<Vec<String>> = items
        .iter()
        .map(|item| {
            vec![
                clean_line(text(item, "key")),
                state_of(item),
                owner_of(projection, item),
                render::shorten(&clean_line(text(item, "title")), 72),
            ]
        })
        .collect();
    render::out(&render::table(&["KEY", "STATE", "OWNER", "TITLE"], &rows));
    if projection["workHierarchy"]["truncated"] == true {
        render::note("The project view carries the newest Tasks; the app loads older ones.");
    }
    Ok(())
}

fn task(service: &Service, chosen: &Chosen, wanted: &str, as_json: bool) -> Result<(), CliError> {
    let cockpit = service.cockpit(&chosen.id)?;
    let projection = &cockpit.projection;
    let summary = find_task(projection, wanted).ok_or_else(|| {
        CliError::Usage(format!(
            "No Task “{}” in {}. `orchestra tasks --all` lists them.",
            clean_line(wanted),
            chosen.label()
        ))
    })?;
    let detail = service.task(&chosen.id, text(summary, "id"))?;
    if as_json {
        render::json(&detail);
        return Ok(());
    }
    let item = &detail["item"];
    let key_of = |id: &str| {
        find_task(projection, id)
            .map_or_else(|| clean_line(id), |item| clean_line(text(item, "key")))
    };
    render::out(&format!(
        "{}  {}",
        clean_line(text(item, "key")),
        clean_line(text(item, "title"))
    ));
    let kind = item["workKind"].as_str().unwrap_or(text(item, "kind"));
    render::out(&format!(
        "State: {}  Priority: {}  Kind: {}",
        state_of(item),
        clean_line(text(item, "priority")),
        clean_line(kind)
    ));
    let mut owner = format!("Owner: {}", owner_of(projection, item));
    if let Some(by) = item["assignedBy"]["id"].as_str() {
        owner.push_str(&format!(" (assigned by {})", agent_name(projection, by)));
    }
    render::out(&owner);
    if let Some(request) = item["request"]["title"].as_str() {
        render::out(&format!("Request: {}", clean_line(request)));
    }
    let dependencies: Vec<String> = item["dependencyWorkItemIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(key_of)
        .collect();
    if !dependencies.is_empty() {
        render::out(&format!("Starts after: {}", dependencies.join(", ")));
    }
    if let Some(reason) = needs_you(item) {
        render::out(&format!("Needs you: {reason}."));
    }
    if let Some(reason) = item["takeover"]["reason"].as_str() {
        render::out(&format!("The Agent's reason: {}", clean_line(reason)));
    }
    match (
        item["overlay"]["reason"].as_str(),
        item["waitReason"].as_str(),
    ) {
        (Some(reason), _) | (None, Some(reason)) if !reason.is_empty() => {
            render::out(&format!("Waiting: {}", clean_line(reason)))
        }
        _ => {}
    }
    let description = text(item, "description").trim();
    if !description.is_empty() {
        render::out("");
        render::out("Instructions:");
        for line in clean(description).lines() {
            render::out(&format!("  {line}"));
        }
    }
    let contract = &item["executionContract"];
    let criteria: Vec<&str> = contract["acceptanceCriteria"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !criteria.is_empty() {
        render::out("");
        render::out("Acceptance criteria:");
        for criterion in criteria {
            render::out(&format!("  - {}", clean_line(criterion)));
        }
    }
    if let Some(stop) = contract["stopCondition"]
        .as_str()
        .filter(|stop| !stop.is_empty())
    {
        render::out(&format!("Stop condition: {}", clean_line(stop)));
    }
    let checks: Vec<String> = item["checks"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|check| {
            let required = if check["required"] == true {
                ""
            } else {
                ", optional"
            };
            format!(
                "  {}: {}{required}",
                clean_line(text(check, "key")),
                clean_line(&text(check, "state").to_lowercase())
            )
        })
        .collect();
    if !checks.is_empty() {
        render::out("");
        render::out("Checks:");
        checks.iter().for_each(|check| render::out(check));
    }
    if let Some(submission) = item["submissions"]
        .as_array()
        .and_then(|submissions| submissions.last())
    {
        render::out("");
        render::out(&format!(
            "Latest submission: {}",
            clean_line(text(submission, "summary"))
        ));
    }
    if item["latestResolution"].is_object() {
        let resolution = &item["latestResolution"];
        render::out(&format!(
            "Resolution: {}: {}",
            clean_line(&text(resolution, "code").to_lowercase()),
            clean_line(text(resolution, "summary"))
        ));
    }
    Ok(())
}

fn agents(service: &Service, chosen: &Chosen, as_json: bool) -> Result<(), CliError> {
    let cockpit = service.cockpit(&chosen.id)?;
    let activity = &cockpit.projection["agentActivity"];
    if as_json {
        render::json(&json!({ "agents": activity["agents"] }));
        return Ok(());
    }
    let agents = activity["agents"].as_array().cloned().unwrap_or_default();
    if agents.is_empty() {
        render::out("No agents are set up for this project.");
        return Ok(());
    }
    for entry in &agents {
        let role = if text(entry, "responsibility") == "manager" {
            "Agent"
        } else {
            "subagent"
        };
        let mut line = format!(
            "{} ({role}): {}",
            clean_line(text(&entry["agent"], "name")),
            render::agent_status(text(entry, "status"))
        );
        if let Some(reason) = entry["reasonCode"].as_str() {
            line.push_str(&format!(" ({})", clean_line(reason)));
        }
        render::out(&line);
        for task in entry["tasks"].as_array().into_iter().flatten() {
            let mut row = format!(
                "  {}  {}  {}",
                clean_line(text(task, "key")),
                render::task_state(text(task, "state")),
                render::shorten(&clean_line(text(task, "title")), 60)
            );
            match (
                task["currentActivity"]["label"].as_str(),
                task["execution"].as_str(),
            ) {
                (Some(label), _) => {
                    row.push_str(&format!(" [{}]", render::shorten(&clean_line(label), 60)))
                }
                (None, Some(execution)) => row.push_str(&format!(" [{}]", clean_line(execution))),
                (None, None) => {}
            }
            if let Some(summary) = task["report"]["summary"].as_str() {
                row.push_str(&format!(
                    " {}: {}",
                    clean_line(text(&task["report"], "kind")),
                    render::shorten(&clean_line(summary), 80)
                ));
            }
            render::out(&row);
        }
    }
    Ok(())
}

fn messages(
    service: &Service,
    chosen: &Chosen,
    limit: u16,
    all: bool,
    as_json: bool,
) -> Result<(), CliError> {
    let cockpit = service.cockpit(&chosen.id)?;
    let channel = cockpit.projection["channels"]
        .as_array()
        .and_then(|channels| {
            channels
                .iter()
                .find(|channel| text(channel, "kind") == "projectRoom")
        })
        .and_then(|channel| channel["id"].as_str())
        .ok_or_else(|| CliError::Failed("This project has no Project Chat.".to_owned()))?;
    let team = Team::from_projection(&cockpit.projection);
    let page = service.history(&chosen.id, channel, limit)?;
    let entries: Vec<&Value> = page["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| all || team.shows(entry))
        .collect();
    if as_json {
        render::json(&json!({ "messages": entries, "history": page["history"] }));
        return Ok(());
    }
    if entries.is_empty() {
        render::out("No messages yet.");
    }
    for entry in entries {
        if let Some(text) = render::chat_entry(entry) {
            render::out(&text);
        }
    }
    Ok(())
}

fn resume(service: &Service, chosen: &Chosen, as_json: bool) -> Result<(), CliError> {
    let result = service.resume(&chosen.id)?;
    if as_json {
        render::json(&result);
    } else {
        render::out(&format!(
            "Resumed {}. The Agent reads what is waiting for it.",
            chosen.label()
        ));
    }
    Ok(())
}

fn retry(service: &Service, chosen: &Chosen, as_json: bool) -> Result<(), CliError> {
    let result = service.retry(&chosen.id)?;
    if text(&result, "status") == "failed" {
        let reason = result["reasonCode"]
            .as_str()
            .map(clean_line)
            .unwrap_or_else(|| "no reason given".to_owned());
        let diagnostic = result["diagnosticId"]
            .as_str()
            .map(|id| format!(" Diagnostic: {}.", clean_line(id)))
            .unwrap_or_default();
        return Err(CliError::Failed(format!(
            "The retry did not start the Agent ({reason}).{diagnostic}"
        )));
    }
    if as_json {
        render::json(&result);
        return Ok(());
    }
    render::out(match text(&result, "status") {
        "nothingToRetry" => "Nothing to retry: the Agent has no stopped turn.",
        _ => "Retried the Agent's stopped turn.",
    });
    Ok(())
}

fn reset(
    service: &Service,
    chosen: &Chosen,
    wanted: &[String],
    yes: bool,
    as_json: bool,
) -> Result<(), CliError> {
    let before = service.cockpit(&chosen.id)?;
    let mut ids: Vec<String> = Vec::new();
    let mut keys: Vec<String> = Vec::new();
    for task in wanted {
        let item = find_task(&before.projection, task).ok_or_else(|| {
            CliError::Usage(format!(
                "No Task “{}” in {}. `orchestra tasks --all` lists them.",
                clean_line(task),
                chosen.label()
            ))
        })?;
        let id = text(item, "id").to_owned();
        if !ids.contains(&id) {
            ids.push(id);
            keys.push(clean_line(text(item, "key")));
        }
    }
    let question = if ids.is_empty() {
        format!(
            "Reset and retry {}? Orchestra stops the Agent's turn, restarts every stuck Task as a fresh copy for a new subagent, and tells the Agent.",
            chosen.label()
        )
    } else {
        format!(
            "Reset and retry {}? Each restarts as a fresh copy for a new subagent, keeping its work, and the Agent is told.",
            keys.join(", ")
        )
    };
    if !yes && !confirm(&question)? {
        render::note("Nothing was reset.");
        return Ok(());
    }
    let result = service.reset(&chosen.id, &ids)?;
    let failed = result["failed"].as_array().cloned().unwrap_or_default();
    if as_json {
        render::json(&result);
    } else {
        let after = service.cockpit(&chosen.id).ok();
        let key_of = |id: &str| {
            after
                .as_ref()
                .and_then(|cockpit| find_task(&cockpit.projection, id))
                .or_else(|| find_task(&before.projection, id))
                .map_or_else(|| clean_line(id), |item| clean_line(text(item, "key")))
        };
        let restarted = result["restarted"].as_array().cloned().unwrap_or_default();
        if restarted.is_empty() && failed.is_empty() {
            render::out("No Task was stuck, so none restarted.");
        }
        for entry in &restarted {
            render::out(&format!(
                "Restarted {} as {}.",
                key_of(text(entry, "workItemId")),
                key_of(text(entry, "replacementId"))
            ));
        }
        for entry in &failed {
            render::out(&format!(
                "Could not restart {} ({}).",
                key_of(text(entry, "workItemId")),
                clean_line(text(entry, "reasonCode"))
            ));
        }
        if result["interruptedAgentTurns"]
            .as_u64()
            .is_some_and(|turns| turns > 0)
        {
            render::out("Stopped the Agent's turn.");
        }
        if result["agentRecovery"] == true {
            render::out("Restarted the Agent's side too.");
        }
        if result["messageId"].is_string() {
            render::out("Orchestra told the Agent in Project Chat.");
        }
    }
    if failed.is_empty() {
        Ok(())
    } else {
        Err(CliError::Exit(1))
    }
}

/// Ask on the terminal; without one, refuse rather than guess, so a script never resets work by accident.
fn confirm(question: &str) -> Result<bool, CliError> {
    if !std::io::stdin().is_terminal() {
        return Err(CliError::Usage(
            "reset asks before it restarts work; add --yes to reset without asking".to_owned(),
        ));
    }
    let mut stderr = std::io::stderr().lock();
    let _ = write!(stderr, "{question} [y/N] ");
    let _ = stderr.flush();
    let mut answer = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut answer)
        .map_err(|_| CliError::Failed("Could not read the answer.".to_owned()))?;
    Ok(matches!(answer.trim().to_lowercase().as_str(), "y" | "yes"))
}

fn stop(service: &Service, chosen: &Chosen, target: &str, as_json: bool) -> Result<(), CliError> {
    let cockpit = service.cockpit(&chosen.id)?;
    let projection = &cockpit.projection;
    let agents = projection["agentActivity"]["agents"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let (who, agent_id, attempt_id) = if let Some(item) = find_task(projection, target) {
        let key = clean_line(text(item, "key"));
        let control = agents
            .iter()
            .flat_map(|entry| entry["tasks"].as_array().cloned().unwrap_or_default())
            .find(|task| text(task, "id") == text(item, "id") && task["control"].is_object())
            .map(|task| task["control"].clone())
            .ok_or_else(|| CliError::Failed(format!("{key} has no running turn to stop.")))?;
        (
            key,
            text(&control, "agentId").to_owned(),
            text(&control, "agentAttemptId").to_owned(),
        )
    } else {
        let wanted = target.to_lowercase();
        let entry = agents
            .iter()
            .find(|entry| {
                (wanted == "agent" && text(entry, "responsibility") == "manager")
                    || text(&entry["agent"], "id") == target
                    || text(&entry["agent"], "name").to_lowercase() == wanted
            })
            .ok_or_else(|| {
                CliError::Usage(format!(
                    "No Task or agent “{}”. Name a Task key, an agent's name, or `agent` for the Agent.",
                    clean_line(target)
                ))
            })?;
        let name = clean_line(text(&entry["agent"], "name"));
        let control = &entry["control"];
        if !control.is_object() {
            return Err(CliError::Failed(format!(
                "{name} has no running turn to stop."
            )));
        }
        let agent_id = control["agentId"]
            .as_str()
            .unwrap_or(text(&entry["agent"], "id"))
            .to_owned();
        (name, agent_id, text(control, "agentAttemptId").to_owned())
    };
    if agent_id.is_empty() || attempt_id.is_empty() {
        return Err(CliError::Failed(format!(
            "{who} has no running turn to stop."
        )));
    }
    let result = service.interrupt(&chosen.id, &agent_id, &attempt_id)?;
    if as_json {
        render::json(&result);
    } else {
        render::out(&format!(
            "Asked {who} to stop. Its Task stays as it is; the Agent decides what comes next."
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projection() -> Value {
        json!({
            "workspaceTeam": { "manager": { "id": "lead", "name": "Mischief Manager" }, "consultants": [{ "id": "coder", "name": "Coder" }] },
            "workHierarchy": { "items": [
                { "id": "w1", "key": "EMB-1", "level": "task", "state": "IN_PROGRESS", "title": "Build", "assignedTo": { "kind": "agent", "id": "coder.sub-1a2b" } },
                { "id": "w2", "key": "EMB-2", "level": "task", "state": "READY", "title": "Test", "assignedTo": null, "overlay": { "kind": "atRisk", "reason": "slow" } },
                { "id": "w3", "key": "EMB-3", "level": "task", "state": "IN_PROGRESS", "title": "Stuck", "recovery": "needsYou", "assignedTo": { "kind": "agent", "id": "lead" } },
                { "id": "w4", "key": "EMB-4", "level": "task", "state": "CLOSED", "title": "Done" },
                { "id": "f1", "key": "EMB-F", "level": "feature", "state": "READY", "title": "Legacy" }
            ] }
        })
    }

    #[test]
    fn status_counts_only_phase_reviews_that_need_a_decision() {
        let mut view = projection();
        let routine = json!({ "approvalId": "routine" });
        let manual = json!({ "approvalId": "manual" });
        view["workHierarchy"]["plan"] = json!({ "review": routine });
        assert_eq!(phase_reviews_needing_you(&view), 1);

        view["humanWaitDefaults"] = json!([
            { "kind": "review", "id": "routine", "immediate": true },
            { "kind": "review", "id": "manual" },
            { "kind": "takeover", "id": "manual", "immediate": true }
        ]);
        assert_eq!(phase_reviews_needing_you(&view), 0);
        view["workHierarchy"]["plan"]["reviews"] = json!([routine, manual]);
        assert_eq!(phase_reviews_needing_you(&view), 1);
        view["humanWaitDefaults"][0]["immediate"] = json!(false);
        assert_eq!(phase_reviews_needing_you(&view), 2);
        view["workHierarchy"]["plan"]["reviews"] = json!([]);
        assert_eq!(phase_reviews_needing_you(&view), 0);
    }

    #[test]
    fn usage_decisions_explain_the_limit_instead_of_suggesting_a_reset() {
        let login = json!({ "signInRequired": true, "recovery": "needsYou" });
        assert!(needs_you(&login).unwrap().contains("Resume after sign-in"));
        for (limit, action) in [("provider", "Recovery options"), ("task", "Token usage")] {
            let item = json!({ "usageLimit": limit, "recovery": "needsYou" });
            assert!(needs_you(&item).unwrap().contains(action));
        }
    }

    #[test]
    fn tasks_are_found_by_key_or_id() {
        let projection = projection();
        assert_eq!(tasks_of(&projection).len(), 4);
        assert_eq!(text(find_task(&projection, "emb-2").unwrap(), "id"), "w2");
        assert_eq!(text(find_task(&projection, "w3").unwrap(), "key"), "EMB-3");
        assert!(find_task(&projection, "EMB-F").is_none());
    }

    #[test]
    fn states_and_owners_read_like_the_app() {
        let projection = projection();
        let task = |key: &str| find_task(&projection, key).unwrap();
        assert_eq!(state_of(task("EMB-1")), "working");
        assert_eq!(state_of(task("EMB-2")), "ready, at risk");
        assert_eq!(state_of(task("EMB-3")), "working, needs you");
        assert_eq!(state_of(task("EMB-4")), "done");
        assert_eq!(owner_of(&projection, task("EMB-1")), "Coder");
        assert_eq!(owner_of(&projection, task("EMB-2")), "-");
        assert_eq!(owner_of(&projection, task("EMB-3")), "Mischief Manager");
        assert_eq!(agent_name(&projection, "stranger"), "stranger");
    }
}
