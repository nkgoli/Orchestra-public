# Architecture overview

Orchestra is a local-first desktop application. Everything that coordinates the work runs on your Windows computer: a React interface, a native shell, a local service that keeps the project's history, and an agent runtime host that drives the coding agents. Models, external tools and remote access are connections you add.

This page starts with the big picture and narrows down. For the journey of one request through these parts, see [Request lifecycle](request-lifecycle.md).

## System context

```mermaid
flowchart TB
    you(["You"])
    phone(["You, on a phone"])
    orchestra["Orchestra<br/>on your Windows computer"]
    agents["Coding agents and models<br/>Claude Code, Codex, GitHub Copilot, Muse,<br/>OpenCode with Ollama, OpenRouter,<br/>NVIDIA or your own API"]
    mcp["Your MCP servers<br/>external tools and data"]
    git["Git hosting<br/>such as GitHub"]
    gateway["Phone gateway<br/>a server you run"]
    worker["Remote worker<br/>another computer you pair"]

    you -- "chat, approvals, review" --> orchestra
    orchestra -- "prompts, context, tool results" --> agents
    orchestra -- "tool calls" --> mcp
    orchestra -- "push, when you ask" --> git
    orchestra -- "outbound connection" --> gateway
    phone -- "paired browser" --> gateway
    orchestra -- "signed assignments" --> worker
```

Orchestra sends a model the context its assignment needs. Nothing else leaves your computer unless you connect something that receives it. See [Security model](security-model.md) and [Data and storage](../reference/data-and-storage.md).

## Containers

```mermaid
flowchart LR
    subgraph win ["Your Windows computer"]
        subgraph app ["Orchestra desktop app"]
            ui["Desktop UI<br/>React in WebView2"]
            shell["Native shell<br/>Tauri, Rust"]
        end
        service["Local service<br/>Node.js, Fastify"]
        db[("Event store<br/>SQLite: orchestra.db")]
        host["Agent runtime host<br/>Agent Client Protocol"]
        tools["Bundled MCP servers<br/>Browser, desktop, code<br/>and creative tools"]
        runner["Runner<br/>Rust"]
        folders[("Project folder and<br/>Task checkouts")]
    end
    providers["Agent CLIs and<br/>model providers"]

    ui -- "authenticated loopback HTTP" --> service
    service -- "Server-Sent Events" --> ui
    shell -- "starts, supervises,<br/>holds credentials" --> service
    shell -- "secure prompts,<br/>window, tray" --> ui
    service <--> db
    service -- "turns and tool calls" --> host
    host -- "ACP sessions" --> providers
    host -- "per-launch credentials" --> tools
    service --> runner
    runner --> folders
    providers -- "file edits, commands" --> folders
```

| Container | Technology | Responsibility | Start in |
| --- | --- | --- | --- |
| Desktop UI | React, TypeScript, WebView2 | Renders chat, work, code, designs, plans and settings from the service's project view. It never derives state on its own. | [`app/src`](../../app/src/) |
| Native shell | Tauri 2, Rust | Window and tray, native secure prompts, Windows Credential Manager, starting and supervising the service and agent processes | [`app/src-tauri`](../../app/src-tauri/) |
| Local service | Node.js single executable, Fastify | Authenticates every request, records events, applies commands, projects the project view, delivers work and notices, merges results | [`service/src`](../../service/src/) |
| Event store | SQLite through `node:sqlite` | The durable record of every project event, plus the projections built from it | [`service/src/infrastructure/event-store`](../../service/src/infrastructure/event-store/) |
| Agent runtime host | Node.js, Agent Client Protocol | Runs each agent session through its ACP adapter, applies the agent's tool permissions, and serves Orchestra's tools to agents | [`integrations/acp/runtime-host`](../../integrations/acp/runtime-host/) |
| Bundled MCP servers | Node.js and Python packs | Browser testing, audits, desktop control, code navigation, scanning and creative tools, each with its own credential | [`integrations/acp`](../../integrations/acp/) |
| Runner | Rust (`orchestra-runner.exe`) | A native helper the service drives over JSON lines. It allocates worktrees, runs attempt commands under an isolation profile, and reports whether each effect certainly happened, so a lost process never leads to a blind retry. | [`runner`](../../runner/) |
| Contracts | JSON Schema, generated validators | The wire contracts shared by the UI and the service | [`schemas`](../../schemas/) |

## Inside the service

The service follows a layered design. Each layer depends only on the layers below it, and `composition` wires them together:

```mermaid
flowchart TB
    transport["transport<br/>HTTP routes, SSE, MCP endpoints"]
    application["application<br/>use cases: delegation, recovery,<br/>settlement, designs, plans"]
    domain["domain<br/>rules and state transitions:<br/>Tasks, projects, designs, limits"]
    infrastructure["infrastructure<br/>event store, Git, runtimes,<br/>files, remote chat"]
    composition["composition<br/>wiring and startup"]
    transport --> application --> domain
    application --> infrastructure
    infrastructure --> domain
    composition -.-> transport
    composition -.-> application
    composition -.-> infrastructure
```

## Principles the code follows

- **The record is the truth.** Every change is an event in the event store. Views such as the project view are projections built from those events, and they can always be rebuilt. See [Events and state](events-and-state.md).
- **Commands are safe to retry.** Every command carries an idempotency key and the version it expects. A retried command returns its original receipt instead of acting twice.
- **The service is a pipe, not a decision-maker.** It authenticates, validates, records, delivers and supervises. It never invents work, chooses an owner, or advances work on an agent's behalf. See [How Orchestra works](../concepts/how-orchestra-works.md#who-decides-what).
- **The client renders; it never derives.** Counts, ordering and timestamps come from the service. The UI's own state is a cache it can lose.
- **Loopback only.** The UI talks to the service over authenticated HTTP and Server-Sent Events on the local machine, with no shortcuts through native calls.
- **Operating-system code stays in the shell.** Windows-specific code lives only in `app/src-tauri`; the panes are ordinary web code.
- **Diagnostics are content-free.** Logs record identifiers and outcomes, never prompts, code, credentials, paths, URLs or model output.
- **Fakes for everything.** The [`testkit`](../../testkit/) provides deterministic stand-ins for providers, runtimes, clocks and services, so tests exercise real boundaries without the network.

## Technology

| Area | Technology |
| --- | --- |
| Desktop | Tauri 2, Rust 1.88, WebView2, React 19, TypeScript, Vite |
| Editor and views | CodeMirror 6, Puck (block designs), Shiki |
| Service | Node.js 22, Fastify, `node:sqlite`, packaged as a single executable |
| Agents | Agent Client Protocol (ACP), Model Context Protocol (MCP) |
| Bundled tools | Playwright MCP with Chrome for Testing, Chrome DevTools MCP, Windows-MCP, Serena with the TypeScript language server, Semgrep and the [five creative servers](../reference/bundled-tools.md) |
| Packaging | MSIX with App Installer updates, signed release manifests |

## Source map

| Area | Start here when changing |
| --- | --- |
| [Desktop UI](../../app/src/) | Project chat, team setup, designs, previews and other React views |
| [Native shell](../../app/src-tauri/) | Tauri window and tray, Windows credential prompts and local service startup |
| [Command line](../../app/src-tauri/cli/) | The `orchestra` terminal command |
| [Service](../../service/src/) | HTTP endpoints in `transport`, project operations in `application`, state rules in `domain`, storage and runtime adapters in `infrastructure`, and their wiring in `composition` |
| [Agent integrations](../../integrations/acp/) | ACP host, provider adapters and packaged agent tools |
| [Runner](../../runner/) | Rust worktree and process execution, monitoring and cleanup |
| [Contracts](../../schemas/) | JSON schemas, HTTP descriptions and wire validators shared by desktop and service |
| [Testkit](../../testkit/) | Deterministic fakes and scenario fixtures for exercising those boundaries |
| [Phone gateway](../../deploy/remote-chat-gateway/) | The self-hosted relay for phone access |

## Read next

- [Request lifecycle](request-lifecycle.md): one request from chat to a merged result, as sequence diagrams.
- [Agent runtime](agent-runtime.md): how agents run, what tools they get and how prompts are built.
- [Events and state](events-and-state.md): the event store, projections and safe retries.
- [Security model](security-model.md): trust boundaries, credentials and authority.
