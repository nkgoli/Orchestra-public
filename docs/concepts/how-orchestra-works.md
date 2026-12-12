# How Orchestra works

Orchestra turns a request into recorded, reviewable work done by a team of AI coding agents on your Windows computer.

You talk to one agent, **the Agent**, your project lead. The Agent decides how to do the work. It answers you directly, or splits the request into **Tasks** and gives each one to a **subagent** built from a profile you set up. Orchestra records every message, assignment and result, runs each subagent in its own checkout, and brings the finished work back to you.

```mermaid
flowchart LR
    you(["You"])
    subgraph orchestra ["Orchestra on your Windows computer"]
        app["Desktop app<br/>chat, work, code, designs, plans"]
        service["Local service<br/>records, delivers, supervises"]
        history[("Project history")]
    end
    agent["The Agent<br/>(project lead)"]
    subagents["Subagents<br/>one per Task"]
    repo[("Your project folder<br/>and Task checkouts")]

    you -- "requests, approvals" --> app
    app <--> service
    service <--> history
    service -- "your messages" --> agent
    agent -- "Tasks" --> service
    service -- "one Task each" --> subagents
    subagents -- "edits, checks, results" --> repo
    subagents -- "submissions" --> service
```

## Who decides what

Orchestra keeps a strict division of responsibility. It never chooses work for an agent or advances work on an agent's behalf.

| | Decides | Examples |
| --- | --- | --- |
| **You** | What to build, which models do the work, and the decisions only a person should make | Send a request, set up profiles, approve a plan or phase, allow a tool request, pause, stop or reset work |
| **The Agent** | How to do the work and who does it | Answer directly or file Tasks, pick each Task's profile, write its instructions and checks, review results, reply to you |
| **A subagent** | How to complete its one Task | Edit files in its checkout, run the checks, ask a question, report a blocker, submit the result |
| **Orchestra** | Nothing about the work itself | Authenticate, record each event, deliver messages and notices, start and supervise agents, merge valid results under the recorded policy, enforce limits |

This division is why Orchestra can recover from failures without guessing. Every decision has an owner, and every outcome is in the record. [Recovery](recovery.md) explains what happens when something stops.

## The life of a request

1. **You send a message** in **Project Chat**. Orchestra records it before anything else happens.
2. **The Agent takes a turn.** It can reply directly, or file one or more Tasks. Each Task has a goal, the profile that owns it, what "done" means, the checks to show and, for parallel work, the files it may change.
3. **Orchestra starts a subagent for each ready Task**, up to six at once by default. Each one works in a checkout of your project, and can split independent parts of its Task among [helpers](agents-and-tasks.md#subagent-profiles).
4. **The subagent submits its result.** Orchestra runs your project's checks and merges file changes into your branch. It closes routine Tasks; a Task that asked for review waits for the Agent's decision.
5. **The Agent reviews the request once.** When the last Task of the request ends, Orchestra wakes the Agent, which reads the merged results. It can file one fix Task, then it tells you the outcome. If your team has a [Code reviewer](../guides/team-and-models.md#team-roles), the Agent gives it the review as that fix Task.

You can watch each step happen. **View → Work** shows the Tasks of each request and their owners. **Code** shows the changed files. Chat shows each result as it arrives. [Request lifecycle](../architecture/request-lifecycle.md) shows the same journey at the level of the service's components.

## What you see in the app

| Where | What it shows |
| --- | --- |
| **Project Chat** | Your conversation with the Agent: requests, replies, results and the decisions waiting on you |
| **View → Work** | Every Task, grouped by the request that created it, with its owner, status and latest report |
| **Mind map**, **Design**, **Plan** | The idea, the screens and the plan, which the Agent builds with you before larger work. See [Project flow](project-flow.md). |
| **Code** | The project's files, search and the changes each Task made |
| **Preview** | A running copy of a web app the team built |
| **Artifacts** | The latest mind map, designs and plan, plus the inputs, deliverables and evidence of the project |
| **View → Memory** | The notes agents saved and the records that reached each agent turn |
| **Usage** | Tokens and cost by model |

## Projects, folders and history

A project is a folder on your computer, usually a Git repository, plus the history Orchestra keeps for it. The history lives in your Orchestra data folder, `%USERPROFILE%\.orchestra`. Subagents work in checkouts inside the project's own `.orchestra` folder, which Git ignores. [Workspaces and Git](workspaces-and-git.md) covers where changes go. [Data and storage](../reference/data-and-storage.md) lists every file.

When you reopen a project, it starts paused. Nothing runs until you choose **Resume**, so opening an old project never starts work on its own.

## Next steps

- [Agents and Tasks](agents-and-tasks.md): profiles, Task statuses and how results settle.
- [Project flow](project-flow.md): from an idea to an approved plan.
- [Your first project](../get-started/first-project.md): try one request end to end.
