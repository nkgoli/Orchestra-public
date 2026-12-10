# How Orchestra works

The desktop displays projects and sends user commands. A local service records those commands and supervises the agent processes that carry them out. The service keeps project state when a window closes or a runtime reconnects.

## From chat to a result

1. The React client sends a project message over authenticated loopback HTTP. The local service stores it and delivers it to the project lead.
2. The lead can reply directly or assign a task to one of the project’s configured subagent profiles. The profile selects the provider and model. A managed runtime receives the task instructions and the context needed for the assignment.
3. Work that changes source uses a Git checkout. Agents can also produce local documents and other output. Their tool calls, status updates and submission receipts return through the service.
4. The desktop receives live updates over Server-Sent Events. Chat, Work and Preview present the saved result, changed files and running previews. Reloading a view reads the project’s stored state.

## Source map

| Area | Responsibility |
| --- | --- |
| [Desktop UI](../app/src/) | React views for chat, team setup, project history, designs and previews |
| [Native shell](../app/src-tauri/) | Tauri window and tray, secure credential entry, service startup and native integrations |
| [Service](../service/src/) | Project commands, durable state, task scheduling, runtime supervision and HTTP endpoints |
| [Agent integrations](../integrations/acp/) | Agent Client Protocol host, provider adapters and packaged tool definitions |
| [Runner](../runner/) | Worktree management and process execution |
| [Contracts](../schemas/) | JSON schemas, HTTP descriptions and shared wire validators |
| [Testkit](../testkit/) | Deterministic fakes and shared scenario fixtures |

The service keeps records under the user’s Orchestra data folder. For remote phone access, a separate gateway relays the paired browser’s chat requests to the same computer. Agent execution and credentials remain on that computer. [Phone access](REMOTE_CHAT.md)
