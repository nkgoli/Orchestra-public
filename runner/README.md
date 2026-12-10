# Runner

The Rust runner creates worktrees at the revision specified for an attempt, starts and monitors commands, captures their results and cleans up registered attempt resources. Execution policy distinguishes trusted local processes from profiles that provide hostile-code isolation. The native Windows backend uses Job Objects for process lifetime management.

Run `cargo test -p orchestra-runner` from the repository root.
