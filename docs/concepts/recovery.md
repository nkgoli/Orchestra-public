# Recovery: when work stops or fails

Agents fail in ordinary ways. A provider rate-limits a request, a model goes silent, a connection drops, or a subagent can't finish its Task. Orchestra's rule for all of them is simple: **record what happened, never repeat an operation whose outcome is uncertain, and name the next step**. Safe steps happen automatically. Steps that change who does the work are taken by the Agent, and the last ones by you.

## What Orchestra retries on its own

| Situation | What happens | Limit (default) |
| --- | --- | --- |
| A Task fails to start because of a known temporary problem, before the agent runs | Orchestra tries the start again | **Task start attempts** (3) |
| The Agent's turn stops: rate limit, silent model or lost connection | The Agent continues in a new turn that starts from the current state and the recorded receipts. The stopped turn is never replayed. | **Automatic retries of a stopped Agent turn** (3) |
| The Agent makes a decision Orchestra can't accept, such as a malformed command | The Agent receives the exact reason and corrects it | **Corrections of an invalid Agent decision** (3) |
| The service restarts while work is running | Work whose state is known resumes. If an outcome is uncertain, Orchestra reports that and doesn't repeat it. | — |

You can change every limit in **Settings → Limits**. See [Limits](../reference/limits.md).

## The recovery ladder for a stalled Task

When a Task stops without a result, the Agent works through these steps in order. At each step, Orchestra tells the Agent which step comes next. It does not take the step itself.

```mermaid
flowchart TD
    stalled(["A Task stops without a result"]) --> retry
    retry["1 · Retry the same subagent<br/>keeps its conversation and checkout"]
    retry -->|"still failing<br/>Retries of a Task without a result: 2"| fresh
    fresh["2 · Hand the Task to a fresh subagent<br/>of another model, with its saved work"]
    fresh -->|"still failing<br/>Fresh-subagent takeovers of a Task: 2"| rescue
    rescue["3 · The Agent takes the Task itself<br/>only after you choose Allow"]
    rescue -->|"still failing"| restart
    restart["4 · Restart the Task<br/>a copy replaces it and starts the ladder again"]
    restart -->|"Restarts of a Task by the Agent: 1"| you
    you(["5 · You decide<br/>in Project Chat"])
```

1. **Retry the same subagent.** The subagent keeps its conversation and its checkout, so it continues with everything it learned.
2. **Hand it to a fresh subagent of another model.** The Task and its saved work go to a new subagent from a different profile. Models that haven't failed this Task are chosen first. A model that already failed it can still take it over, with a warning.
3. **Let the Agent take over.** The Agent can do the Task with its own profile, but only after you allow it. Its request appears as a **Takeover** card in **Project Chat**: select **Allow** or **Decline**. If you don't answer within your wait time, the takeover is allowed by default.
4. **Restart.** The Agent can replace the Task with a fresh copy. Tasks that waited on the original now wait on the copy, and the original is kept in the record as replaced. The copy starts the ladder from step 1.
5. **You decide.** When the limits are used up, the choice is yours. A **Recovery** card in **Project Chat** offers **Restart with a new subagent** and, when it's possible, **Let the Agent take over**. This card has no default; it waits for you.

![A Takeover card in Project Chat asks: Let the Agent take over "Check the catalog with a screen reader"? It explains that two subagents stopped at the same step, says the takeover is allowed by default at 3:26 PM, and offers Decline and Allow.](../images/takeover-card.png)

*Step 3 as you see it: the Agent asks to take over, with its reason and the time its default applies.*

Only the limits and a failing agent backend stop a Task. Orchestra never blocks work because of its own internal state; it records a warning instead.

## Your recovery controls

| Control | Where | What it does |
| --- | --- | --- |
| **Pause** and **Resume** | **Pause** is at the end of the Agent's progress line. **Resume** is above the message box. | Pause the Agent while you reconsider a request, then let it continue. |
| **Resume** beside the project name | Shown when the project is paused | A project you reopen, or import from a project file, opens paused. Nothing runs until you resume. |
| **Stop** | The running turn's controls in the app; `orchestra stop` in a terminal | Stops a running turn of a Task or of the Agent. |
| **Retry Agent** | The Agent's entry in the agent activity list, after its turn stopped | Runs the Agent's stopped turn again. |
| **Reset and retry** | The Agent's work list in chat; `orchestra reset` in a terminal | Restarts stuck work with fresh subagents: one Task, several Tasks (up to 32) or the whole project. |

**Reset and retry** follows a fixed sequence, so it can safely resume if it is interrupted:

```mermaid
flowchart LR
    a["Check and resolve<br/>the Task's dependencies"] --> b["Stop its turns<br/>and wait for them"]
    b --> c["File a copy that<br/>replaces it"]
    c --> d["Move the Tasks that waited<br/>on it to the copy"]
    d --> e["Keep the original<br/>as replaced"]
    e --> f["Start the copy"]
```

If a step is refused, nothing changes. A reset that was cut short resumes the next time anyone asks for it. A whole-project reset also stops the Agent's turn and restarts it.

## When you don't answer

Some decisions belong to you: approving a plan or a phase, accepting a plan change, or allowing a takeover. If you don't answer within your wait time, the Agent's proposal goes ahead under your standing default, and it is marked as decided by default:

| Waiting on you | After your wait time |
| --- | --- |
| A phase review | Approved |
| A plan change | Accepted |
| A takeover | Allowed |
| A question from the Agent | Returned to the Agent, which continues on its own judgement |

The wait time is **Settings → Limits → Decide by default after**, 10 minutes by default. The Agent never decides its own phase, plan change or takeover; the default is your decision, applied for you.

## Next steps

- [Troubleshooting](../troubleshooting.md): symptoms, causes and fixes.
- [Command line](../reference/cli.md): `status`, `retry`, `reset` and `stop` from a terminal.
- [Events and state](../architecture/events-and-state.md): how the record makes recovery safe.
