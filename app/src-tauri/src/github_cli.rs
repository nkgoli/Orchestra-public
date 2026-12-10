//! FR-GIT-006 / NFR-SEC-001 / ADR-167: host-owned GitHub CLI credential reuse.
//! gh alone reads its saved login. No token command, credential copy, auth switch,
//! task-selected executable, inherited token override, or agent-owned shell is used.
use crate::github::{self, GitHubRequest, Repository};
use serde_json::{json, Map, Value};
#[cfg(any(windows, test))]
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const UNAVAILABLE: &str = "GITHUB_CLI_UNAVAILABLE";
const LOGIN_REQUIRED: &str = "GITHUB_CLI_LOGIN_REQUIRED";
const ACCOUNT_CHANGED: &str = "GITHUB_CLI_ACCOUNT_CHANGED";
const WRITE_UNKNOWN: &str = "GITHUB_CLI_WRITE_OUTCOME_UNKNOWN";
const INVALID: &str = "GITHUB_REQUEST_INVALID";
const RESULT_LIMIT: usize = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);
// This serializes our own commands, not an external human's `gh auth switch`.
static OPERATIONS: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Account {
    pub(crate) id: String,
    pub(crate) login: String,
}
impl Account {
    fn new(id: &str, login: &str) -> Result<Self, &'static str> {
        if id.is_empty()
            || id.len() > 32
            || id.starts_with('0')
            || !id.bytes().all(|byte| byte.is_ascii_digit())
            || login.is_empty()
            || login.len() > 39
            || !login.as_bytes()[0].is_ascii_alphanumeric()
            || !login.as_bytes()[login.len() - 1].is_ascii_alphanumeric()
            || !login
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Err(INVALID);
        }
        Ok(Self {
            id: id.into(),
            login: login.into(),
        })
    }

    fn matches(&self, other: &Self) -> bool {
        self.id == other.id && self.login.eq_ignore_ascii_case(&other.login)
    }
}

pub(crate) fn execute(request: &GitHubRequest) -> Result<Value, &'static str> {
    // A queued operation must not start after its service request has timed out.
    let _guard = OPERATIONS.try_lock().map_err(|_| "GITHUB_CLI_BUSY")?;
    let mut runner = match NativeCli::discover() {
        Ok(runner) => runner,
        Err(_) if matches!(request, GitHubRequest::CliStatus { .. }) => {
            return Ok(json!({"status":"unavailable"}))
        }
        Err(error) => return Err(error),
    };
    if let GitHubRequest::CliPublish {
        repository,
        account_id,
        account_login,
        publication,
    } = request
    {
        runner.deadline = Instant::now() + Duration::from_secs(180);
        github::validate_repository(repository)?;
        let account = Account::new(account_id, account_login)?;
        let verified = verify(&mut runner, repository, &account)?;
        if verified["defaultBranch"].as_str() != Some(publication.expected_default_branch.as_str())
        {
            return Err("GITHUB_PUBLICATION_DEFAULT_BRANCH_CHANGED");
        }
        return crate::github_git::publish_cli(
            &repository.owner,
            &repository.name,
            &mut runner,
            &account,
            publication,
        );
    }
    execute_with(&mut runner, request)
}

fn execute_with(
    runner: &mut impl CliRunner,
    request: &GitHubRequest,
) -> Result<Value, &'static str> {
    let (repository, account_id, account_login) = match request {
        GitHubRequest::CliStatus { .. } => return status(runner),
        GitHubRequest::CliVerify {
            repository,
            account_id,
            account_login,
        }
        | GitHubRequest::CliListTools {
            repository,
            account_id,
            account_login,
            ..
        }
        | GitHubRequest::CliCall {
            repository,
            account_id,
            account_login,
            ..
        } => (repository, account_id, account_login),
        _ => return Err(INVALID),
    };
    github::validate_repository(repository)?;
    let account = Account::new(account_id, account_login)?;
    match request {
        GitHubRequest::CliVerify { .. } => verify(runner, repository, &account),
        GitHubRequest::CliListTools { read_only, .. } => {
            verify(runner, repository, &account)?;
            Ok(catalog(*read_only))
        }
        GitHubRequest::CliCall {
            read_only,
            default_branch,
            name,
            arguments,
            ..
        } => {
            github::validate_call(repository, *read_only, default_branch, name, arguments)?;
            // Build and validate every request before any side effect.
            let plan = plan(repository, name, arguments)?;
            let mut result = Value::Null;
            let mut wrote = false;
            for operation in plan {
                let operation = operation.resolve(&result).map_err(|error| {
                    if wrote {
                        WRITE_UNKNOWN
                    } else {
                        error
                    }
                })?;
                let write = operation.method != "GET" && !operation.read_only;
                let attempt = checked_api(runner, &account, &operation, write);
                result = match attempt {
                    Ok(value) => value,
                    Err(_) if wrote => return Err(WRITE_UNKNOWN),
                    Err(error) => return Err(error),
                };
                wrote |= write;
            }
            Ok(
                json!({"content":[{"type":"text","text": if let Some(text) = result.as_str() {
                text.to_owned()
            } else { serde_json::to_string(&result).map_err(|_| "GITHUB_UPSTREAM_RESPONSE_INVALID")? }}],"isError":false}),
            )
        }
        _ => Err(INVALID),
    }
}

fn status(runner: &mut impl CliRunner) -> Result<Value, &'static str> {
    let args = strings(&[
        "auth",
        "status",
        "--hostname",
        "github.com",
        "--active",
        "--json",
        "hosts",
        "--jq",
        ".hosts[\"github.com\"] // [] | map({active,login,state})",
    ]);
    let output = match runner.run(&args, None) {
        Ok(output) if output.success => output,
        _ => return Ok(json!({"status":"unavailable"})),
    };
    let entries: Value = match parse_json(&output.stdout) {
        Ok(value) => value,
        Err(_) => return Ok(json!({"status":"unavailable"})),
    };
    let Some(entries) = entries.as_array() else {
        return Ok(json!({"status":"unavailable"}));
    };
    if entries
        .iter()
        .any(|entry| entry["active"] == true && entry["state"] == "timeout")
    {
        return Ok(json!({"status":"unavailable"}));
    }
    if entries.is_empty()
        || !entries
            .iter()
            .any(|entry| entry["active"] == true && entry["state"] == "success")
    {
        return Ok(json!({"status":"loginRequired"}));
    }
    match identity(runner) {
        Ok(account) => {
            Ok(json!({"status":"available","accountId":account.id,"accountLogin":account.login}))
        }
        Err(_) => Ok(json!({"status":"unavailable"})),
    }
}

fn identity(runner: &mut impl CliRunner) -> Result<Account, &'static str> {
    let output = runner.run(
        &strings(&[
            "api",
            "--hostname",
            "github.com",
            "--method",
            "GET",
            "user",
            "--jq",
            "{id:(.id|tostring),login:.login}",
        ]),
        None,
    )?;
    if !output.success {
        return Err(LOGIN_REQUIRED);
    }
    let value = parse_json(&output.stdout)?;
    Account::new(
        value["id"].as_str().ok_or(INVALID)?,
        value["login"].as_str().ok_or(INVALID)?,
    )
}

pub(crate) fn check_account(
    runner: &mut impl CliRunner,
    expected: &Account,
) -> Result<(), &'static str> {
    if expected.matches(&identity(runner)?) {
        Ok(())
    } else {
        Err(ACCOUNT_CHANGED)
    }
}

fn verify(
    runner: &mut impl CliRunner,
    repository: &Repository,
    account: &Account,
) -> Result<Value, &'static str> {
    let metadata = checked_api(
        runner,
        account,
        &ApiOperation::get(format!("repos/{}/{}", repository.owner, repository.name)),
        false,
    )?;
    if !metadata["full_name"].as_str().is_some_and(|value| {
        value.eq_ignore_ascii_case(&format!("{}/{}", repository.owner, repository.name))
    }) {
        return Err("GITHUB_REPOSITORY_SCOPE_MISMATCH");
    }
    let default_branch = metadata["default_branch"]
        .as_str()
        .ok_or("GITHUB_REPOSITORY_UNAVAILABLE")?;
    github::validate_branch(default_branch)?;
    Ok(json!({"defaultBranch":default_branch}))
}

#[derive(Clone, Debug)]
struct ApiOperation {
    endpoint: String,
    method: &'static str,
    body: Option<Value>,
    text: bool,
    read_only: bool,
    resolve: Option<&'static str>,
}
impl ApiOperation {
    fn get(endpoint: String) -> Self {
        Self {
            endpoint,
            method: "GET",
            body: None,
            text: false,
            read_only: true,
            resolve: None,
        }
    }

    fn resolve(mut self, previous: &Value) -> Result<Self, &'static str> {
        match self.resolve {
            Some("status") => {
                let sha = previous["head"]["sha"]
                    .as_str()
                    .ok_or("GITHUB_UPSTREAM_RESPONSE_INVALID")?;
                if ![40, 64].contains(&sha.len())
                    || !sha.bytes().all(|byte| byte.is_ascii_hexdigit())
                {
                    return Err("GITHUB_UPSTREAM_RESPONSE_INVALID");
                }
                self.endpoint = self.endpoint.replace("$commit", sha);
            }
            Some("draft") => {
                let id = previous["node_id"]
                    .as_str()
                    .ok_or("GITHUB_UPSTREAM_RESPONSE_INVALID")?;
                if id.is_empty() || id.len() > 256 {
                    return Err("GITHUB_UPSTREAM_RESPONSE_INVALID");
                }
                self.body.as_mut().ok_or(INVALID)?["variables"]["id"] = json!(id);
            }
            _ => {}
        }
        Ok(self)
    }
}

fn checked_api(
    runner: &mut impl CliRunner,
    account: &Account,
    operation: &ApiOperation,
    write: bool,
) -> Result<Value, &'static str> {
    check_account(runner, account)?;
    let mut args = strings(&[
        "api",
        "--hostname",
        "github.com",
        "--method",
        operation.method,
        &operation.endpoint,
    ]);
    args.extend(strings(&[
        "--header",
        if operation.text {
            "Accept: application/vnd.github.diff"
        } else {
            "Accept: application/vnd.github+json"
        },
    ]));
    let body = operation
        .body
        .as_ref()
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|_| INVALID)?;
    if body.is_some() {
        args.extend(strings(&["--input", "-"]));
    }
    let output = runner.run(&args, body.as_deref());
    let post = check_account(runner, account);
    if write && (post.is_err() || !matches!(&output, Ok(output) if output.success)) {
        return Err(WRITE_UNKNOWN);
    }
    post?;
    let output = output?;
    if !output.success {
        return Err("GITHUB_UPSTREAM_UNAVAILABLE");
    }
    let result = if operation.text {
        reject_secret_text(&output.stdout).map(|_| json!(output.stdout))
    } else {
        parse_json(&output.stdout)
    }
    .map_err(|error| if write { WRITE_UNKNOWN } else { error })?;
    if result.get("errors").is_some() {
        return Err(if write {
            WRITE_UNKNOWN
        } else {
            "GITHUB_UPSTREAM_UNAVAILABLE"
        });
    }
    Ok(result)
}

fn plan(
    repository: &Repository,
    name: &str,
    args: &Value,
) -> Result<Vec<ApiOperation>, &'static str> {
    let base = format!("repos/{}/{}", repository.owner, repository.name);
    let mut op = ApiOperation::get(base.clone());
    let mut query = Vec::new();
    let mut extra = None;
    let mut body = Map::new();
    match name {
        "get_file_contents" => {
            let path = optional_string(args, "path")?.unwrap_or("");
            if path.len() > 4096
                || path.starts_with('/')
                || path.split('/').any(|part| part == ".." || part == ".")
            {
                return Err(INVALID);
            }
            op.endpoint = format!(
                "{base}/contents/{}",
                path.split('/').map(encode).collect::<Vec<_>>().join("/")
            );
            if let Some(reference) = optional_string(args, "ref")?.or(optional_string(args, "sha")?)
            {
                query.push(("ref", reference.to_owned()));
            }
        }
        "get_commit" => {
            let sha = optional_string(args, "sha")?.unwrap_or("HEAD");
            op.endpoint = format!("{base}/commits/{}", encode(sha));
            if args
                .get("include_diff")
                .is_some_and(|value| !value.is_boolean())
            {
                return Err(INVALID);
            }
        }
        "list_commits" => {
            op.endpoint = format!("{base}/commits");
            for key in ["sha", "author"] {
                add_query(args, key, key, &mut query)?;
            }
        }
        "list_branches" => op.endpoint = format!("{base}/branches"),
        "issue_read" => {
            let number = number(args, "issue_number")?;
            let method = required_string(args, "method")?;
            let suffix = match method {
                "get" => "",
                "get_comments" => "/comments",
                "get_labels" => "/labels",
                "get_sub_issues" => "/sub_issues",
                _ => return Err(INVALID),
            };
            op.endpoint = format!("{base}/issues/{number}{suffix}");
        }
        "list_issues" => {
            let first = bounded_number(args, "perPage", 30, 100)?;
            let states = match optional_string(args, "state")? {
                None | Some("all") => json!(["OPEN", "CLOSED"]),
                Some("open" | "OPEN") => json!(["OPEN"]),
                Some("closed" | "CLOSED") => json!(["CLOSED"]),
                _ => return Err(INVALID),
            };
            let field = optional_string(args, "orderBy")?.unwrap_or("CREATED_AT");
            if !["CREATED_AT", "UPDATED_AT", "COMMENTS"].contains(&field) {
                return Err(INVALID);
            }
            let direction = optional_string(args, "direction")?.unwrap_or("DESC");
            if !["ASC", "DESC"].contains(&direction) {
                return Err(INVALID);
            }
            let labels = args.get("labels").cloned().unwrap_or(Value::Null);
            if !labels.is_null()
                && !labels.as_array().is_some_and(|values| {
                    values.len() <= 100
                        && values
                            .iter()
                            .all(|value| value.as_str().is_some_and(|text| text.len() <= 256))
                })
            {
                return Err(INVALID);
            }
            let after = optional_string(args, "after")?;
            op.endpoint = "graphql".into();
            op.method = "POST";
            op.body = Some(
                json!({"query":"query($owner:String!,$name:String!,$first:Int!,$after:String,$states:[IssueState!],$labels:[String!],$order:IssueOrder!){repository(owner:$owner,name:$name){issues(first:$first,after:$after,states:$states,labels:$labels,orderBy:$order){nodes{id number title body state url createdAt updatedAt author{login} labels(first:100){nodes{name}}} pageInfo{hasNextPage endCursor} totalCount}}}","variables":{"owner":repository.owner,"name":repository.name,"first":first,"after":after,"states":states,"labels":labels,"order":{"field":field,"direction":direction}}}),
            );
        }
        "pull_request_read" => {
            let number = number(args, "pullNumber")?;
            let method = required_string(args, "method")?;
            let suffix = match method {
                "get" | "get_diff" | "get_status" => "",
                "get_files" => "/files",
                "get_reviews" => "/reviews",
                "get_review_comments" => "/comments",
                "get_comments" => "",
                _ => return Err(INVALID),
            };
            op.endpoint = if method == "get_comments" {
                format!("{base}/issues/{number}/comments")
            } else {
                format!("{base}/pulls/{number}{suffix}")
            };
            op.text = method == "get_diff";
            if method == "get_status" {
                let mut next = ApiOperation::get(format!("{base}/commits/$commit/status"));
                next.resolve = Some("status");
                extra = Some(next);
            }
        }
        "list_pull_requests" => {
            op.endpoint = format!("{base}/pulls");
            for key in ["state", "head", "base", "sort", "direction"] {
                add_query(args, key, key, &mut query)?;
            }
        }
        "issue_write" => {
            op.read_only = false;
            match required_string(args, "method")? {
                "create" => {
                    op.method = "POST";
                    op.endpoint = format!("{base}/issues");
                    required_string(args, "title")?;
                }
                "update" => {
                    op.method = "PATCH";
                    op.endpoint = format!("{base}/issues/{}", number(args, "issue_number")?);
                }
                _ => return Err(INVALID),
            }
            text_fields(args, &["title", "body"], &mut body)?;
        }
        "add_issue_comment" => {
            op.read_only = false;
            op.method = "POST";
            op.endpoint = format!("{base}/issues/{}/comments", number(args, "issue_number")?);
            body.insert("body".into(), json!(required_string(args, "body")?));
        }
        "create_pull_request" | "update_pull_request" => {
            op.read_only = false;
            if name == "create_pull_request" {
                op.method = "POST";
                op.endpoint = format!("{base}/pulls");
                for key in ["title", "head", "base"] {
                    required_string(args, key)?;
                }
                text_fields(args, &["title", "body", "head", "base"], &mut body)?;
            } else {
                op.method = "PATCH";
                op.endpoint = format!("{base}/pulls/{}", number(args, "pullNumber")?);
                text_fields(args, &["title", "body", "base"], &mut body)?;
            }
            for key in ["draft", "maintainer_can_modify"] {
                if let Some(value) = args.get(key) {
                    let value = value.as_bool().ok_or(INVALID)?;
                    if key == "draft" && name == "update_pull_request" {
                        let mutation = if value {
                            "convertPullRequestToDraft"
                        } else {
                            "markPullRequestReadyForReview"
                        };
                        extra = Some(ApiOperation {
                            endpoint: "graphql".into(),
                            method: "POST",
                            body: Some(
                                json!({"query":format!("mutation($id:ID!){{{mutation}(input:{{pullRequestId:$id}}){{pullRequest{{id number isDraft url}}}}}}"),"variables":{"id":null}}),
                            ),
                            text: false,
                            read_only: false,
                            resolve: Some("draft"),
                        });
                    } else {
                        body.insert(key.into(), json!(value));
                    }
                }
            }
        }
        _ => return Err("GITHUB_OPERATION_FORBIDDEN"),
    }
    if name == "update_pull_request" && body.is_empty() && extra.is_some() {
        // Draft-only transitions need a node ID, not an empty PATCH first.
        op.method = "GET";
        op.read_only = true;
    } else if matches!(name, "issue_write" | "update_pull_request") && body.is_empty() {
        return Err(INVALID);
    }
    if !body.is_empty() {
        op.body = Some(Value::Object(body));
    }
    for (key, target, max) in [("page", "page", 10000), ("perPage", "per_page", 100)] {
        if args.get(key).is_some() && name != "list_issues" {
            query.push((target, bounded_number(args, key, 30, max)?.to_string()));
        }
    }
    if !query.is_empty() {
        op.endpoint.push('?');
        op.endpoint.push_str(
            &query
                .into_iter()
                .map(|(key, value)| format!("{key}={}", encode(&value)))
                .collect::<Vec<_>>()
                .join("&"),
        );
    }
    let mut result = vec![op];
    if let Some(extra) = extra {
        result.push(extra);
    }
    Ok(result)
}

fn optional_string<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, &'static str> {
    args.get(key)
        .map(|value| {
            value
                .as_str()
                .filter(|text| text.len() <= 48 * 1024 && !text.contains('\0'))
                .ok_or(INVALID)
        })
        .transpose()
}

fn required_string<'a>(args: &'a Value, key: &str) -> Result<&'a str, &'static str> {
    optional_string(args, key)?
        .filter(|value| !value.is_empty())
        .ok_or(INVALID)
}

fn number(args: &Value, key: &str) -> Result<u64, &'static str> {
    args.get(key)
        .and_then(Value::as_u64)
        .filter(|value| *value > 0 && *value <= 9_007_199_254_740_991)
        .ok_or(INVALID)
}

fn bounded_number(args: &Value, key: &str, default: u64, max: u64) -> Result<u64, &'static str> {
    if args.get(key).is_none() {
        Ok(default)
    } else {
        number(args, key).and_then(|value| {
            if value <= max {
                Ok(value)
            } else {
                Err(INVALID)
            }
        })
    }
}

fn add_query(
    args: &Value,
    key: &str,
    target: &'static str,
    query: &mut Vec<(&'static str, String)>,
) -> Result<(), &'static str> {
    if let Some(value) = optional_string(args, key)? {
        query.push((target, value.into()));
    }
    Ok(())
}

fn text_fields(
    args: &Value,
    keys: &[&str],
    body: &mut Map<String, Value>,
) -> Result<(), &'static str> {
    for key in keys {
        if let Some(value) = optional_string(args, key)? {
            body.insert((*key).into(), json!(value));
        }
    }
    Ok(())
}

fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

fn reject_secret_text(value: &str) -> Result<(), &'static str> {
    if value.len() > RESULT_LIMIT
        || [
            "github_pat_",
            "ghp_",
            "gho_",
            "ghu_",
            "ghs_",
            "ghr_",
            "Authorization: Bearer",
            "AUTHORIZATION: basic",
        ]
        .iter()
        .any(|marker| value.contains(marker))
    {
        Err("GITHUB_UPSTREAM_RESPONSE_REJECTED")
    } else {
        Ok(())
    }
}

fn parse_json(value: &str) -> Result<Value, &'static str> {
    reject_secret_text(value)?;
    serde_json::from_str(value).map_err(|_| "GITHUB_UPSTREAM_RESPONSE_INVALID")
}

fn catalog(read_only: bool) -> Value {
    let tools = github::READ_TOOLS.iter().chain(if read_only { [].iter() } else { github::WRITE_TOOLS.iter() }).map(|name| {
        let fields: &[&str] = match *name {
            "get_file_contents" => &["path","ref","sha"], "get_commit" => &["sha","page","perPage","include_diff"],
            "list_commits" => &["sha","author","page","perPage"], "list_branches" => &["page","perPage"],
            "issue_read" => &["method","issue_number","page","perPage"], "list_issues" => &["state","labels","orderBy","direction","perPage","after"],
            "pull_request_read" => &["method","pullNumber","page","perPage"], "list_pull_requests" => &["state","head","base","sort","direction","page","perPage"],
            "issue_write" => &["method","issue_number","title","body"], "add_issue_comment" => &["issue_number","body"],
            "create_pull_request" => &["title","body","head","base","draft","maintainer_can_modify"],
            "update_pull_request" => &["pullNumber","title","body","base","draft","maintainer_can_modify"], _ => &[],
        };
        let mut properties = Map::new();
        properties.insert("owner".into(), json!({"type":"string"})); properties.insert("repo".into(), json!({"type":"string"}));
        for key in fields { properties.insert((*key).into(), match *key {
            "page"|"perPage"|"issue_number"|"pullNumber" => json!({"type":"integer","minimum":1}),
            "draft"|"maintainer_can_modify"|"include_diff" => json!({"type":"boolean"}),
            "labels" => json!({"type":"array","items":{"type":"string"}}), _ => json!({"type":"string"}),
        }); }
        let mut required = vec!["owner","repo"];
        match *name { "issue_read" => required.extend(["method","issue_number"]), "pull_request_read" => required.extend(["method","pullNumber"]), "issue_write" => required.push("method"), "add_issue_comment" => required.extend(["issue_number","body"]), "create_pull_request" => required.extend(["title","head","base"]), "update_pull_request" => required.push("pullNumber"), _ => {} }
        json!({"name":name,"description":format!("Repository-scoped {name} through the explicitly connected GitHub CLI account."),"inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}})
    }).collect::<Vec<_>>();
    json!({"tools":tools})
}

pub(crate) struct CliOutput {
    pub(crate) success: bool,
    pub(crate) stdout: String,
}
pub(crate) trait CliRunner {
    fn run(
        &mut self,
        arguments: &[String],
        input: Option<&[u8]>,
    ) -> Result<CliOutput, &'static str>;
}
pub(crate) struct NativeCli {
    pub(crate) executable: PathBuf,
    deadline: Instant,
}
impl NativeCli {
    fn discover() -> Result<Self, &'static str> {
        #[cfg(windows)]
        for root in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(root) {
                let path = PathBuf::from(root).join("GitHub CLI/gh.exe");
                if trusted_executable(&path) {
                    return Ok(Self {
                        executable: fs::canonicalize(path).map_err(|_| UNAVAILABLE)?,
                        deadline: Instant::now() + Duration::from_secs(35),
                    });
                }
            }
        }
        Err(UNAVAILABLE)
    }

    fn command(&self, arguments: &[String], has_input: bool) -> Result<Command, &'static str> {
        let mut command = Command::new(&self.executable);
        command
            .env_clear()
            .current_dir(self.executable.parent().ok_or(UNAVAILABLE)?)
            .args(arguments)
            .stdin(if has_input {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        cli_environment(&mut command);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        Ok(command)
    }
}
#[cfg(any(windows, test))]
fn trusted_executable(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        if matches!(
            component,
            std::path::Component::ParentDir | std::path::Component::CurDir
        ) {
            return false;
        }
        current.push(component.as_os_str());
        if matches!(component, std::path::Component::Normal(_)) {
            let Ok(metadata) = fs::symlink_metadata(&current) else {
                return false;
            };
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 {
                    return false;
                }
            }
            if metadata.file_type().is_symlink() {
                return false;
            }
        }
    }
    fs::metadata(path).is_ok_and(|metadata| metadata.is_file())
}

/// Preserve only host profile coordinates needed by gh's own credential handling.
/// All token, host, repository, debug, proxy, CA, executable and task overrides drop.
pub(crate) fn cli_environment(command: &mut Command) {
    for name in [
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    if let Some(app_data) = std::env::var_os("APPDATA") {
        // The same native default is used by API commands and Git's helper even
        // though Git itself has an isolated HOME/XDG_CONFIG_HOME.
        command.env("GH_CONFIG_DIR", PathBuf::from(app_data).join("GitHub CLI"));
    }
    command
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_NO_EXTENSION_UPDATE_NOTIFIER", "1")
        .env("GH_PAGER", "")
        .env("PAGER", "")
        .env("NO_COLOR", "1")
        .env("GH_TELEMETRY", "0");
}
impl CliRunner for NativeCli {
    fn run(
        &mut self,
        arguments: &[String],
        input: Option<&[u8]>,
    ) -> Result<CliOutput, &'static str> {
        if Instant::now() >= self.deadline {
            return Err("GITHUB_CLI_TIMEOUT");
        }
        let mut command = self.command(arguments, input.is_some())?;
        let mut child = command.spawn().map_err(|_| UNAVAILABLE)?;
        let deadline = self.deadline.min(Instant::now() + TIMEOUT);
        let stdout = child.stdout.take().ok_or(UNAVAILABLE)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let reader = thread::Builder::new()
            .name("orchestra-github-cli-result".into())
            .spawn(move || {
                let mut bytes = Zeroizing::new(Vec::new());
                let result = stdout
                    .take((RESULT_LIMIT + 1) as u64)
                    .read_to_end(&mut bytes)
                    .map_err(|_| UNAVAILABLE)
                    .and_then(|_| {
                        if bytes.len() > RESULT_LIMIT {
                            return Err("GITHUB_UPSTREAM_RESPONSE_REJECTED");
                        }
                        String::from_utf8(bytes.to_vec())
                            .map_err(|_| "GITHUB_UPSTREAM_RESPONSE_INVALID")
                    });
                let _ = sender.send(result);
            });
        if reader.is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(UNAVAILABLE);
        }
        if let Some(input) = input {
            let Some(mut stdin) = child.stdin.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return Err(UNAVAILABLE);
            };
            let bytes = input.to_vec();
            if thread::Builder::new()
                .name("orchestra-github-cli-input".into())
                .spawn(move || {
                    let _ = stdin.write_all(&bytes);
                })
                .is_err()
            {
                let _ = child.kill();
                let _ = child.wait();
                return Err(UNAVAILABLE);
            }
        }
        let outcome = (|| {
            let stdout = receiver
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .map_err(|_| "GITHUB_CLI_TIMEOUT")??;
            loop {
                if let Some(status) = child.try_wait().map_err(|_| UNAVAILABLE)? {
                    return Ok(CliOutput {
                        success: status.success(),
                        stdout,
                    });
                }
                if Instant::now() >= deadline {
                    return Err("GITHUB_CLI_TIMEOUT");
                }
                thread::sleep(Duration::from_millis(10));
            }
        })();
        if outcome.is_err() {
            let _ = child.kill();
        }
        let _ = child.wait();
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Default)]
    struct FakeCli {
        results: VecDeque<Result<CliOutput, &'static str>>,
        calls: Vec<(Vec<String>, Option<Value>)>,
    }
    impl CliRunner for FakeCli {
        fn run(
            &mut self,
            arguments: &[String],
            input: Option<&[u8]>,
        ) -> Result<CliOutput, &'static str> {
            self.calls.push((
                arguments.to_vec(),
                input.map(|value| serde_json::from_slice(value).unwrap()),
            ));
            self.results
                .pop_front()
                .expect("bounded fake CLI operation")
        }
    }

    fn output(value: Value) -> Result<CliOutput, &'static str> {
        Ok(CliOutput {
            success: true,
            stdout: serde_json::to_string(&value).unwrap(),
        })
    }

    fn user() -> Result<CliOutput, &'static str> {
        output(json!({"id":"42","login":"octocat"}))
    }

    fn repository() -> Repository {
        Repository {
            owner: "example".into(),
            name: "source".into(),
        }
    }

    fn call(name: &str, mut args: Value, read_only: bool) -> GitHubRequest {
        args["owner"] = json!("example");
        args["repo"] = json!("source");
        GitHubRequest::CliCall {
            repository: repository(),
            account_id: "42".into(),
            account_login: "octocat".into(),
            read_only,
            default_branch: "main".into(),
            name: name.into(),
            arguments: args,
        }
    }

    fn verify_request() -> GitHubRequest {
        GitHubRequest::CliVerify {
            repository: repository(),
            account_id: "42".into(),
            account_login: "octocat".into(),
        }
    }

    #[test]

    fn fr_git_006_cli_status_and_native_contract_never_require_token_or_mcp() {
        let mut cli = FakeCli {
            results: VecDeque::from([
                output(json!([{ "active":true,"state":"success","login":"octocat" }])),
                user(),
            ]),
            ..Default::default()
        };
        let status = execute_with(&mut cli, &GitHubRequest::CliStatus {}).unwrap();
        assert_eq!(
            status,
            json!({"status":"available","accountId":"42","accountLogin":"octocat"})
        );
        assert!(cli.calls.iter().all(|(args, _)| !args.iter().any(|arg| [
            "token",
            "--show-token",
            "switch",
            "login"
        ]
        .contains(&arg.as_str()))));
        for (result, expected) in [
            (output(json!([])), "loginRequired"),
            (
                output(json!([{ "active":true,"state":"failure" }])),
                "loginRequired",
            ),
            (
                output(json!([{ "active":true,"state":"timeout" }])),
                "unavailable",
            ),
            (Err(UNAVAILABLE), "unavailable"),
        ] {
            let mut cli = FakeCli {
                results: VecDeque::from([result]),
                ..Default::default()
            };
            assert_eq!(
                execute_with(&mut cli, &GitHubRequest::CliStatus {}).unwrap()["status"],
                expected
            );
        }
        for payload in [
            json!({"operation":"cliStatus"}),
            json!({"operation":"cliVerify","repository":{"owner":"example","name":"source"},"accountId":"42","accountLogin":"octocat"}),
        ] {
            assert!(serde_json::from_value::<GitHubRequest>(payload.clone()).is_ok());
            for key in [
                "token",
                "credentialRef",
                "vaultVersion",
                "executable",
                "authentication",
            ] {
                let mut invalid = payload.clone();
                invalid[key] = json!("forbidden");
                assert!(
                    serde_json::from_value::<GitHubRequest>(invalid).is_err(),
                    "{key}"
                );
            }
        }
        for (id, login) in [
            ("0", "octocat"),
            ("042", "octocat"),
            ("-1", "octocat"),
            ("42", "-user"),
            ("42", "x;echo"),
            ("42", ""),
        ] {
            assert!(Account::new(id, login).is_err());
        }
        assert!(Account::new("42", "OctoCat")
            .unwrap()
            .matches(&Account::new("42", "octocat").unwrap()));
    }

    #[test]

    fn nfr_sec_001_cli_identity_is_checked_around_repository_access() {
        let metadata = json!({"full_name":"example/source","default_branch":"main"});
        let mut cli = FakeCli {
            results: VecDeque::from([user(), output(metadata.clone()), user()]),
            ..Default::default()
        };
        assert_eq!(
            execute_with(&mut cli, &verify_request()).unwrap(),
            json!({"defaultBranch":"main"})
        );
        let mut before = FakeCli {
            results: VecDeque::from([output(json!({"id":"99","login":"other"}))]),
            ..Default::default()
        };
        assert_eq!(
            execute_with(&mut before, &verify_request()).unwrap_err(),
            ACCOUNT_CHANGED
        );
        assert!(!before
            .calls
            .iter()
            .any(|(args, _)| args.iter().any(|arg| arg.starts_with("repos/"))));
        let mut after = FakeCli {
            results: VecDeque::from([
                user(),
                output(metadata),
                output(json!({"id":"99","login":"other"})),
            ]),
            ..Default::default()
        };
        assert_eq!(
            execute_with(&mut after, &verify_request()).unwrap_err(),
            ACCOUNT_CHANGED
        );
        let mut moved = FakeCli {
            results: VecDeque::from([
                user(),
                output(json!({"full_name":"other/source","default_branch":"main"})),
                user(),
            ]),
            ..Default::default()
        };
        assert_eq!(
            execute_with(&mut moved, &verify_request()).unwrap_err(),
            "GITHUB_REPOSITORY_SCOPE_MISMATCH"
        );
    }

    #[test]

    fn nfr_sec_001_cli_tools_are_closed_typed_repository_operations() {
        assert_eq!(catalog(true)["tools"].as_array().unwrap().len(), 8);
        assert_eq!(catalog(false)["tools"].as_array().unwrap().len(), 12);
        for (name, args) in [
            (
                "get_file_contents",
                json!({"path":"docs/a b.md","ref":"feature/a"}),
            ),
            ("get_commit", json!({"sha":"abc123","include_diff":true})),
            ("list_commits", json!({"author":"octocat"})),
            ("list_branches", json!({"page":2,"perPage":10})),
            (
                "issue_read",
                json!({"method":"get_comments","issue_number":7}),
            ),
            (
                "list_issues",
                json!({"after":"cursor","labels":["bug"],"orderBy":"UPDATED_AT"}),
            ),
            (
                "pull_request_read",
                json!({"method":"get_files","pullNumber":8}),
            ),
            ("list_pull_requests", json!({"state":"open"})),
            (
                "issue_write",
                json!({"method":"create","title":"Title","body":"@file; $(not shell)"}),
            ),
            (
                "add_issue_comment",
                json!({"issue_number":7,"body":"Comment"}),
            ),
            (
                "create_pull_request",
                json!({"title":"Title","head":"feature/one","base":"main","draft":true}),
            ),
            (
                "update_pull_request",
                json!({"pullNumber":8,"body":"Update","draft":false}),
            ),
        ] {
            let request = call(name, args, false);
            let GitHubRequest::CliCall { arguments, .. } = request else {
                unreachable!()
            };
            github::validate_call(&repository(), false, "main", name, &arguments).unwrap();
            let plan = plan(&repository(), name, &arguments).unwrap();
            assert!(plan
                .iter()
                .all(|op| op.endpoint.starts_with("repos/example/source/")
                    || op.endpoint == "graphql"));
            if name == "get_file_contents" {
                assert!(plan[0].endpoint.ends_with("docs/a%20b.md?ref=feature%2Fa"));
            }
            if name == "list_issues" {
                assert_eq!(
                    plan[0].body.as_ref().unwrap()["variables"]["after"],
                    "cursor"
                );
                assert!(plan[0].read_only);
            }
        }
        for request in [
            call("issue_write", json!({"method":"create","title":"x"}), true),
            call("delete_repository", json!({}), false),
            call(
                "issue_read",
                json!({"method":"delete","issue_number":1}),
                false,
            ),
            call("list_branches", json!({"perPage":101}), false),
            call("get_file_contents", json!({"path":"../secret"}), false),
            call(
                "add_issue_comment",
                json!({"issue_number":"1","body":"x"}),
                false,
            ),
        ] {
            let mut cli = FakeCli::default();
            assert!(execute_with(&mut cli, &request).is_err());
            assert!(cli.calls.is_empty());
        }
        let mut request = call("list_branches", json!({}), true);
        if let GitHubRequest::CliCall { arguments, .. } = &mut request {
            arguments["repo"] = json!("other");
        }
        assert_eq!(
            execute_with(&mut FakeCli::default(), &request).unwrap_err(),
            "GITHUB_REPOSITORY_SCOPE_MISMATCH"
        );
    }

    #[test]

    fn fr_git_006_cli_write_uncertainty_and_secret_output_never_claim_success_or_retry() {
        for (middle, last) in [
            (Err("GITHUB_CLI_TIMEOUT"), user()),
            (
                Ok(CliOutput {
                    success: false,
                    stdout: "".into(),
                }),
                user(),
            ),
            (
                output(json!({"number":1})),
                output(json!({"id":"99","login":"other"})),
            ),
            (output(json!({"number":1})), Err(LOGIN_REQUIRED)),
            (
                Ok(CliOutput {
                    success: true,
                    stdout: "invalid JSON".into(),
                }),
                user(),
            ),
            (
                output(json!({"text":"gho_fixture_not_a_credential"})),
                user(),
            ),
        ] {
            let mut cli = FakeCli {
                results: VecDeque::from([user(), middle, last]),
                ..Default::default()
            };
            assert_eq!(
                execute_with(
                    &mut cli,
                    &call(
                        "add_issue_comment",
                        json!({"issue_number":7,"body":"Body"}),
                        false
                    )
                )
                .unwrap_err(),
                WRITE_UNKNOWN
            );
            assert_eq!(
                cli.calls
                    .iter()
                    .filter(|(args, _)| args.iter().any(|arg| arg == "POST"))
                    .count(),
                1
            );
        }
        let mut cli = FakeCli {
            results: VecDeque::from([user(), output(json!({"number":7})), user()]),
            ..Default::default()
        };
        let result = execute_with(
            &mut cli,
            &call(
                "add_issue_comment",
                json!({"issue_number":7,"body":"@local-path; $(not shell)"}),
                false,
            ),
        )
        .unwrap();
        assert_eq!(result["isError"], false);
        assert_eq!(
            serde_json::from_str::<Value>(result["content"][0]["text"].as_str().unwrap()).unwrap()
                ["number"],
            7
        );
        assert!(cli
            .calls
            .iter()
            .all(|(args, _)| !args.iter().any(|arg| arg.contains("local-path"))));
        assert_eq!(
            cli.calls[1].1.as_ref().unwrap()["body"],
            "@local-path; $(not shell)"
        );
        // PR draft state uses its repository-read node identity; an interrupted
        // second stage after a successful edit is still an unknown whole operation.
        let mut draft = FakeCli {
            results: VecDeque::from([
                user(),
                output(json!({"node_id":"PR_fixture"})),
                user(),
                user(),
                output(
                    json!({"data":{"markPullRequestReadyForReview":{"pullRequest":{"isDraft":false}}}}),
                ),
                user(),
            ]),
            ..Default::default()
        };
        assert_eq!(
            execute_with(
                &mut draft,
                &call(
                    "update_pull_request",
                    json!({"pullNumber":8,"draft":false}),
                    false
                )
            )
            .unwrap()["isError"],
            false
        );
        assert!(draft.calls[1].0.iter().any(|arg| arg == "GET"));
        assert_eq!(
            draft.calls[4].1.as_ref().unwrap()["variables"]["id"],
            "PR_fixture"
        );
        let mut partial = FakeCli {
            results: VecDeque::from([
                user(),
                output(json!({"node_id":"PR_fixture"})),
                user(),
                output(json!({"id":"99","login":"other"})),
            ]),
            ..Default::default()
        };
        assert_eq!(
            execute_with(
                &mut partial,
                &call(
                    "update_pull_request",
                    json!({"pullNumber":8,"body":"Edit","draft":true}),
                    false
                )
            )
            .unwrap_err(),
            WRITE_UNKNOWN
        );
        assert_eq!(
            partial
                .calls
                .iter()
                .filter(|(args, _)| args.iter().any(|arg| arg == "PATCH"))
                .count(),
            1
        );
        assert!(!partial
            .calls
            .iter()
            .any(|(args, _)| args.iter().any(|arg| arg == "graphql")));
        for value in [
            "ghp_fixture",
            "github_pat_fixture",
            "Authorization: Bearer fixture",
        ] {
            assert!(reject_secret_text(value).is_err());
        }
        assert!(reject_secret_text(&"a".repeat(RESULT_LIMIT + 1)).is_err());
    }

    #[test]

    fn nfr_sec_001_cli_native_command_uses_fixed_program_and_scrubbed_host_environment() {
        let runner = NativeCli {
            executable: PathBuf::from(if cfg!(windows) {
                "C:/Program Files/GitHub CLI/gh.exe"
            } else {
                "/usr/bin/gh"
            }),
            deadline: Instant::now() + TIMEOUT,
        };
        let command = runner
            .command(
                &strings(&["api", "--hostname", "github.com", "user"]),
                false,
            )
            .unwrap();
        assert_eq!(command.get_program(), runner.executable.as_os_str());
        let env = command
            .get_envs()
            .filter_map(|(key, value)| {
                value.map(|value| {
                    (
                        key.to_string_lossy().into_owned(),
                        value.to_string_lossy().into_owned(),
                    )
                })
            })
            .collect::<Vec<_>>();
        assert!(env.iter().all(|(key, _)| ![
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "GH_ENTERPRISE_TOKEN",
            "GITHUB_ENTERPRISE_TOKEN",
            "GH_HOST",
            "GH_REPO",
            "GH_DEBUG",
            "DEBUG",
            "PATH",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "SSL_CERT_FILE"
        ]
        .contains(&key.as_str())));
        assert!(env
            .iter()
            .any(|(key, value)| key == "GH_PROMPT_DISABLED" && value == "1"));
        assert!(!trusted_executable(Path::new("task/gh.exe")));
    }
}
