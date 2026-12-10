//! Which project a command acts on: `--project`, then `ORCHESTRA_PROJECT`, then the default `orchestra use` keeps in `cli.json`
//! in the data folder, then the only project (ADR-376 §3). The file holds a project ID and nothing else.

use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use serde_json::{json, Value};

use crate::error::CliError;
use crate::render::{clean_line, text};

pub const PROJECT_ENVIRONMENT: &str = "ORCHESTRA_PROJECT";
const SETTINGS_FILE: &str = "cli.json";
const MAX_SETTINGS_BYTES: u64 = 4 * 1024;
const LISTED_PROJECTS: usize = 10;

/// The project a command acts on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chosen {
    pub id: String,
    pub name: String,
}

impl Chosen {
    fn of(project: &Value) -> Self {
        Self {
            id: text(project, "id").to_owned(),
            name: text(project, "name").to_owned(),
        }
    }

    /// `Name (id)`, cleaned for the terminal.
    pub fn label(&self) -> String {
        if self.name.is_empty() || self.name == self.id {
            clean_line(&self.id)
        } else {
            format!("{} ({})", clean_line(&self.name), clean_line(&self.id))
        }
    }
}

/// The project asked for on the command line or in the environment, if any.
pub fn requested(option: Option<&str>) -> Option<String> {
    option
        .map(str::to_owned)
        .or_else(|| std::env::var(PROJECT_ENVIRONMENT).ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// Choose from the service's projects, in the ADR's order.
pub fn choose(
    projects: &[Value],
    requested: Option<&str>,
    remembered: Option<&str>,
) -> Result<Chosen, CliError> {
    if projects.is_empty() {
        return Err(CliError::Failed(
            "Orchestra has no projects yet. Create one in the app first.".to_owned(),
        ));
    }
    if let Some(wanted) = requested {
        return find(projects, wanted).map(Chosen::of);
    }
    if let Some(project) =
        remembered.and_then(|id| projects.iter().find(|project| text(project, "id") == id))
    {
        return Ok(Chosen::of(project));
    }
    if let [only] = projects {
        return Ok(Chosen::of(only));
    }
    Err(CliError::Usage(format!(
        "Orchestra has {} projects: {}. Choose one with --project <name>, or set a default with `orchestra use <name>`.",
        projects.len(),
        names(projects.iter())
    )))
}

/// Match by exact ID, then by name ignoring case, then by a unique beginning of either.
pub fn find<'a>(projects: &'a [Value], wanted: &str) -> Result<&'a Value, CliError> {
    if let Some(project) = projects
        .iter()
        .find(|project| text(project, "id") == wanted)
    {
        return Ok(project);
    }
    let wanted_lower = wanted.to_lowercase();
    let named: Vec<&Value> = projects
        .iter()
        .filter(|project| text(project, "name").to_lowercase() == wanted_lower)
        .collect();
    let candidates = if named.is_empty() {
        projects
            .iter()
            .filter(|project| {
                text(project, "id")
                    .to_lowercase()
                    .starts_with(&wanted_lower)
                    || text(project, "name")
                        .to_lowercase()
                        .starts_with(&wanted_lower)
            })
            .collect()
    } else {
        named
    };
    match candidates.as_slice() {
        [project] => Ok(project),
        [] => Err(CliError::Usage(format!(
            "No project matches “{}”. Projects: {}.",
            clean_line(wanted),
            names(projects.iter())
        ))),
        several => Err(CliError::Usage(format!(
            "“{}” matches {} projects: {}. Use more of the name, or the ID.",
            clean_line(wanted),
            several.len(),
            names(several.iter().copied())
        ))),
    }
}

fn names<'a>(projects: impl ExactSizeIterator<Item = &'a Value>) -> String {
    let total = projects.len();
    let mut listed: Vec<String> = projects
        .take(LISTED_PROJECTS)
        .map(|project| Chosen::of(project).label())
        .collect();
    if total > LISTED_PROJECTS {
        listed.push(format!("and {} more", total - LISTED_PROJECTS));
    }
    listed.join(", ")
}

/// The default project `orchestra use` kept, if the file is there and well formed.
pub fn remembered(data_root: Option<&Path>) -> Option<String> {
    let file = fs::File::open(data_root?.join(SETTINGS_FILE)).ok()?;
    let mut contents = String::new();
    file.take(MAX_SETTINGS_BYTES + 1)
        .read_to_string(&mut contents)
        .ok()?;
    if contents.len() as u64 > MAX_SETTINGS_BYTES {
        return None;
    }
    let settings: Value = serde_json::from_str(&contents).ok()?;
    if settings["version"] != 1 {
        return None;
    }
    settings["project"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .map(str::to_owned)
}

/// Keep `project_id` as the default, replacing the file in one rename so a reader never sees half of it.
pub fn remember(data_root: &Path, project_id: &str) -> Result<(), CliError> {
    let failed = || {
        CliError::Failed(
            "Could not save the default project in Orchestra's data folder.".to_owned(),
        )
    };
    let contents = serde_json::to_vec_pretty(&json!({ "version": 1, "project": project_id }))
        .map_err(|_| failed())?;
    let temporary = data_root.join(format!(
        "{SETTINGS_FILE}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let written = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(&contents)?;
        file.sync_all()?;
        fs::rename(&temporary, data_root.join(SETTINGS_FILE))
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
        return Err(failed());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projects() -> Vec<Value> {
        vec![
            json!({ "id": "emberfall", "name": "Emberfall" }),
            json!({ "id": "notes-app", "name": "Notes" }),
            json!({ "id": "notebook", "name": "Notebook" }),
        ]
    }

    fn usage_of(result: Result<Chosen, CliError>) -> String {
        match result {
            Err(CliError::Usage(message)) => message,
            other => panic!("expected a usage error, got {other:?}"),
        }
    }

    #[test]
    fn projects_match_by_id_name_or_unique_beginning() {
        let all = projects();
        let id = |result: Result<&Value, CliError>| text(result.unwrap(), "id").to_owned();
        assert_eq!(id(find(&all, "notes-app")), "notes-app");
        assert_eq!(id(find(&all, "notebook")), "notebook");
        assert_eq!(id(find(&all, "NOTES")), "notes-app");
        assert_eq!(id(find(&all, "emb")), "emberfall");
        assert!(
            matches!(find(&all, "note"), Err(CliError::Usage(message)) if message.contains("matches 2 projects"))
        );
        assert!(
            matches!(find(&all, "zzz"), Err(CliError::Usage(message)) if message.starts_with("No project matches"))
        );
    }

    #[test]
    fn choice_follows_flag_then_default_then_only_project() {
        let all = projects();
        assert_eq!(
            choose(&all, Some("Notes"), Some("emberfall")).unwrap().id,
            "notes-app"
        );
        assert_eq!(
            choose(&all, None, Some("emberfall")).unwrap().id,
            "emberfall"
        );
        assert!(usage_of(choose(&all, None, Some("gone")))
            .starts_with("Orchestra has 3 projects: Emberfall (emberfall), Notes (notes-app)"));
        assert_eq!(
            choose(&all[..1], None, None).unwrap().label(),
            "Emberfall (emberfall)"
        );
        assert!(matches!(choose(&[], None, None), Err(CliError::Failed(_))));
    }

    #[test]
    fn the_default_round_trips_through_the_data_folder() {
        let folder =
            std::env::temp_dir().join(format!("orchestra-cli-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&folder).unwrap();
        assert_eq!(remembered(Some(&folder)), None);
        remember(&folder, "emberfall").unwrap();
        assert_eq!(remembered(Some(&folder)).as_deref(), Some("emberfall"));
        remember(&folder, "notes-app").unwrap();
        assert_eq!(remembered(Some(&folder)).as_deref(), Some("notes-app"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(folder.join(SETTINGS_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0);
        }
        fs::write(
            folder.join(SETTINGS_FILE),
            b"{\"version\":2,\"project\":\"x\"}",
        )
        .unwrap();
        assert_eq!(remembered(Some(&folder)), None);
        fs::write(folder.join(SETTINGS_FILE), vec![b' '; 5000]).unwrap();
        assert_eq!(remembered(Some(&folder)), None);
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
        fs::remove_dir_all(&folder).unwrap();
    }
}
