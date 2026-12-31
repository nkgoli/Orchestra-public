# Agent runtime

Orchestra doesn't contain a model. It drives existing coding agents through the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) and gives them Orchestra's own tools through the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/). This page explains how agent sessions run, how their prompts are built and which tools each role receives.

## Runtimes

| Runtime | How Orchestra runs it |
| --- | --- |
| **Claude Code** | Your installed Claude Code, through its ACP adapter. You sign in and out from its card in **Settings → Agents**. |
| **Codex** | Your installed Codex, through its ACP adapter. You sign in and out from its card in **Settings → Agents**. |
| **GitHub Copilot** | Through its ACP support. It keeps its built-in servers and your MCP configuration. |
| **Muse** | Through its ACP adapter. |
| **OpenCode** | Runs models from **Ollama**, **OpenRouter**, **NVIDIA** and any OpenAI-compatible API you add, such as an API account with your own base URL |

Claude Code and Codex always run from your own installation, with your own sign-in. Orchestra never substitutes another program, provider or model. If a saved agent's runtime becomes unavailable, Orchestra reports that and starts nothing for it until you choose another.

A Claude Code agent's [billing](../guides/team-and-models.md#billing-for-claude-code) reaches Claude Code only as its own settings in the runtime host's environment. **Anthropic API** points Claude Code to a separate configuration folder in the data folder, where its Console sign-in lives. **Amazon Bedrock** and **Google Vertex AI** pass the region and the profile or project, and Claude Code reads your cloud credentials itself. No key or token crosses. A billing choice is part of the conversation's identity, so a conversation never resumes under another account. [Runtime host settings](../../service/src/infrastructure/runtime/managed-acp-runtime-host.ts)

```mermaid
flowchart LR
    service["Local service"] --> host["Agent runtime host"]
    host --> claude["Claude Code<br/>ACP adapter"] --> cc["Your installed<br/>Claude Code"]
    host --> codex["Codex<br/>ACP adapter"] --> cx["Your installed<br/>Codex"]
    host --> copilot["GitHub Copilot"]
    host --> muse["Muse"]
    host --> opencode["OpenCode"] --> models["Ollama, OpenRouter,<br/>NVIDIA, your API"]
    shell["Native shell"] -. "supervises in a<br/>Windows job object" .-> host
```

The native shell starts agent processes inside Windows job objects, so closing Orchestra or stopping a Task ends every process it started. [Runtime host](../../integrations/acp/runtime-host/) · [ACP backend](../../service/src/infrastructure/runtime/acp-agent-backend.ts)

## Sessions

**The Agent keeps two sessions** with the same model in the same workspace:

- **The conversation session** talks with you. It reads the project and forwards your requests.
- **The project session** coordinates the work. It files Tasks, reviews results and makes every change.

The two have separate queues. A long review never delays a reply to you, and a quick question never interrupts coordination.

**Each subagent has one session for its Task.** The session lasts across retries, so a retried subagent continues with everything it learned. It ends when the Task settles.

## How prompts are built

Every session starts with **standing instructions**: the rules shared by every session of that role and runtime. They go into the runtime's system channel: Claude Code's appended system prompt, Codex's developer instructions, or OpenCode's instruction file.

A subagent's first prompt continues with:

1. The instructions from its profile.
2. The **assigned Task**: its goal, bullets, done-when, checks, paths, dependencies and artifacts.
3. Notes from earlier attempts, if any.
4. Earlier work it can build on: results from its dependencies and reviews, relevant saved notes and, when space remains, completed work on the same files or subject. Findings whose files changed since are withheld. See [How the next Task uses earlier work](../concepts/agents-and-tasks.md#how-the-next-task-uses-earlier-work).
5. Any designs or inputs the Task cites, such as a screen's outline or an attached image.
6. The repository's own rules.

A retry in the same conversation sends only what changed: new attempt notes, a patch to the brief, and new images. When a runtime compacts or replaces a conversation, the next turn sends the complete prompt again.

The Agent's turns carry a compact **overview** of the project's state. Source files and Git history aren't included; the Agent reads them on demand.

## How the Agent catches up

When a Task update wakes the Agent, the current owner, Task version and reason for waiting travel with the update if available. The Agent can use the matching message, submission or receipt identifier to act directly. Under a tight context budget, unrelated summaries leave first. The Agent can still request details when the decision needs them.

On startup and reconnect, readiness is specific to the provider and the machine running it. Another machine becoming ready cannot resume a turn on this one. Local model capacity is shared across projects using the same server.

## Knowledge and execution planning

Open **Project overview → Knowledge & planning** to inspect the project's current observations. **Refresh** reads saved state on this computer. Opening this view never scans the repository, starts a model or changes work.

- Architecture comes from current diagrams and their component references.
- Decisions include accepted requirements and completed decision Tasks. Constraints and configured project checks describe conventions.
- Open blockers, failed checks and evidence that no longer matches its check version appear under known issues.
- With the built-in memory provider, short notes with keys starting with `architecture-`, `decision-`, `convention-` or `issue-` can supply additional context. Notes retain their source and verification status. A disputed note enters an Agent's brief only through an explicit citation or a query match. A resolved Task's issue note leaves the current brief. Files and reports remain available through their existing retrieval tools.

The Agent gets a compact version made from the latest records on each coordination turn. Explicit citations and relevant matches take precedence over standing notes. The service omits optional suggestions first when space is tight.

**Execution plan** proposes a batch of independent Tasks using priority, remaining dependency chains and available slots. It checks prerequisites, current ownership, declared paths, local model waits and review boundaries. A paused owner, inactive project or known runtime problem also appears as a wait. Select a Task to open its details. A missing or conflicting source limits the suggestion. Suggestions reserve no resources. The Agent still decides what to start, and normal dispatch checks still apply.

A label such as **Chain ~8m (min 2 samples/step)** estimates the work in a Task and its longest downstream path. Each step draws on at least two comparable completed Tasks in this example. Orchestra uses the median elapsed time from assignment or the last prerequisite submission, whichever came later, to the owner's submission. This includes queue and tool waits. Matches require the same project, profile, Task kind and comparable execution settings. Reopened, reassigned and failed work is excluded.

**Unmatched** counts steps that use the project median. With no matching history, Orchestra falls back to counting steps. Estimates describe whole Tasks and can include time already spent on an active Task. They are approximate and give no guaranteed finish time. Refresh the view to see changes after completions, failures or cancellations.

## Tools by role

Orchestra serves each role a different set of tools over MCP. A tool call is a typed command: it is validated, recorded and refused with a reason when it isn't allowed.

| Role | Tools (examples) |
| --- | --- |
| **The Agent** | `get_work`, `delegate_work`, `retry_work`, `restart_work`, `accept_work`, `request_changes`, `ask_human`, `read_project_context`, `plan_read`, `plan_propose`, `plan_edit`, `diagram_read`, `design_read`, `design_write`, `design_screen_edit`, `design_from_template`, `design_themes`, `artifact_list` |
| **A subagent** | Its Task updates: a question, a blocker or its completion, and `task_helpers` to start helpers. Design, research, collaboration and image tools such as `generate_image` are added only when its Task needs them. |
| **Both** | `take_desktop` and `release_desktop` to take turns controlling the Windows desktop |

Agents use their own tools first for web search, reading pages, desktop control and Windows automation. For Orchestra component tools, agents use the [provider selected in Settings](../guides/tools-and-mcp.md#replace-a-built-in-component). The bundled servers are the defaults. See [Bundled tools](../reference/bundled-tools.md).

### Helpers

A Task's owner can split independent parts of its Task among helpers, and stays responsible for the whole Task:

1. **Its runtime's own subagents first.** They share the owner's checkout, paths and permissions, and the provider runs them.
2. **Orchestra helpers when those can't start the work.** `task_helpers` starts up to three, of the owner's own profile: the same model, provider and account. The owner says why the runtime's own subagents can't do it. A question goes to a reader with non-secret excerpts and no checkout. An investigation or an edit runs in an isolated folder with selected files, and a job can wait for up to two earlier jobs and receive their findings and selected edits. If one fails, the jobs waiting for it are skipped.
3. **Another profile only when needed.** That's a configured Designer or Code reviewer, or a profile you asked for on that Task, which the Agent records.

Helpers can't share write paths, submit the Task or publish. The owner reviews their patches, applies the ones it accepts, checks the combined result and submits once. Orchestra helpers count against **Subagents at once**, queued Tasks go first, and an attempt starts one batch. Pausing the Task or ending its session stops them. Orchestra records each helper turn it starts, with its profile, mode, outcome and duration but no content, and the Task's **Timing and helpers** shows them. A runtime's own subagents don't appear there.

## Permissions

When an agent wants to use a tool that needs permission, Orchestra shows the request, with the tool, the command and the working folder when provided:

- **Allow once** allows this request.
- **Deny** refuses it.
- **Allow this turn**, when offered, allows that agent's tool requests for the rest of its current Task turn.

**Approve for this project** approves eligible tool requests from every agent working on the project's Tasks, until you turn it off. Open it with **Approve for me** next to **+** in Project Chat, or in [Settings → Tool approvals](../reference/settings.md#tool-approvals).

The service lists the requests of active Tasks itself, so a decision applies even while the window shows another project or is minimized. With project approval off, an unanswered eligible request uses **Allow this turn** after your wait time. Each automatic approval first checks that the request's Task and owner are still current, and a paused Task or a new owner cancels it.

Agents can't grant themselves authority. A subagent can't create Tasks, and no agent can change Orchestra's limits.

## Limits that shape a session

| Limit | Default | Where to change it |
| --- | --- | --- |
| Subagents at once | 6 | **Settings → Limits** |
| Model requests per minute | 60 | **Settings → Limits** |
| Longest agent turn | 24 hours | **Settings → Limits** |
| Shell command timeout | 120 seconds | **Settings → Limits** |
| Subagent starting brief | 64 KiB | **Settings → Limits** |
| Token budgets | Per execution and per project | **Settings → Token budget** |

See [Limits](../reference/limits.md) for the complete list.

## Related pages

- [Security model](security-model.md): credentials, isolation and authority.
- [Team and models](../guides/team-and-models.md): choosing runtimes and models.
- [Tools and MCP](../guides/tools-and-mcp.md): connecting more tools.
