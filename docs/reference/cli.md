# Command line: `orchestra`

`orchestra` lets you follow and steer a project from a terminal: check status, chat with the Agent, and run the same recovery commands as the app. It talks to the **running** Orchestra app through the same authenticated connection the app uses. It adds no new powers, and it never stores or prints a session credential.

## Run it

From a source checkout, with Orchestra running:

```powershell
npm.cmd run orchestra -- status
```

To call it as `orchestra`, build it once and put it on your `PATH`:

```powershell
cargo build --release -p orchestra-cli
# then add target\release to PATH, or copy target\release\orchestra.exe to a folder on PATH
orchestra status
```

## Usage

```text
orchestra [--project <name>] [--json] <command> [arguments]
```

| Option | Meaning |
| --- | --- |
| `-p`, `--project <name>` | The project, by name, ID or a unique beginning of either. Defaults to the project chosen with `use`, or the `ORCHESTRA_PROJECT` environment variable. |
| `--json` | Print JSON instead of readable text, for scripts |
| `-h`, `--help` | Show help |
| `-V`, `--version` | Show the command's version |

Options can go anywhere on the line.

## Commands

### Status

| Command | What it shows |
| --- | --- |
| `status` | The project, its Agent and what waits on you |
| `projects` | Your projects. `*` marks the default. |
| `tasks [--all]` | Open Tasks. `--all` adds finished ones. |
| `task <key>` | One Task's details |
| `agents` | The Agent and the subagents, with their Tasks |
| `messages [-n N] [--all]` | Recent Project Chat: 20 messages by default, up to 200. `--all` adds the team's own traffic. |

### Chat

| Command | What it does |
| --- | --- |
| `chat <message>` | Send a message to the Agent and print its reply |
| `chat` | Chat line by line until the end of input |
| `chat --no-wait <message>` | Send and return without waiting for the reply |

A message can be up to 64 KiB.

### Recovery

| Command | What it does |
| --- | --- |
| `resume` | Resume a paused project, like the app's **Resume** |
| `retry` | Retry the Agent's stopped turn |
| `reset [<task>...] [-y]` | Reset and retry stuck work: the whole project, or up to 32 named Tasks. Asks first unless you pass `-y` or `--yes`. |
| `stop <task\|agent>` | Stop a running turn, like the app's **Stop** |

See [Recovery](../concepts/recovery.md) for what these do.

### More

| Command | What it does |
| --- | --- |
| `use <project>` | Make a project the default for later commands |
| `open` | Start Orchestra and wait until it is ready |
| `help` | Show the built-in help |

## Examples

```powershell
# What needs my attention?
orchestra status

# Everything, finished Tasks included, for one project
orchestra --project shop tasks --all

# Ask the Agent something and wait for the answer
orchestra chat "Which Tasks are blocked, and why?"

# Restart two stuck Tasks without a confirmation prompt
orchestra reset SHOP-12 SHOP-14 --yes

# Script-friendly output in PowerShell
orchestra --json tasks | ConvertFrom-Json
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done |
| `1` | Refused or failed. The reason is printed. |
| `2` | Usage error |
| `3` | Orchestra isn't running. Start it, or run `orchestra open`. |

Readable output removes terminal control characters from anything an agent wrote, so a message can't change your terminal.

[Source](../../app/src-tauri/cli/)
