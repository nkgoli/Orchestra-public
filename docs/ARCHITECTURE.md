# How Orchestra works

Orchestra runs a React desktop interface and a local service on Windows. The service keeps the project history, delivers messages and supervises agent work. The project lead is the agent you choose to talk to. It can answer in chat or assign a task to a subagent from one of the profiles you configured. [Feature guide](FEATURES.md) · [Your first project](FIRST_PROJECT.md)

```mermaid
flowchart LR
    Desktop["Desktop UI"] -->|Authenticated loopback HTTP| Service["Local service"]
    Service -->|Server-Sent Events| Desktop
    Service <--> History["SQLite project history"]
    Service <--> Runtime["Agent runtime"]
    Runtime -->|Task edits| Checkout["Git checkout"]
```

## Follow one request

Suppose you ask the lead to add a search box and deliver a short test report.

1. **Chat records the request.** The desktop gets connection details from the native shell and sends the message with its project, channel and a key identifying this send. The service checks access and appends the message before delivering it to the lead. If the acknowledgement gets lost, retrying the same send can recover the original message. [Desktop chat client](../app/src/client/live-cockpit.ts) · [Message route](../service/src/transport/collaboration-routes.ts)
2. **The lead decides how to do the work.** It can delegate the search-box change with a named profile, instructions, file scope and completion criteria. The service records that assignment. When the task starts, the runtime receives the context and tools for that attempt. The Agent Client Protocol (ACP) host connects the service to supported coding agents. [Delegation commands](../service/src/application/manager-mcp-controller.ts) · [ACP backend](../service/src/infrastructure/runtime/acp-agent-backend.ts)
3. **The subagent returns its result.** A source-writing task uses its assigned checkout and submits the commit it produced. The service checks the submission and integrates eligible changes into the bound project's target branch. A merge conflict needs resolution. An assignment that requires review waits for its recorded decision. A push to a remote is a separate operation. [Git workspace](../service/src/infrastructure/runtime/local-project-git-workspace.ts) · [Task executor](../service/src/infrastructure/runtime/local-coding-agent-work-executor.ts)
4. **The desktop shows what the service recorded.** Server-Sent Events (SSE) tell the client when the project has changed. It fetches the updated project view and can restart the event stream from a saved position. You can reopen a task to read its details after the chat has moved on. [Live client](../app/src/client/live-cockpit.ts) · [Task detail route](../service/src/transport/task-detail-routes.ts)

## Where the results live

| What you want to find | Where Orchestra keeps it |
| --- | --- |
| The original request, task assignment and submission | The service stores project events in `orchestra.db` under the Orchestra data folder, which defaults to `%USERPROFILE%\.orchestra`. It builds the desktop's project view from those records. [Service setup](../service/src/composition/sidecar/runtime.ts) |
| The search-box implementation | Git holds the committed source. Parallel writing tasks from one delegation can share a checkout and branch, with each task responsible for its assigned paths. A findings-only task can read the repository in place. [Delegation](../service/src/application/manager-mcp-controller.ts) |
| A test report delivered as a file | A task can submit files as **Output**. The service stores a revision of the submitted files and associates it with the task submission. Selecting an accepted revision as the project's current Output is a separate decision. [Project Output service](../service/src/application/project-output-service.ts) |

## Recovery and remote access

After a service restart, Orchestra checks saved assignments and attempt records to see which work can resume. For example, if an agent's provider was unavailable before execution began, the service can retry starting the same assignment within its recorded limit. If the executor already ran and the outcome is uncertain, recovery reports that uncertainty and avoids repeating the operation. [Task activation](../service/src/application/managed-task-activation-service.ts) · [Recovery coordinator](../service/src/application/task-recovery-coordinator.ts)

A connected model or tool can receive the context for its assignment. The project also supports two kinds of remote access.

- **Phone access** pairs a browser with one project's chat. The desktop opens an outbound connection to a gateway, which can see the chat content it relays. The local service checks the pairing before applying an action such as sending a message. [Phone access](REMOTE_CHAT.md) · [Local chat router](../service/src/infrastructure/remote-chat/local-router.ts)
- **Remote workers** run agent work on a separately paired computer. The originating service authorizes the worker and the project context it receives, and verifies signed results returned from the worker. [Remote execution setup](../service/src/composition/sidecar/installed-remote-execution.ts)

## Source map

| Area | Start here when changing |
| --- | --- |
| [Desktop UI](../app/src/) | Project chat, team setup, designs, previews and other React views |
| [Native shell](../app/src-tauri/) | Tauri window and tray, Windows credential prompts and local service startup |
| [Service](../service/src/) | HTTP endpoints in `transport`, project operations in `application`, state rules in `domain`, storage and runtime adapters in `infrastructure`, and their wiring in `composition` |
| [Agent integrations](../integrations/acp/) | ACP host, provider adapters and packaged agent tools |
| [Runner](../runner/) | Rust worktree and process execution, monitoring and cleanup |
| [Contracts](../schemas/) | JSON schemas, HTTP descriptions and wire validators shared by desktop and service |
| [Testkit](../testkit/) | Deterministic fakes and scenario fixtures for exercising those boundaries |
