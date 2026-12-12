# Glossary

Terms used in the app and these docs, in alphabetical order.

| Term | Meaning |
| --- | --- |
| **ACP** | [Agent Client Protocol](https://agentclientprotocol.com). Orchestra drives every agent program, such as Claude Code or Codex, over ACP. See [Agent runtime](../architecture/agent-runtime.md). |
| **Agent** | The project lead you talk to in Project Chat. It plans, files Tasks, assigns each one to a subagent profile and reviews the results. Each project has one. |
| **Annotate** | Capturing the visible Preview to mark it up with **Highlight**, **Redact** and **Crop**, or to compare it with a saved design. Only the marked picture goes with a message you send. See [Annotate the visible Preview](../guides/review-and-ship.md#annotate-the-visible-preview). |
| **Artifact** | Something the project keeps: inputs, deliverables, evidence, research, assets, mind maps, designs, plans and diagrams. The **Artifacts** menu (**Alt+A**) lists them at their latest version. |
| **Artifact policy** | What a Task may produce: **Evidence only**, **Workspace changes** or **Project output**. |
| **Billing** | Which account pays for a Claude Code agent's work: **Claude Code's sign-in** (the default), **Anthropic API**, **Amazon Bedrock** or **Google Vertex AI**. See [Billing for Claude Code](../guides/team-and-models.md#billing-for-claude-code). |
| **Bundled tools** | The tool servers that ship with Orchestra: Playwright, Chrome DevTools, Windows-MCP, Serena and Semgrep. Agents use their own tools first. See [Bundled tools](bundled-tools.md). |
| **Check** | A command, such as a test, lint or build, that runs on every submitted result. Checks run in list order unless you let one run alongside the previous check or after chosen prerequisites. You set checks in **Settings → Checks**. |
| **Checkout** | The working copy where a request's Tasks change files, under the project's `.orchestra` folder. A request's writing Tasks share one checkout and branch. See [Workspaces and Git](../concepts/workspaces-and-git.md). |
| **Data folder** | `%USERPROFILE%\.orchestra`, where Orchestra keeps its database, logs and delivered files. See [Data and storage](data-and-storage.md). |
| **Deliverable** | A file a Task delivered, such as a report. Open it from **Artifacts → Deliverables**. |
| **Dependency** | A Task that must finish before another Task starts. A dependent Task starts from its dependency's committed result. |
| **Design** | A set of linked screens in HTML and CSS, kept with every revision. See [Design mode](../guides/design-mode.md). |
| **Diagnostic ID** | The identifier an error message shows. It finds the matching records in the logs, and a support bundle collects the records around it. |
| **Effect certainty** | Whether Orchestra knows an action took effect, didn't, or might have. After a crash, uncertain effects are never repeated blindly. See [Events and state](../architecture/events-and-state.md). |
| **Event store** | The SQLite database, `orchestra.db`, that records every change as an event. Everything you see is computed from it. |
| **Evidence** | Check results and other proof of what a Task did. Open it from **Artifacts → Evidence**. |
| **Feature tree** | The plan as the guided start shows it: phases, each holding the Tasks that build it. See [Project flow](../concepts/project-flow.md#the-guided-start). |
| **Fence** | A check that refuses an out-of-date command, such as an update from a subagent whose Task was handed to someone else. |
| **Flag** | A marker on a Task beside its state: **Waiting**, **Blocked**, **At risk** or **Stale**. See [Agents and Tasks](../concepts/agents-and-tasks.md). |
| **Guided start** | The screens a new or imported project starts on: describe it for a mind map, give it a look, design the Home screen and then the rest, grow the feature tree and start the build. Every step can be skipped. See [Project flow](../concepts/project-flow.md#the-guided-start). |
| **Helper** | A worker that a Task's owner starts for an independent part of its Task: its runtime's own subagents first, then up to three Orchestra helpers of its own profile. Helpers can't submit or publish; the owner checks the combined result and submits it. See [Agents and Tasks](../concepts/agents-and-tasks.md#subagent-profiles). |
| **Input** | A file you attached to a message. Open it from **Artifacts → Inputs**. A Task that cites an input gets a copy when it starts. |
| **Limit** | An adjustable number such as a retry count, timeout or size. 28 are in **Settings → Limits** and 99 in `limits.json`. See [Limits](limits.md). |
| **Line note** | A note on an exact line of a Task's diff, or on a selection in a saved file. A submission's notes go to the Agent together, in one message you send. See [Send one review across files](../guides/review-and-ship.md#send-one-review-across-files). |
| **MCP** | [Model Context Protocol](https://modelcontextprotocol.io), the protocol for servers that give agents tools. See [Tools and MCP](../guides/tools-and-mcp.md). |
| **Mind map** | The first step of the project flow: a map of the idea, its parts and open questions. |
| **Needs you** | The list of what waits on you in every project, such as phase reviews, questions, takeovers and tool requests, earliest deadline first. Open it from the sidebar or **Recents**. See [Answer what waits on you](../guides/working-with-the-agent.md#answer-what-waits-on-you). |
| **Own tools** | MCP servers and connectors that Claude Code and Codex bring from their own settings. Each project chooses which it allows. |
| **Phase** | A stage of an approved plan. Phases run side by side unless one is set to wait for another. |
| **Plan** | The phases and Tasks for a goal. The Agent proposes it, and you approve it before building starts. See [Plans and review](../guides/plans-and-review.md). |
| **Plan usage** | How much of each of your Claude or ChatGPT plan's usage windows the account has used, such as the 5-hour window and the week. It shows on the Claude Code and Codex cards in **Settings → Agents**. |
| **Point** | Selecting one part of an HTML design's screen, or of the app running in Preview, so your next message names it for the Agent. See [Design mode](../guides/design-mode.md#point-at-part-of-a-screen). |
| **Preview** | A managed run of the web app the team built, which you can open and try. A Task can also run its own Preview to test its work. |
| **Profile** | A subagent profile: a name, runtime, model, an optional **Role** and optional **Profile instructions**. The Agent assigns each Task to a profile. |
| **Project approval** | Your choice to approve eligible tool requests from every agent working on the project's Tasks, until you turn it off. In Project Chat, select **Approve for me** next to **+** and use the **Approve for this project** switch. In **Settings → Tool approvals**, the switch is **Approve for me**. It stays on this computer and never travels in a project file. See [Tool approvals](settings.md#tool-approvals). |
| **Project Chat** | Your conversation with the Agent: **View → Project Chat**. |
| **Project flow** | Mind map › Design › Plan › Code: the four steps for building something new. Every step is optional. See [Project flow](../concepts/project-flow.md). |
| **Project output** | Files a Task delivers as the project's product rather than as source changes, kept as revisions in the data folder. |
| **Project search** | **Ctrl+K**: one search over a project's conversations, Tasks and file names. See [Keyboard shortcuts](keyboard-shortcuts.md#project-search). |
| **Request** | The work one message started. The Tasks the Agent files for it share the request, and the Agent reviews them together when the last one ends. |
| **Reset and retry** | Your command to restart stuck Tasks: each one is replaced by a fresh copy that starts over. See [Recovery](../concepts/recovery.md). |
| **Role** | What a subagent profile is for: **Any work** (the default), **Designer** or **Code reviewer**. The Agent gives a Designer the design work and a Code reviewer each request's review and fixes. See [Team roles](../guides/team-and-models.md#team-roles). |
| **Runtime** | The agent program and model an agent runs on, such as Claude Code with a chosen model, or Ollama through OpenCode. |
| **Settle** | A Task settles when it closes or is cancelled. A routine result settles when its owner submits it. |
| **Subagent** | An agent Orchestra starts from a profile for one Task. It keeps its conversation and checkout across retries and ends when the Task settles. |
| **Support bundle** | A file of restricted diagnostic records around one diagnostic ID, saved from **Settings → Data & support**. It never includes prompts, chat, credentials, paths or project data. |
| **Takeover** | Handing a stalled Task to someone new: a fresh subagent of another model, or the Agent itself once you allow it. |
| **Task** | One piece of assigned work with an exact owner, instructions, checks to show, dependencies and an artifact policy. See [Agents and Tasks](../concepts/agents-and-tasks.md). |
| **Template** | A starting set of linked design screens, such as a dashboard or a landing page. The Agent can start a design from one and then make it the product's own. |
| **Theme** | A ready-made design look with colors and fonts, in light and dark. You or the Agent can apply one to a design. |
| **Token budget** | A weighted token allowance for one Task execution or a shared limit across project turns. See [Settings → Token budget](settings.md#token-budget). |
| **Turn** | One run of an agent, in reply to a message or a wake-up. The Agent's turns run one at a time, and yours come first. |
| **Undo** | Reversing merged changes with one new commit: a whole request (**Undo request**), one Task (**Undo Task**), or a Task's later results (**Go back to this result**). See [Undo a change](../guides/review-and-ship.md#undo-a-change). |
| **Wake-up** | Something that gives the Agent a turn: your message, a subagent's question or blocker, a finished Task or a finished request. |
| **Work view** | **View → Work**: the project's Tasks, their state, owners and results. A paused or failed Task offers **Resume** or **Retry** there, and **Timing and helpers** shows where its time went. |

## Names in the source code

The code and its comments use some older names. They mean the same things.

| In the code | In the app and these docs |
| --- | --- |
| manager, Project Lead, M1 | Agent |
| consultant | subagent |
| consultant profile | subagent profile |
| `teamRole`: `designer`, `reviewer` | a profile's **Role**: **Designer**, **Code reviewer** |
| work item | Task |
| cockpit, project view | the project's working set in the app |
| sidecar | the Orchestra service |
| runnerd, runner | the Orchestra runner (`orchestra-runner.exe`) |
| ADR-*nnn* | A numbered architecture decision. The decision records aren't part of this repository; the code comments summarize them. |
