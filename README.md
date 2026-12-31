# Orchestra

**Build software with a team of AI coding agents, on your own computer.**

Orchestra is a Windows desktop app. Describe what you want in chat. The **Agent**, your project lead, plans the work, splits it into Tasks and hands each Task to a **subagent** running a model you chose: Claude Code, Codex, GitHub Copilot, a local Ollama model or any OpenAI-compatible API. Every message, Task, change and check is recorded on your computer, so you can always see what happened and why.

**[Download for Windows (x64)](https://github.com/nkgoli/Orchestra-public/releases/latest/download/Orchestra-windows-x64.zip)** · [PowerShell setup](#install-on-windows) · [Build from source](#build-from-source) · [First project](docs/get-started/first-project.md) · [Documentation](docs/README.md) · [How it works](docs/concepts/how-orchestra-works.md) · [Architecture](docs/architecture/overview.md)

![Orchestra's Project Chat. The Agent, Maya, reports a finished change with the files it touched and the test result. Below it, the Changes card shows two passed checks and the merge into main, and a line above the message box shows a subagent at work.](docs/images/project-chat.png)

*Project Chat in a sample project. The Agent reports the outcome, the Changes card shows the checks and the merge, and the line above the message box shows what the subagents are doing.*

## Why Orchestra

- **One lead, many hands.** You talk to one Agent. It splits big requests into independent Tasks and spreads them across your subagent profiles, up to six at once. Give design or code review to the profile whose model is best at it, and let each Task's owner split its own independent parts among helpers.
- **Your models, your accounts.** Use the agents you already have, with your own sign-ins and keys. Bill each Claude Code agent to your plan, the Anthropic API, Amazon Bedrock or Google Vertex AI, and watch your plan's usage windows. Orchestra never swaps your chosen model or provider for another.
- **From idea to code.** Mind map › Design › Plan › Code: agree on the idea, the screens and the plan before anything is built. Or skip straight to a fix.
- **A record that survives.** Every change is an event in a local SQLite store. Close the app or lose the connection, and the record is intact: resume the project and work continues from its last recorded state. Actions that might already have happened are never repeated blindly.
- **Recovery you control.** A stalled Task is retried, handed to a fresh subagent of another model, or restarted as a clean copy. Orchestra names the next step; you or the Agent take it. Undo a request or a single Task, or go back to an earlier result, with one new commit.
- **Everything that needs you, in one place.** **Needs you** lists what waits on you in every project, earliest deadline first. Leave notes on exact lines of a diff, or mark up a picture of the running app, and send them to the Agent in one message.
- **Safe by default.** Tasks change files in their own Git checkout. Keys stay in Windows Credential Manager. Logs never contain prompts, code or paths. Orchestra sends no telemetry.
- **Real tools for agents.** Browser automation, Lighthouse audits, Windows desktop control, code intelligence and Semgrep ship with Orchestra, for when the agents' own tools aren't enough.

## How it works

```mermaid
flowchart LR
    you(["You"]) -- "chat" --> agent["Agent<br/>project lead"]
    agent -- "files Tasks" --> tasks[("Tasks")]
    tasks -- "one fresh subagent each" --> subs["Subagents<br/>Claude Code · Codex · Ollama · …"]
    subs -- "commit in their checkout" --> repo[("Your Git repository")]
    subs -- "submit results" --> orch["Orchestra<br/>checks · merge · record"]
    orch -- "request settled" --> agent
    agent -- "outcomes" --> you
```

You decide what to build and approve plans. The Agent decides how to split the work and who does it. Subagents do the work and report. Orchestra checks permissions, records everything and runs the bookkeeping; it never invents work or chooses an owner. [Read more](docs/concepts/how-orchestra-works.md)

## Quick start

Orchestra runs on x64 Windows 11, or x64 Windows 10 version 2004 or later.

### Install on Windows

**[Download the Windows portable ZIP](https://github.com/nkgoli/Orchestra-public/releases/latest/download/Orchestra-windows-x64.zip)** or let setup download it for you. This is an unsigned preview. In 64-bit PowerShell, run the command below. If you already downloaded the ZIP, run it from that folder.

```powershell
irm https://raw.githubusercontent.com/nkgoli/Orchestra-public/main/scripts/install-portable.ps1 | iex
```

Setup checks for updates, verifies the ZIP, extracts the compiled app and adds **Orchestra Portable** to Start. The ZIP includes the agent tools. On first launch the app prepares them locally.

Run setup again or choose **Update Orchestra Portable** from Start for updates. Choose **Uninstall Orchestra Portable** to remove the app and keep your project history. [Install, update and uninstall](docs/get-started/install.md#install-the-windows-portable-zip)

### Build from source

To compile **Orchestra Development** on your computer, run this command in PowerShell. It installs the missing build tools, builds the app and opens it. [Source build details](docs/get-started/install.md#install-with-one-command)

```powershell
irm https://raw.githubusercontent.com/nkgoli/Orchestra-public/main/install.ps1 | iex
```

### Open your first project

1. Choose **File → New project**, or **File → Open folder…** for an existing app. A new project opens on its guided start; a folder with code opens in **Project Chat**.
2. If the Agent has no model yet, select **Connect** on the first screen and choose one.
3. Describe what you're building and follow the steps, skipping any you don't need. For a quick change, select **Leave the guide** and ask in **Project Chat**.

In **Project Chat**, select **Approve for me** next to **+** to manage [automatic tool approvals for this project](docs/guides/working-with-the-agent.md#tool-permissions).

[Your first project](docs/get-started/first-project.md) walks through it.

## Documentation

| Section | Pages |
| --- | --- |
| **Get started** | [Install](docs/get-started/install.md) · [Your first project](docs/get-started/first-project.md) · [From idea to plan](docs/get-started/idea-to-plan.md) |
| **Concepts** | [How Orchestra works](docs/concepts/how-orchestra-works.md) · [Agents and Tasks](docs/concepts/agents-and-tasks.md) · [Project flow](docs/concepts/project-flow.md) · [Workspaces and Git](docs/concepts/workspaces-and-git.md) · [Recovery](docs/concepts/recovery.md) |
| **Guides** | [Project overview](docs/guides/project-overview.md) · [Team and models](docs/guides/team-and-models.md) · [Working with the Agent](docs/guides/working-with-the-agent.md) · [Design mode](docs/guides/design-mode.md) · [Review project assets](docs/guides/review-game-assets.md) · [Plans and review](docs/guides/plans-and-review.md) · [Review and ship](docs/guides/review-and-ship.md) · [Tools and MCP](docs/guides/tools-and-mcp.md) · [Phone access](docs/guides/phone-access.md) · [Remote machines](docs/guides/remote-machines.md) |
| **Reference** | [Settings](docs/reference/settings.md) · [Limits](docs/reference/limits.md) · [Command line](docs/reference/cli.md) · [Keyboard shortcuts](docs/reference/keyboard-shortcuts.md) · [Bundled tools](docs/reference/bundled-tools.md) · [Data and storage](docs/reference/data-and-storage.md) · [Glossary](docs/reference/glossary.md) |
| **Architecture** | [Overview](docs/architecture/overview.md) · [Request lifecycle](docs/architecture/request-lifecycle.md) · [Events and state](docs/architecture/events-and-state.md) · [Agent runtime](docs/architecture/agent-runtime.md) · [Security model](docs/architecture/security-model.md) |
| **Help** | [Troubleshooting](docs/troubleshooting.md) · [FAQ](docs/faq.md) |

## Your data

Orchestra keeps project history, logs and delivered files in `%USERPROFILE%\.orchestra`, and Task checkouts in a `.orchestra` folder inside each project. A model provider or tool server you connect receives the context its work needs; nothing else leaves your computer unless you ask. [Data and storage](docs/reference/data-and-storage.md) · [What leaves your computer](docs/architecture/security-model.md#what-leaves-your-computer)

## Contributing and security

- [Development setup](DEVELOPMENT.md): build, test and run from source.
- [Contributing](CONTRIBUTING.md): how changes are proposed, checked and reviewed.
- [Security policy](SECURITY.md): report a vulnerability privately.

## License

Orchestra's own code is licensed under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`). Third-party tools, themes and design templates retain their own licenses. Their notices are included alongside each component.
