//! FR-GIT-006: native PAT custody, repository verification and publication. MCP uses the shared HTTP service.
//! The service supplies metadata and typed operations, never credential bytes.
use crate::credential::{CredentialVault, VaultError};
use serde::Deserialize;
use serde_json::{json, Value};
use zeroize::Zeroize;

const MAX_RESULT_BYTES: usize = 512 * 1024;
pub const READ_TOOLS: &[&str] = &[
    "get_file_contents",
    "get_commit",
    "list_commits",
    "list_branches",
    "issue_read",
    "list_issues",
    "pull_request_read",
    "list_pull_requests",
];
pub const WRITE_TOOLS: &[&str] = &[
    "issue_write",
    "add_issue_comment",
    "create_pull_request",
    "update_pull_request",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Repository {
    pub(crate) owner: String,
    pub(crate) name: String,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum GitHubRequest {
    CliStatus {},
    #[serde(rename_all = "camelCase")]
    CliVerify {
        repository: Repository,
        account_id: String,
        account_login: String,
    },
    #[serde(rename_all = "camelCase")]
    CliListTools {
        repository: Repository,
        account_id: String,
        account_login: String,
        read_only: bool,
    },
    #[serde(rename_all = "camelCase")]
    CliCall {
        repository: Repository,
        account_id: String,
        account_login: String,
        read_only: bool,
        default_branch: String,
        name: String,
        arguments: Value,
    },
    #[serde(rename_all = "camelCase")]
    CliPublish {
        repository: Repository,
        account_id: String,
        account_login: String,
        publication: crate::github_git::GitHubPublishRequest,
    },
    #[serde(rename_all = "camelCase")]
    Metadata {
        credential_ref: String,
        vault_version: u64,
    },
    #[serde(rename_all = "camelCase")]
    Verify {
        credential_ref: String,
        vault_version: u64,
        repository: Repository,
    },
    #[serde(rename_all = "camelCase")]
    Publish {
        credential_ref: String,
        vault_version: u64,
        repository: Repository,
        publication: crate::github_git::GitHubPublishRequest,
    },
}

pub fn execute(
    request: &GitHubRequest,
    vault: &dyn CredentialVault,
) -> Result<Value, &'static str> {
    if matches!(
        request,
        GitHubRequest::CliStatus { .. }
            | GitHubRequest::CliVerify { .. }
            | GitHubRequest::CliListTools { .. }
            | GitHubRequest::CliCall { .. }
            | GitHubRequest::CliPublish { .. }
    ) {
        return crate::github_cli::execute(request);
    }
    let (credential_ref, vault_version) = match request {
        GitHubRequest::Metadata {
            credential_ref,
            vault_version,
        }
        | GitHubRequest::Verify {
            credential_ref,
            vault_version,
            ..
        }
        | GitHubRequest::Publish {
            credential_ref,
            vault_version,
            ..
        } => (credential_ref, *vault_version),
        _ => return Err("GITHUB_REQUEST_INVALID"),
    };
    if uuid::Uuid::parse_str(credential_ref).is_err() || vault_version == 0 {
        return Err("GITHUB_REQUEST_INVALID");
    }
    let metadata = vault.metadata(credential_ref).map_err(vault_code)?;
    if metadata.vault_version != vault_version {
        return Err("GITHUB_CREDENTIAL_UNAVAILABLE");
    }
    if matches!(request, GitHubRequest::Metadata { .. }) {
        return Ok(json!({ "available": true }));
    }
    let repository = match request {
        GitHubRequest::Verify { repository, .. } | GitHubRequest::Publish { repository, .. } => {
            repository
        }
        _ => return Err("GITHUB_REQUEST_INVALID"),
    };
    validate_repository(repository)?;
    let mut outcome = Err("GITHUB_CREDENTIAL_UNAVAILABLE");
    vault
        .materialize_exact(credential_ref, vault_version, &mut |bytes| {
            let Ok(secret) = std::str::from_utf8(bytes) else {
                return Err(VaultError::InvalidRequest);
            };
            if !secret.starts_with("github_pat_")
                || secret.len() < 30
                || secret.len() > 256
                || !secret
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                outcome = Err("GITHUB_FINE_GRAINED_TOKEN_REQUIRED");
                return Ok(());
            }
            outcome = match request {
                GitHubRequest::Verify { repository, .. } => verify_repository(repository, secret),
                GitHubRequest::Publish {
                    repository,
                    publication,
                    ..
                } => verify_repository(repository, secret).and_then(|verified| {
                    if verified.get("defaultBranch").and_then(Value::as_str)
                        != Some(publication.expected_default_branch.as_str())
                    {
                        return Err("GITHUB_PUBLICATION_DEFAULT_BRANCH_CHANGED");
                    }
                    crate::github_git::publish(
                        &repository.owner,
                        &repository.name,
                        secret,
                        publication,
                    )
                }),
                _ => Err("GITHUB_REQUEST_INVALID"),
            }
            .and_then(|value| reject_secret_result(value, secret));
            Ok(())
        })
        .map_err(vault_code)?;
    outcome
}

fn vault_code(error: VaultError) -> &'static str {
    match error {
        VaultError::Unavailable => "GITHUB_CAPABILITY_UNAVAILABLE",
        _ => "GITHUB_CREDENTIAL_UNAVAILABLE",
    }
}

pub(crate) fn validate_repository(repository: &Repository) -> Result<(), &'static str> {
    let owner = repository.owner.as_bytes();
    if owner.is_empty()
        || owner.len() > 39
        || !owner[0].is_ascii_alphanumeric()
        || !owner[owner.len() - 1].is_ascii_alphanumeric()
        || !owner
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        || repository.name.is_empty()
        || repository.name.len() > 100
        || [".", ".."].contains(&repository.name.as_str())
        || repository.name.ends_with(".git")
        || !repository
            .name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err("GITHUB_REQUEST_INVALID");
    }
    Ok(())
}

pub(crate) fn validate_call(
    repository: &Repository,
    read_only: bool,
    default_branch: &str,
    name: &str,
    arguments: &Value,
) -> Result<(), &'static str> {
    if (!READ_TOOLS.contains(&name) && !WRITE_TOOLS.contains(&name))
        || (read_only && !READ_TOOLS.contains(&name))
    {
        return Err("GITHUB_OPERATION_FORBIDDEN");
    }
    let args = arguments.as_object().ok_or("GITHUB_REQUEST_INVALID")?;
    if !args
        .get("owner")
        .and_then(Value::as_str)
        .is_some_and(|owner| owner.eq_ignore_ascii_case(&repository.owner))
        || !args
            .get("repo")
            .and_then(Value::as_str)
            .is_some_and(|repo| repo.eq_ignore_ascii_case(&repository.name))
    {
        return Err("GITHUB_REPOSITORY_SCOPE_MISMATCH");
    }
    let allowed: &[&str] = match name {
        "get_file_contents" => &["owner", "repo", "path", "ref", "sha"],
        "get_commit" => &["owner", "repo", "sha", "page", "perPage", "include_diff"],
        "list_commits" => &["owner", "repo", "sha", "author", "page", "perPage"],
        "list_branches" => &["owner", "repo", "page", "perPage"],
        "issue_read" => &["owner", "repo", "method", "issue_number", "page", "perPage"],
        "list_issues" => &[
            "owner",
            "repo",
            "state",
            "labels",
            "orderBy",
            "direction",
            "perPage",
            "after",
        ],
        "pull_request_read" => &["owner", "repo", "method", "pullNumber", "page", "perPage"],
        "list_pull_requests" => &[
            "owner",
            "repo",
            "state",
            "head",
            "base",
            "sort",
            "direction",
            "page",
            "perPage",
        ],
        "issue_write" => &["owner", "repo", "method", "issue_number", "title", "body"],
        "add_issue_comment" => &["owner", "repo", "issue_number", "body"],
        "create_pull_request" => &[
            "owner",
            "repo",
            "title",
            "body",
            "head",
            "base",
            "draft",
            "maintainer_can_modify",
        ],
        "update_pull_request" => &[
            "owner",
            "repo",
            "pullNumber",
            "title",
            "body",
            "base",
            "draft",
            "maintainer_can_modify",
        ],
        _ => return Err("GITHUB_OPERATION_FORBIDDEN"),
    };
    if args.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("GITHUB_ARGUMENT_FORBIDDEN");
    }
    if name == "issue_write"
        && !matches!(
            args.get("method").and_then(Value::as_str),
            Some("create" | "update")
        )
    {
        return Err("GITHUB_ARGUMENT_FORBIDDEN");
    }
    if name == "issue_read"
        && !matches!(
            args.get("method").and_then(Value::as_str),
            Some("get" | "get_comments" | "get_labels" | "get_sub_issues")
        )
    {
        return Err("GITHUB_ARGUMENT_FORBIDDEN");
    }
    if name == "pull_request_read"
        && !matches!(
            args.get("method").and_then(Value::as_str),
            Some(
                "get"
                    | "get_diff"
                    | "get_files"
                    | "get_reviews"
                    | "get_review_comments"
                    | "get_comments"
                    | "get_status"
            )
        )
    {
        return Err("GITHUB_ARGUMENT_FORBIDDEN");
    }
    for key in ["head", "base"] {
        if let Some(value) = args.get(key) {
            validate_branch(value.as_str().ok_or("GITHUB_REQUEST_INVALID")?)?;
        }
    }
    if name == "create_pull_request" {
        let head = args
            .get("head")
            .and_then(Value::as_str)
            .ok_or("GITHUB_REQUEST_INVALID")?;
        let base = args
            .get("base")
            .and_then(Value::as_str)
            .ok_or("GITHUB_REQUEST_INVALID")?;
        if ["main", "master", default_branch, base]
            .iter()
            .any(|branch| branch.eq_ignore_ascii_case(head))
        {
            return Err("GITHUB_PROTECTED_BRANCH");
        }
    }
    if serde_json::to_vec(arguments)
        .map_err(|_| "GITHUB_REQUEST_INVALID")?
        .len()
        > 48 * 1024
    {
        return Err("GITHUB_REQUEST_INVALID");
    }
    Ok(())
}

pub(crate) fn validate_branch(branch: &str) -> Result<(), &'static str> {
    if branch.is_empty()
        || branch.len() > 200
        || !branch.as_bytes()[0].is_ascii_alphanumeric()
        || !branch
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
        || branch.contains("..")
        || branch.contains("//")
        || branch.ends_with('/')
        || branch.ends_with('.')
        || branch.ends_with(".lock")
        || branch.split('/').any(|part| part.starts_with('.'))
    {
        return Err("GITHUB_REQUEST_INVALID");
    }
    Ok(())
}

fn reject_secret_result(value: Value, secret: &str) -> Result<Value, &'static str> {
    let mut serialized =
        serde_json::to_string(&value).map_err(|_| "GITHUB_UPSTREAM_RESPONSE_INVALID")?;
    let rejected = serialized.len() > MAX_RESULT_BYTES
        || serialized.contains(secret)
        || serialized.contains("github_pat_")
        || serialized.contains("Authorization: Bearer")
        || serialized.contains("ghp_");
    serialized.zeroize();
    if rejected {
        Err("GITHUB_UPSTREAM_RESPONSE_REJECTED")
    } else {
        Ok(value)
    }
}

fn verify_repository(repository: &Repository, secret: &str) -> Result<Value, &'static str> {
    let metadata =
        crate::github_http::read_repository(&repository.owner, &repository.name, secret)?;
    let full_name = metadata
        .get("full_name")
        .and_then(Value::as_str)
        .ok_or("GITHUB_REPOSITORY_UNAVAILABLE")?;
    if !full_name.eq_ignore_ascii_case(&format!("{}/{}", repository.owner, repository.name)) {
        return Err("GITHUB_REPOSITORY_SCOPE_MISMATCH");
    }
    let default_branch = metadata
        .get("default_branch")
        .and_then(Value::as_str)
        .ok_or("GITHUB_REPOSITORY_UNAVAILABLE")?;
    validate_branch(default_branch)?;
    Ok(json!({ "defaultBranch": default_branch }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credential::{MemoryCredentialVault, SecretBytes};

    #[test]

    fn fr_git_006_native_scope_and_secret_custody() {
        let repository = Repository {
            owner: "example".into(),
            name: "source".into(),
        };
        assert!(validate_repository(&repository).is_ok());
        for (owner, name) in [
            ("../example", "source"),
            ("example", ".."),
            ("example", "source.git"),
            ("https://github.com", "source"),
        ] {
            assert!(validate_repository(&Repository {
                owner: owner.into(),
                name: name.into()
            })
            .is_err());
        }
        let read = json!({"owner":"example","repo":"source","method":"get","issue_number":1});
        assert!(validate_call(&repository, true, "main", "issue_read", &read).is_ok());
        assert!(validate_call(&repository, true, "main", "issue_write", &read).is_err());
        assert!(validate_call(&repository, false, "main", "delete_repository", &read).is_err());
        assert!(validate_call(
            &repository,
            false,
            "main",
            "issue_read",
            &json!({"owner":"other","repo":"source","method":"get","issue_number":1})
        )
        .is_err());
        assert!(validate_call(&repository, false, "main", "issue_write", &json!({"owner":"example","repo":"source","method":"update","issue_number":1,"state":"closed"})).is_err());
        for head in ["main", "master", "stable", "other:branch", "../branch"] {
            assert!(validate_call(&repository, false, "stable", "create_pull_request",
                &json!({"owner":"example","repo":"source","head":head,"base":"main","title":"Example"})).is_err());
        }
        assert!(validate_call(&repository, false, "main", "create_pull_request",
            &json!({"owner":"example","repo":"source","head":"task/change","base":"main","title":"Example"})).is_ok());
        let mut canary = ["github_", "pat_", "native-custody-canary-value"].concat();
        assert!(
            reject_secret_result(json!({"content":[{"type":"text","text":canary}]}), &canary)
                .is_err()
        );
        let vault = MemoryCredentialVault::default();
        let saved = vault
            .create(&SecretBytes::new(canary.as_bytes().to_vec()).unwrap())
            .unwrap();
        let request = GitHubRequest::Metadata {
            credential_ref: saved.credential_ref.clone(),
            vault_version: saved.vault_version,
        };
        assert_eq!(
            execute(&request, &vault).unwrap(),
            json!({"available":true})
        );
        vault
            .delete(&saved.credential_ref, saved.vault_version)
            .unwrap();
        assert_eq!(
            execute(&request, &vault),
            Err("GITHUB_CREDENTIAL_UNAVAILABLE")
        );
        canary.zeroize();
        assert!(serde_json::from_value::<GitHubRequest>(json!({"operation":"metadata","credentialRef":"fake","vaultVersion":1,"token":"forbidden"})).is_err());
    }
}
