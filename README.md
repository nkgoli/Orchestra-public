# Orchestra

**Build software with a team of AI coding agents, on your own computer.**

Orchestra is a Windows desktop app. Describe what you want in chat. The **Agent**, your project lead, plans the work, splits it into Tasks and hands each Task to a **subagent** running a model you chose: Claude Code, Codex, GitHub Copilot, a local Ollama model or any OpenAI-compatible API. Every message, Task, change and check is recorded on your computer, so you can always see what happened and why.

[Install](docs/get-started/install.md) · [First project](docs/get-started/first-project.md) · [Documentation](docs/README.md) · [How it works](docs/concepts/how-orchestra-works.md) · [Architecture](docs/architecture/overview.md)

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

Orchestra runs on x64 Windows 11, or x64 Windows 10 version 2004 or later. Open PowerShell and run:

```powershell
irm https://raw.githubusercontent.com/nkgoli/Orchestra-public/main/install.ps1 | iex
```

This installs any build tools you're missing, builds the app and its local service, downloads the agent tools and opens **Orchestra Development**. The first time takes a while. [What it installs](docs/get-started/install.md#install-with-one-command). Then:

1. Choose **File → New project**, or **File → Open folder…** for an existing app. A new project opens on its guided start; a folder with code opens in **Project Chat**.
2. If the Agent has no model yet, select **Connect** on the first screen and choose one.
3. Describe what you're building and follow the steps, skipping any you don't need. For a quick change, select **Leave the guide** and ask in **Project Chat**.

In **Project Chat**, select **Approve for me** next to **+** to manage [automatic tool approvals for this project](docs/guides/working-with-the-agent.md#tool-permissions).

[Your first project](docs/get-started/first-project.md) walks through it. If you have a signed release, see [Install a signed release](docs/get-started/install.md#install-a-signed-release).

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
