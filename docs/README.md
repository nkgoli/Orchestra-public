# Orchestra documentation

Orchestra is a Windows desktop app for building software with a team of AI coding agents. You talk to one **Agent**, the project lead. It plans the work, splits it into Tasks and hands each Task to a **subagent** running a model you chose. Orchestra keeps the record on your computer: every message, Task, change and check.

## Find your way

| I want to… | Read |
| --- | --- |
| Install Orchestra or build it from source | [Install](get-started/install.md) |
| Check what needs attention or reuse a workflow | [Project overview](guides/project-overview.md) |
| Make my first change with the agents | [Your first project](get-started/first-project.md) |
| Turn an idea into screens, a plan and code | [From idea to plan](get-started/idea-to-plan.md) |
| Understand who decides what | [How Orchestra works](concepts/how-orchestra-works.md) |
| Choose models for my team | [Team and models](guides/team-and-models.md) |
| See what waits on me in every project | [Answer what waits on you](guides/working-with-the-agent.md#answer-what-waits-on-you) |
| Show the Agent exactly what to change | [Line notes](guides/review-and-ship.md#send-one-review-across-files) and [Annotate](guides/review-and-ship.md#annotate-the-visible-preview) |
| Get a stuck Task moving | [Recovery](concepts/recovery.md) and [Troubleshooting](troubleshooting.md) |
| Know where my data lives | [Data and storage](reference/data-and-storage.md) |
| Know what leaves my computer | [Security model](architecture/security-model.md#what-leaves-your-computer) |
| Use Orchestra from a terminal | [Command line](reference/cli.md) |
| Change a retry count, timeout or size | [Limits](reference/limits.md) |
| Work on Orchestra's own code | [Development setup](../DEVELOPMENT.md) and [Contributing](../CONTRIBUTING.md) |

## Get started

- [Install](get-started/install.md): requirements, a signed release or a source build, and the agents you need.
- [Your first project](get-started/first-project.md): connect the Agent, ask for one change and check the result.
- [From idea to plan](get-started/idea-to-plan.md): map an idea, design its screens, approve a plan and build it.

## Concepts

- [How Orchestra works](concepts/how-orchestra-works.md): the mental model, who decides what, and the life of a request.
- [Agents and Tasks](concepts/agents-and-tasks.md): the Agent, subagent profiles and helpers, how the next Task uses earlier work, the Task lifecycle and how results settle.
- [Project flow](concepts/project-flow.md): Mind map › Design › Plan › Code.
- [Workspaces and Git](concepts/workspaces-and-git.md): where Tasks change files and how changes come back.
- [Recovery](concepts/recovery.md): automatic retries, the recovery ladder and the controls you have.

## Guides

- [Project overview](guides/project-overview.md) covers health, knowledge, execution planning, saved workflows and releases.

- [Team and models](guides/team-and-models.md): set up the Agent and subagent profiles, give profiles roles, connect providers, and choose billing and models.
- [Working with the Agent](guides/working-with-the-agent.md): write requests, attach files, point at what you mean, steer work, answer questions and see where time went.
- [Design mode](guides/design-mode.md): templates, themes, Click through, devices, pointing and pictures.
- [Plans and review](guides/plans-and-review.md): read, edit and approve plans; review each phase.
- [Review and ship](guides/review-and-ship.md): checks and their order, line notes, changes and undo, Preview and Annotate, deliverables and GitHub.
- [Create interactive lessons, reports, presentations and printable models](guides/tools-and-mcp.md#create-a-lesson-document-deck-dashboard-workflow-or-printable-model) with the optional Studio tools.
- [Review project assets](guides/review-game-assets.md) explains image, audio, video and 3D feedback, comparison and approval before implementation.
- [Tools and MCP](guides/tools-and-mcp.md): bundled tools, your own MCP servers and the agents' own tools.
- [Phone access](guides/phone-access.md): use Project Chat from your phone.
- [Remote machines](guides/remote-machines.md): let another computer's agents run Tasks.

## Reference

- [Settings](reference/settings.md): every Settings tab and what it controls.
- [Limits](reference/limits.md): all 127 adjustable limits, their defaults and ranges.
- [Command line](reference/cli.md): the `orchestra` command, its options and exit codes.
- [Keyboard shortcuts](reference/keyboard-shortcuts.md): project search, menus, chat, code, review, panels and Settings.
- [Bundled tools](reference/bundled-tools.md): the tool servers that ship with Orchestra, their versions and protections.
- [Data and storage](reference/data-and-storage.md): the data folder, project folders, credentials, logs and backups.
- [Glossary](reference/glossary.md): the terms used in the app and these docs.

## Architecture

- [Overview](architecture/overview.md): the system, its containers and the principles behind them.
- [Request lifecycle](architecture/request-lifecycle.md): a request from your message to a merged result, as sequence diagrams.
- [Events and state](architecture/events-and-state.md): the event store, projections, fences and effect certainty.
- [Agent runtime](architecture/agent-runtime.md): runtimes, sessions, prompts and tools.
- [Security model](architecture/security-model.md): trust boundaries, authority and what leaves your computer.

## Help

- [Troubleshooting](troubleshooting.md): symptoms, causes and fixes, and how to collect diagnostics.
- [FAQ](faq.md): short answers to common questions.
- [Security policy](../SECURITY.md): how to report a vulnerability.

For AI tools, [llms.txt](../llms.txt) lists every page with a one-line description.
