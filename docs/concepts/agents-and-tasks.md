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

For independent parts of a Task, the owner uses the runtime’s native subagents first. These work within the owner’s permissions. The owner coordinates their edits and remains responsible for the whole Task.

If native subagents are unavailable, at capacity or unable to do the work, the owner can start up to three separate instances of its own profile. These use the same model, provider and account settings. The owner tells Orchestra why it needs them before they start. A refusal or an uncertain result is never a reason to repeat the work through another helper.

Other profiles are available only when the work needs a configured designer or reviewer, or when you explicitly ask for a particular helper. The Agent records requested profiles on that Task. Orchestra never switches providers just because a worker is busy. Each helper can use tokens and incur charges on its profile’s account.

For analysis, the owner can share a question with non-secret excerpts. Those readers have no checkout access. For local Git work, each Orchestra helper receives selected text files in an isolated folder for investigation or implementation. Existing files must be tracked. A writer can also create named files in the Task’s scope. Helpers cannot share write paths, submit the Task or publish. Only share source the selected provider may receive.

Independent jobs start together when capacity allows. A job can name earlier jobs it depends on and receive their findings and selected edits. If a prerequisite fails, its dependent jobs are skipped. Other jobs continue. The owner reviews the patches in Task scratch, applies the changes it accepts with the normal Git permissions, checks the combined result and submits once.

The **Subagents at once** limit includes helpers started by Orchestra. Queued Tasks take priority. If there are no spare slots or the model server is busy, the owner continues alone. An attempt can start one Orchestra batch. Pausing the Task or ending its session stops those helpers. The provider manages its own native subagents.

## What a Task contains

The Agent writes each Task as a one-sentence goal and short bullet points. A Task also records:

- **Owner:** the profile whose subagent runs it.
- **Done when:** what must be true for the Task to be complete.
- **Checks to show:** the commands or observations that prove it.
- **Paths:** for parallel writers, the files each Task may change, so the Tasks never edit the same file.
- **Dependencies:** the Tasks that must finish first. A dependent Task starts from its dependency's committed result.
- **Artifacts:** what the Task delivers. **Evidence only** means findings and check results. **Workspace changes** means edits to the project's files. **Project output** means files delivered as the project's Output.

## How the next Task uses earlier work

At the start of a Task, Orchestra gives its owner the latest assignment, relevant saved notes, and results from dependencies and reviews. If space remains, it also looks for completed work on the same files or subject. For example, a new owner fixing checkout totals can see which calculation the previous owner investigated, which build passed, and why an earlier check failed. The earlier Task doesn't need to be a dependency.

Orchestra compares the fingerprints of cited files in the prepared checkout. It shows which files changed and which it couldn't confirm. It withholds findings from the automatic brief if those files changed or went missing. Reports without comparable files provide historical leads only. A matching file check is reusable only if its owner declared all inputs and they still match. Builds that depend on tools, services or the environment need separate confirmation.

For local work, Orchestra also gives the owner a small map of relevant files already in the Task checkout or prepared Output. It links imports to files, points to named features and controls, and flags places to investigate, such as a `FIXME` near a checkout calculation. Each entry cites its file revision and line numbers. These are clues about the code, so a control still needs a functional check.

When a local Task starts or receives a follow-up, Orchestra updates a private project inventory of supported tracked files and prepared Output. It saves file fingerprints, names, links, and limitation markers on this computer. It leaves out file bodies and comment text. A later Task can find a matching function and the files that use it even when they were missing from an earlier brief. Orchestra checks the files again in the current workspace before showing any entries. Accepted decisions come from project memory separately.

The inventory can cover more files than the Task brief. By default, the brief holds up to four files within 4 KiB. The map reports how many eligible files Orchestra could read on this pass. Large projects can take several passes within the [memory and repository limits](../reference/limits.md). Missing, unreadable, and linked files provide no evidence. Startup, background recovery, and remote work skip this local inspection.

Your current instructions and the accepted plan still govern the work. History gives the owner no extra permissions and leaves mandatory checks and independent reviews in place.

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

Beside its state, each Task shows a live status from its activity, the same in Chat, Plan and Work: **Queued**, **Starting**, **Running**, **Recovering**, **Paused**, **Waiting on you**, **Retry available**, **In review** and others. The state alone never shows a Task running: **In progress** can include queued or paused work. See [Check progress and resume work](../guides/working-with-the-agent.md#check-progress-and-resume-work).

## How results settle

When a subagent submits, Orchestra checks the submission against the Task it was assigned, then:

1. **Routine results settle on submission.** File changes are merged into the project's branch and the Task closes, with the owner's report as its record. Your project's checks run first. In **Settings → Checks**, you choose whether a failing check holds up the merge.
2. **Results that ask for review wait.** If the Agent filed the Task for review, the result waits until the Agent accepts it or asks for one round of changes from the same subagent.
3. **Review when needed.** One shot continues through routine phases automatically. Explicit phase approvals, unmet checks and unfinished steps assigned to you still need your review. Guided waits for your decision. Questions can be answered in Progress or Chat. For requests with a deadline, see [Recovery](recovery.md#when-you-dont-answer).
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
