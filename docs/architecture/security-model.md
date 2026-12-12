# Security model

Orchestra runs AI agents that read and change code on your computer. This page explains what it protects, where its trust boundaries are, how it handles credentials, and what leaves your machine. To report a vulnerability, see [SECURITY.md](../../SECURITY.md).

## Trust boundaries

```mermaid
flowchart TB
    subgraph pc ["Your Windows computer"]
        subgraph appb ["Orchestra app"]
            ui["Desktop UI<br/>strict content policy"]
            shell["Native shell<br/>secure prompts"]
        end
        vault[("Windows Credential Manager")]
        service["Local service<br/>loopback only, authenticated"]
        host["Agent runtime host"]
        agents["Agent processes<br/>in Windows job objects"]
        tools["Bundled MCP servers<br/>per-launch credential"]
        repo[("Project folder<br/>and checkouts")]
    end
    providers["Model providers<br/>and agent services"]
    yourmcp["MCP servers you add"]
    gateway["Phone gateway<br/>you run it"]
    worker["Remote worker<br/>you pair it"]

    ui -- "session handshake" --> service
    shell -- "secrets never<br/>reach the UI" --> vault
    service == "chat for<br/>your phone" ==> gateway
    service == "authorized context;<br/>signed results back" ==> worker
    service --> host --> agents
    agents --> tools
    agents --> repo
    agents == "prompts and context" ==> providers
    agents == "tool calls" ==> yourmcp
```

Thick arrows cross a boundary you control: data goes to a provider, server or computer you chose to connect.

## What Orchestra protects

- **Your credentials.** You enter provider keys and other secrets in a native Windows prompt, never in the web interface. The native shell stores them in Windows Credential Manager and clears its buffers after use. The UI only ever sees that a credential exists, never its value.
- **The local service.** It listens on the loopback interface only, and every request must come from a session established through the native shell's handshake. The `orchestra` command uses the same handshake. Its session never appears on a command line, in an environment variable, in output or in a file.
- **Your work.** Orchestra never discards uncommitted or untracked files, never pushes unless you ask, and merges only results that pass the checks you chose. See [Workspaces and Git](../concepts/workspaces-and-git.md).
- **The record.** Every command is authenticated, validated and recorded. Agents act only through typed tools, and each call is checked against the Task it belongs to. See [Events and state](events-and-state.md).
- **What waits on you.** **Needs you** reads each project's requests through your local session only. An item names the request, its owner and its deadline, never commands, paths, file previews or answer choices. Opening one reads the project again and answers nothing, and reading the list never starts a tool request's decision window or its automatic approval.

## Who has authority

| Actor | Can | Can't |
| --- | --- | --- |
| **You** | Everything: send requests, author Tasks, approve, allow or deny tool requests or approve them for a whole project, pause, stop, reset, change settings and limits | — |
| **The Agent** | File, retry, restart, accept or reject Tasks; read the project; write designs and plans; ask you questions | Decide its own phase reviews, plan changes or takeovers; change limits; act outside its tools |
| **A subagent** | Work on its one Task: edit its paths, run commands, ask a question, report a blocker, submit a result, start helpers for independent parts | Create Tasks, act on another Task, or continue after its Task was handed over or redefined |
| **An Orchestra helper** | Answer a question from the excerpts it was given, or investigate or edit the files its owner selected, in an isolated folder | Submit or report on the Task, publish, share write paths with another helper, or keep working after its Task is paused |
| **Orchestra** | Record, deliver, supervise, merge valid results and enforce limits | Invent work, choose an owner, retry an uncertain effect, or substitute a provider or model |

## Agents on your computer

Agents run as your Windows user, inside the project's checkouts. Treat them like a collaborator with access to your account: connect providers and tools you trust, and keep secrets out of project files.

- **Permission requests.** When a runtime asks for permission to use a tool, Orchestra shows you the tool, plus the command and working folder when provided. You choose **Allow once**, **Deny** or, when offered, **Allow this turn**, which covers the rest of that agent's Task turn. [Project approval](../guides/working-with-the-agent.md#tool-permissions) applies to eligible tool requests across Tasks and stays on until you turn it off. It is recorded as your choice, stays on this computer and never travels in a project file; an imported project file that carries one is refused. Each automatic approval first checks that the request's Task and owner are still current.
- **Process supervision.** Agent processes run in Windows job objects. Stopping a Task or closing Orchestra ends every process it started.
- **Credential scrubbing.** The launchers of the bundled tools remove provider and Orchestra credentials from the environment before the tool's own code loads.
- **Workspace scope.** The bundled Semgrep scans only inside the Task's workspace and refuses paths outside it.

## Bundled tool servers

Each bundled MCP server starts per launch with a random private credential:

- Its listener rejects any request without that credential before the server sees it.
- The credential is handed over privately. It never appears in saved configuration, the tool inventory or diagnostics, and the server's child processes don't inherit it.
- Usage statistics and analytics are turned off: Windows-MCP's analytics key is forced empty, Semgrep's metrics are off, and Chrome DevTools MCP runs without usage statistics, Chrome UX Report lookups, update checks or configuration discovery.
- The bundled Playwright browser runs headless unless you turn on **Show browser windows** in **Settings → MCP**. Chrome DevTools MCP always runs headless, in a throwaway profile, without `file:` pages.

See [Bundled tools](../reference/bundled-tools.md).

## Designs and previews

Designs are untrusted content: an agent wrote them. A strict scanner checks every saved HTML design and keeps a canonical copy. It allows no scripts, event handlers, web or `data:` addresses, frames, forms or remote styles. Links can only point to other screens, and pictures only to the project's own files. Designs are shown in an isolated window with scripts off and navigation locked, or as pictures. The main window's content policy never changes for them.

**Annotate** captures only the visible Preview, and only when you ask. It never loads the page again or captures your desktop. The picture stays in the app while you highlight, redact and crop it, and only the flattened picture goes with a message you send. Line notes reach the Agent the same way, in a message you send. Each names the file, lines and version it points at, without copying the code.

## What leaves your computer

| Destination | What it receives | When |
| --- | --- | --- |
| The model provider or agent service of each agent you set up | Prompts, the context its assignment needs, and tool results | While that agent works |
| MCP servers you add | Tool calls and their arguments | When an agent uses the tool |
| Git hosting, such as GitHub | Commits and branches | Only when you ask to push |
| Your phone gateway | The chat it relays, which it can read | While phone access is on |
| A paired remote worker | The project context the service authorizes for its Task | While it runs work for you |
| The release feed | An update check | For a signed install from a release |

Orchestra itself sends no analytics. Its diagnostics stay in local logs, and those logs are content-free by design: they hold identifiers and outcomes, never prompts, code, credentials, paths, URLs or model output. A support bundle leaves your computer only if you export and share it.

## Remote access

- **Phone access:** the desktop opens an outbound connection to a gateway you run, so no inbound port opens on your computer. Pairing links are short-lived and single-use. The local service checks the pairing before it applies anything a phone sends. See [Phone access](../guides/phone-access.md).
- **Remote workers:** a paired computer runs agent work for you. The service decides which project context the worker receives, and verifies the signed results it returns. See [Remote machines](../guides/remote-machines.md).

## Related pages

- [Data and storage](../reference/data-and-storage.md): every file Orchestra keeps.
- [Agent runtime](agent-runtime.md): sessions, tools and permissions.
- [SECURITY.md](../../SECURITY.md): reporting a vulnerability.
