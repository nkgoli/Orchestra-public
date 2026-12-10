//! The command line: options anywhere, then a command and its arguments (ADR-376 §3).

use std::ffi::OsString;

use crate::error::CliError;

pub const DEFAULT_MESSAGES: u16 = 20;
pub const MAX_MESSAGES: u16 = 200;
/// The service's own bound on one Reset and retry (ADR-373).
pub const MAX_RESET_TASKS: usize = 32;
/// The service's bound on one Project Chat message.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

pub const USAGE: &str = "\
orchestra: follow and steer Orchestra from a terminal, through the running app.

Usage: orchestra [--project <name>] [--json] <command> [arguments]

Status
  status                  The project, its Agent and what waits on you
  projects                Projects in Orchestra (* marks the default)
  tasks [--all]           Open Tasks; --all adds finished ones
  task <key>              One Task's details
  agents                  The Agent and the subagents, with their Tasks
  messages [-n N] [--all] Recent Project Chat (default 20, at most 200);
                          --all adds the team's own traffic

Chat
  chat <message>          Send a message to the Agent and print its reply
  chat                    Chat line by line until end of input
      --no-wait           Return once the message is sent

Recovery
  resume                  Resume a paused project, as the app's Resume does
  retry                   Retry the Agent's stopped turn
  reset [<task>...] [-y]  Reset and retry stuck work: the project, or up to 32
                          Tasks; asks first unless --yes
  stop <task|agent>       Stop a running turn, as the app's Stop does

More
  use <project>           Make a project the default for later commands
  open                    Start Orchestra and wait until it is ready
  help                    This text

Options
  -p, --project <name>    The project, by name, ID or a unique beginning of
                          either; also ORCHESTRA_PROJECT
      --json              Print JSON for scripts
  -h, --help              This text
  -V, --version           The command's version

Exit codes: 0 done, 1 refused or failed, 2 usage, 3 Orchestra is not running.";

/// A parsed command line.
#[derive(Debug, PartialEq, Eq)]
pub struct Invocation {
    pub command: Command,
    pub project: Option<String>,
    pub json: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Help,
    Version,
    Status,
    Projects,
    Use(String),
    Tasks { all: bool },
    Task(String),
    Agents,
    Messages { limit: u16, all: bool },
    Chat { message: Option<String>, wait: bool },
    Resume,
    Retry,
    Reset { tasks: Vec<String>, yes: bool },
    Stop(String),
    Open,
}

#[derive(Debug, Default)]
struct Options {
    json: bool,
    project: Option<String>,
    all: bool,
    limit: Option<u16>,
    no_wait: bool,
    yes: bool,
    help: bool,
    version: bool,
}

pub fn parse(arguments: impl IntoIterator<Item = OsString>) -> Result<Invocation, CliError> {
    let mut options = Options::default();
    let mut words = Vec::new();
    let mut arguments = arguments.into_iter();
    let mut words_only = false;
    while let Some(argument) = arguments.next() {
        let argument = argument
            .into_string()
            .map_err(|_| usage("arguments must be valid text"))?;
        if words_only || argument == "-" || !argument.starts_with('-') {
            words.push(argument);
            continue;
        }
        let (name, inline) = match argument.split_once('=') {
            Some((name, value)) if name.starts_with("--") => {
                (name.to_owned(), Some(value.to_owned()))
            }
            _ => (argument, None),
        };
        let mut value = || match &inline {
            Some(value) => Ok(value.clone()),
            None => arguments
                .next()
                .and_then(|value| value.into_string().ok())
                .ok_or_else(|| usage(&format!("{name} needs a value"))),
        };
        match name.as_str() {
            "--" => words_only = true,
            "-p" | "--project" => options.project = Some(value()?),
            "-n" | "--limit" => options.limit = Some(parse_limit(&value()?)?),
            flag if inline.is_some() => return Err(usage(&format!("{flag} takes no value"))),
            "--json" => options.json = true,
            "-a" | "--all" => options.all = true,
            "--no-wait" => options.no_wait = true,
            "-y" | "--yes" => options.yes = true,
            "-h" | "--help" => options.help = true,
            "-V" | "--version" => options.version = true,
            other => return Err(usage(&format!("unknown option {other}"))),
        }
    }
    let command = if options.help {
        Command::Help
    } else if options.version && words.is_empty() {
        Command::Version
    } else if words.is_empty() {
        Command::Help
    } else {
        command(words.remove(0), words, &options)?
    };
    allowed(&command, &options)?;
    Ok(Invocation {
        command,
        project: options.project.filter(|project| !project.trim().is_empty()),
        json: options.json,
    })
}

fn command(name: String, words: Vec<String>, options: &Options) -> Result<Command, CliError> {
    let only = |shape: &str| match words.as_slice() {
        [word] if !word.trim().is_empty() => Ok(word.clone()),
        _ => Err(usage(&format!("usage: orchestra {shape}"))),
    };
    let none = |command: Command| {
        if words.is_empty() {
            Ok(command)
        } else {
            Err(usage(&format!("`{name}` takes no arguments")))
        }
    };
    match name.as_str() {
        "help" => Ok(Command::Help),
        "version" => none(Command::Version),
        "status" => none(Command::Status),
        "projects" => none(Command::Projects),
        "use" => only("use <project>").map(Command::Use),
        "tasks" => none(Command::Tasks { all: options.all }),
        "task" => only("task <key>").map(Command::Task),
        "agents" => none(Command::Agents),
        "messages" => none(Command::Messages {
            limit: options.limit.unwrap_or(DEFAULT_MESSAGES),
            all: options.all,
        }),
        "chat" => {
            let message = (!words.is_empty()).then(|| words.join(" "));
            if message
                .as_deref()
                .is_some_and(|text| text.trim().is_empty())
            {
                return Err(usage("the message is empty"));
            }
            if message
                .as_ref()
                .is_some_and(|text| text.len() > MAX_MESSAGE_BYTES)
            {
                return Err(usage("the message is longer than 64 KiB"));
            }
            Ok(Command::Chat {
                message,
                wait: !options.no_wait,
            })
        }
        "resume" => none(Command::Resume),
        "retry" => none(Command::Retry),
        "reset" => {
            if words.len() > MAX_RESET_TASKS {
                return Err(usage(&format!(
                    "reset takes at most {MAX_RESET_TASKS} Tasks"
                )));
            }
            Ok(Command::Reset {
                tasks: words,
                yes: options.yes,
            })
        }
        "stop" => only("stop <task|agent>").map(Command::Stop),
        "open" => none(Command::Open),
        other => Err(usage(&format!("unknown command `{other}`"))),
    }
}

/// Options that belong to other commands are a usage mistake, not something to ignore.
fn allowed(command: &Command, options: &Options) -> Result<(), CliError> {
    let name = match command {
        Command::Help => return Ok(()),
        Command::Version => "version",
        Command::Status => "status",
        Command::Projects => "projects",
        Command::Use(_) => "use",
        Command::Tasks { .. } => "tasks",
        Command::Task(_) => "task",
        Command::Agents => "agents",
        Command::Messages { .. } => "messages",
        Command::Chat { .. } => "chat",
        Command::Resume => "resume",
        Command::Retry => "retry",
        Command::Reset { .. } => "reset",
        Command::Stop(_) => "stop",
        Command::Open => "open",
    };
    let refuse = |option: &str| Err(usage(&format!("{option} does not apply to `{name}`")));
    if options.all && !matches!(command, Command::Tasks { .. } | Command::Messages { .. }) {
        return refuse("--all");
    }
    if options.limit.is_some() && !matches!(command, Command::Messages { .. }) {
        return refuse("--limit");
    }
    if options.no_wait
        && !matches!(
            command,
            Command::Chat {
                message: Some(_),
                ..
            }
        )
    {
        return refuse("--no-wait");
    }
    if options.yes && !matches!(command, Command::Reset { .. }) {
        return refuse("--yes");
    }
    if options.project.is_some()
        && matches!(
            command,
            Command::Version | Command::Projects | Command::Use(_) | Command::Open
        )
    {
        return refuse("--project");
    }
    if options.json
        && matches!(
            command,
            Command::Version | Command::Chat { message: None, .. }
        )
    {
        return refuse("--json");
    }
    Ok(())
}

fn parse_limit(value: &str) -> Result<u16, CliError> {
    value
        .parse::<u16>()
        .ok()
        .filter(|limit| (1..=MAX_MESSAGES).contains(limit))
        .ok_or_else(|| usage(&format!("--limit takes 1 to {MAX_MESSAGES}")))
}

fn usage(message: &str) -> CliError {
    CliError::Usage(message.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_words(words: &[&str]) -> Result<Invocation, CliError> {
        parse(words.iter().map(OsString::from))
    }

    fn command_of(words: &[&str]) -> Command {
        parse_words(words).unwrap().command
    }

    fn usage_error(words: &[&str]) -> String {
        match parse_words(words) {
            Err(CliError::Usage(message)) => message,
            other => panic!("expected a usage error for {words:?}, got {other:?}"),
        }
    }

    #[test]
    fn commands_and_their_arguments_parse() {
        assert_eq!(command_of(&[]), Command::Help);
        assert_eq!(command_of(&["--version"]), Command::Version);
        assert_eq!(command_of(&["status"]), Command::Status);
        assert_eq!(
            command_of(&["tasks", "--all"]),
            Command::Tasks { all: true }
        );
        assert_eq!(
            command_of(&["task", "EMB-3"]),
            Command::Task("EMB-3".into())
        );
        assert_eq!(
            command_of(&["messages", "-n", "5"]),
            Command::Messages {
                limit: 5,
                all: false
            }
        );
        assert_eq!(
            command_of(&["messages", "--limit=200", "--all"]),
            Command::Messages {
                limit: 200,
                all: true
            }
        );
        assert_eq!(
            command_of(&["messages"]),
            Command::Messages {
                limit: DEFAULT_MESSAGES,
                all: false
            }
        );
        assert_eq!(
            command_of(&["reset"]),
            Command::Reset {
                tasks: vec![],
                yes: false
            }
        );
        assert_eq!(
            command_of(&["reset", "EMB-1", "EMB-2", "-y"]),
            Command::Reset {
                tasks: vec!["EMB-1".into(), "EMB-2".into()],
                yes: true
            }
        );
        assert_eq!(
            command_of(&["stop", "agent"]),
            Command::Stop("agent".into())
        );
        assert_eq!(
            command_of(&["use", "Emberfall"]),
            Command::Use("Emberfall".into())
        );
        assert_eq!(command_of(&["help", "chat"]), Command::Help);
        assert_eq!(command_of(&["status", "--help"]), Command::Help);
    }

    #[test]
    fn chat_joins_its_words_and_keeps_text_after_double_dash() {
        assert_eq!(
            command_of(&["chat", "build", "a", "game"]),
            Command::Chat {
                message: Some("build a game".into()),
                wait: true
            }
        );
        assert_eq!(
            command_of(&["chat", "--no-wait", "hi"]),
            Command::Chat {
                message: Some("hi".into()),
                wait: false
            }
        );
        assert_eq!(
            command_of(&["chat", "--", "--json", "is", "text"]),
            Command::Chat {
                message: Some("--json is text".into()),
                wait: true
            }
        );
        assert_eq!(
            command_of(&["chat"]),
            Command::Chat {
                message: None,
                wait: true
            }
        );
    }

    #[test]
    fn global_options_go_anywhere() {
        let invocation = parse_words(&["tasks", "--json", "-p", "Ember"]).unwrap();
        assert_eq!(
            (invocation.json, invocation.project.as_deref()),
            (true, Some("Ember"))
        );
        let invocation = parse_words(&["--project=Notes", "status"]).unwrap();
        assert_eq!(invocation.project.as_deref(), Some("Notes"));
    }

    #[test]
    fn mistakes_are_usage_errors() {
        assert_eq!(usage_error(&["frobnicate"]), "unknown command `frobnicate`");
        assert_eq!(usage_error(&["status", "--frob"]), "unknown option --frob");
        assert_eq!(
            usage_error(&["status", "extra"]),
            "`status` takes no arguments"
        );
        assert_eq!(usage_error(&["task"]), "usage: orchestra task <key>");
        assert_eq!(
            usage_error(&["task", "a", "b"]),
            "usage: orchestra task <key>"
        );
        assert_eq!(
            usage_error(&["messages", "-n", "0"]),
            "--limit takes 1 to 200"
        );
        assert_eq!(usage_error(&["messages", "-n"]), "-n needs a value");
        assert_eq!(
            usage_error(&["status", "--json=yes"]),
            "--json takes no value"
        );
        assert_eq!(usage_error(&["chat", "  "]), "the message is empty");
        assert_eq!(
            usage_error(&["status", "--all"]),
            "--all does not apply to `status`"
        );
        assert_eq!(
            usage_error(&["chat", "--no-wait"]),
            "--no-wait does not apply to `chat`"
        );
        assert_eq!(
            usage_error(&["chat", "--json"]),
            "--json does not apply to `chat`"
        );
        assert_eq!(
            usage_error(&["status", "--yes"]),
            "--yes does not apply to `status`"
        );
        assert_eq!(
            usage_error(&["projects", "-p", "x"]),
            "--project does not apply to `projects`"
        );
        let too_many: Vec<String> = (0..=MAX_RESET_TASKS)
            .map(|index| format!("T-{index}"))
            .collect();
        let mut words = vec!["reset"];
        words.extend(too_many.iter().map(String::as_str));
        assert_eq!(usage_error(&words), "reset takes at most 32 Tasks");
        let long = "x".repeat(MAX_MESSAGE_BYTES + 1);
        assert_eq!(
            usage_error(&["chat", &long]),
            "the message is longer than 64 KiB"
        );
    }
}
