//! Orchestra runnerd: supervised worktree and native sandbox execution.

fn main() {
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    if arguments
        .first()
        .is_some_and(|value| value == "mcp-oauth-file-lease")
    {
        std::process::exit(orchestra_runner::mcp_oauth_file_lease::run(&arguments[1..]));
    }
    if let Err(error) = orchestra_runner::serve_stdio() {
        eprintln!("orchestra runnerd failed: {error}");
        std::process::exit(1);
    }
}
