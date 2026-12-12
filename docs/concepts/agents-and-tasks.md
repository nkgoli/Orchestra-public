# Agents, subagents and Tasks

Every project has one **Agent**, your project lead, and any number of **subagent profiles**. The Agent turns your requests into **Tasks**. Each Task runs on a fresh subagent created from the profile the Agent chose for it.

## The Agent

The Agent is the agent you talk to in **Project Chat**. It reads your request, decides whether to answer directly or to delegate, writes the Tasks, reviews what comes back and tells you the outcome. You choose its runtime and model under **Edit → Team setup → Project lead**.

Your messages come first. When the Agent has several things to do, a turn that answers you runs before reviews and other bookkeeping. If you send a message while the Agent is mid-turn, the message joins that turn when the runtime accepts input mid-turn. Otherwise it waits at the front of the queue.

## Subagent profiles

A **profile** is a reusable description of a teammate: a name, a runtime and model, an optional role, and optional instructions that every subagent from it receives. You create profiles under **Edit → Team setup → Subagent profiles**. For example:

| Profile | Model | Role | Instructions |
| --- | --- | --- | --- |
| Builder | A strong coding model | Any work | "Write tests first. Keep changes small." |
| Designer | A model with a good eye for layout | Designer | "Keep one look across every screen." |
| Reviewer | A different model family | Code reviewer | "Check the change against the request and the design." |
| Local | A model served by Ollama | Any work | "Handle small, well-specified edits." |

When the Agent files a Task, it names the profile. Orchestra then creates a new subagent from that profile for that Task alone. The subagent keeps its conversation and its checkout across retries of the Task, and it ends when the Task settles.

The Agent spreads independent Tasks across the profiles that fit, giving work to idle profiles before any profile gets a second Task. Orchestra reports which profiles are idle, but it never picks an owner itself.

A profile's **role** tells the Agent what the profile is for. The Agent gives a **Designer** the design work and a **Code reviewer** each request's review, instead of doing them itself. A profile with a role gets other work only when no other profile fits. See [Team roles](../guides/team-and-models.md#team-roles).

If your team has no subagent profiles, the Agent does the Tasks with its own profile.

For substantial independent questions, a Task owner can start up to three parallel analyses on its own configured model while it continues working. Each reader receives a question and relevant excerpts. The owner checks the answers, edits files and submits the result. Readers get no Task checkout or reporting authority. These extra model calls can use tokens and count against provider limits.

The **Subagents at once** limit includes these readers. Queued Tasks take priority. If there are no spare slots or the model server is busy, the owner continues alone. An attempt can start one batch. Pausing the attempt or ending its session stops pending readers.

## What a Task contains

The Agent writes each Task as a one-sentence goal and short bullet points. A Task also records:

- **Owner:** the profile whose subagent runs it.
- **Done when:** what must be true for the Task to be complete.
- **Checks to show:** the commands or observations that prove it.
- **Paths:** for parallel writers, the files each Task may change, so the Tasks never edit the same file.
- **Dependencies:** the Tasks that must finish first. A dependent Task starts from its dependency's committed result.
- **Artifacts:** what the Task delivers. **Evidence only** means findings and check results. **Workspace changes** means edits to the project's files. **Project output** means files delivered as the project's Output.

## Task statuses

**View → Work** shows each Task's status:

![The Work panel beside Project Chat. One request holds five Tasks, each with its key, its owner, such as Builder · sub-7c1e, and its state: Closed, In progress, Verifying, Ready and Backlog.](../images/work-view.png)

*A request's Tasks in the Work panel. A subagent shows as its profile's name and a short ID.*

A Task moves through these states:

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Backlog
    Backlog --> Ready: dependencies done
    Ready --> Claimed: subagent assigned
    Claimed --> InProgress: work starts
    Claimed --> Ready: handed over
    InProgress --> Verifying: result submitted
    InProgress --> Ready: handed over
    Verifying --> InProgress: changes requested
    Verifying --> Resolved: result accepted
    Resolved --> Closed
    Resolved --> InProgress: reopened
    Closed --> InProgress: reopened
    Backlog --> Cancelled
    Ready --> Cancelled
    Claimed --> Cancelled
    InProgress --> Cancelled
    Verifying --> Cancelled
    Closed --> [*]
    Cancelled --> [*]

    InProgress: In progress
```

A Task returns to **Ready** when it is handed over to a new owner, and it can also be reopened to **Ready** from **Resolved** or **Closed**. The Work view adds flags on top of the status:

| Flag | Meaning |
| --- | --- |
| **Waiting** | The Task can't continue until something else happens, such as a dependency's review or your answer. |
| **Blocked** | Work on the Task is blocked. Open it to see the reason. |
| **At risk** | The Task has been flagged as at risk of not meeting its goal. |
| **Stale** | The Task has shown no recent progress. |

## How results settle

When a subagent submits, Orchestra checks the submission against the Task it was assigned, then:

1. **Routine results settle on submission.** File changes are merged into the project's branch and the Task closes, with the owner's report as its record. Your project's checks run first. In **Settings → Checks**, you choose whether a failing check holds up the merge.
2. **Results that ask for review wait.** If the Agent filed the Task for review, the result waits until the Agent accepts it or asks for one round of changes from the same subagent.
3. **Your decisions wait for you.** A plan, a phase review or anything else addressed to you waits in **Project Chat**. After your wait time (10 minutes by default), the Agent's proposal goes ahead under your standing default. See [Recovery](recovery.md#when-you-dont-answer).
4. **Each request gets one review.** When the last Task of a request ends, Orchestra wakes the Agent once to review everything the request produced. The Agent can file one fix Task that collects every finding. A fix doesn't get another fix. With a **Code reviewer** on the team, the Agent gives that fix Task to it: the Code reviewer reviews the merged results against the request and fixes what it finds.

Dependent Tasks start as soon as their dependencies submit, so a chain of work keeps moving.

## Questions and blockers

A subagent sends only three kinds of updates that need a decision: a **question**, a **blocker** or its **result**. Every update reaches the Agent, even if it is formatted oddly. A question or blocker pauses only the work that depends on it; independent Tasks keep running.

To answer a subagent yourself, use **Reply** on its update in chat.

## How much runs at once

By default, up to six subagent Tasks run at once per project. You can change this with **Settings → Limits → Subagents at once**. Work waiting for a slot starts as soon as one frees up, and resumed work goes first.

Models served from your own computer or local network, such as Ollama, run one Task at a time per server, so one machine isn't asked to serve several Tasks at once. `limits.json` can raise that number; see [Limits](../reference/limits.md).

## Next steps

- [Recovery](recovery.md): what happens when a Task stops or fails.
- [Workspaces and Git](workspaces-and-git.md): where a Task's changes go.
- [Team and models](../guides/team-and-models.md): set up the Agent and profiles.
