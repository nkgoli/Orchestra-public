# Recovery: when work stops or fails

Agents fail in ordinary ways. A provider rate-limits a request, a model goes silent, a connection drops, or a subagent can't finish its Task. Orchestra's rule for all of them is simple: **record what happened, never repeat an operation whose outcome is uncertain, and name the next step**. You decide whether the Manager may take over a Task. Orchestra keeps that setting separate from tool approvals.

## What Orchestra retries on its own

| Situation | What happens | Limit (default) |
| --- | --- | --- |
| A Task is queued behind another Task that exhausted a provider account | If the provider supplied a usable reset time, queued work can start after the reset. The Task that actually exhausted the quota follows the [usage limit rules](#when-a-task-reaches-a-usage-limit). | Waiting uses no retries or execution slots. |
| A Task fails to start because of a known temporary problem, before the agent runs | Orchestra tries the start again | **Task start attempts** (3) |
| The Agent's turn stops: rate limit, silent model, repeated polling of unchanged work or lost connection | The Agent continues in a new turn that starts from the current state and the recorded receipts. The stopped turn is never replayed. | **Automatic retries of a stopped Agent turn** (3) |
| The Agent makes a decision Orchestra can't accept, such as a malformed command | The Agent receives the exact reason and corrects it | **Corrections of an invalid Agent decision** (3) |
| The service restarts while work is running | Work whose state is known resumes. If an outcome is uncertain, Orchestra reports that and doesn't repeat it. | — |

You can change retry counts in **Settings → Limits**. See [Limits](../reference/limits.md).

## When a model request is too large

As a request approaches [its size limit](../reference/limits.md#model-request-size), Orchestra can leave older tool screenshots out of the copy sent to the model. It keeps the newest capture group, the conversation and saved evidence. You'll still find the original files where the agent saved them.

If the request exceeds the limit, Orchestra can ask OpenCode to shorten the conversation once and continue within the same turn. This uses the existing time and context recovery limits. Orchestra doesn't resend the original instructions or attachments.

If you see **Model request too large**, check whether the latest input itself is unusually large. Reduce that input if necessary. **Retry** on the Task keeps its saved work and starts a fresh conversation with the same subagent. A size refusal leaves that agent's retry allowance intact. A second consecutive size refusal after a fresh start requires your direction.

## When a provider needs sign-in

**Sign-in required** means an agent lost access to its provider. Orchestra keeps the affected Task with its current owner and preserves the saved work. Signing in again and resuming leaves the agent's retry allowance intact. Earlier work failures still count. Neither a timer nor **Automatic Manager takeover** will restart or reassign it. Unrelated work can continue.

1. Open **Sign-in required** on the Task in **Work**, or use the card in Chat or One shot. If the Manager needs to reconnect, open its entry in **All agents**.
2. Select **Open sign-in settings**. In **Settings → Agents**, reconnect the affected provider using its sign-in flow. Keep passwords, codes, keys and tokens out of chat.
3. For a local Codex or Claude Code Manager, Orchestra rechecks the matching account after sign-in and continues any work that stopped for that login. Paused projects stay paused. If the warning remains, check the account the Manager uses and select **Retry now** in **All agents**. For an individual Task, return to it and select **Resume after sign-in**.

## When a Task reaches a usage limit

Orchestra keeps the Task and its saved work. The Manager skips the usual retry sequence. Unrelated work can continue.

- **Provider usage limit.** Open the Task in **Work → Recovery options**. After the account recovers, choose **Retry with** the original profile. If offered, **Let the Agent take over** hands the work to the Manager. A reset time tells you when the account may be available again. The reset alone never retries this Task.
- **Task token limit.** Select **Review token usage** or open the Task in **Work → Token usage**. Review the amount and choose **Continue with … more** to grant another allowance to the current owner. You can leave the Task paused. Only you can grant more tokens.
- **Project budget.** A shared spending limit applies to everyone, including the Manager. See [Project budget](../reference/limits.md#project-budget).

### Automatic Manager takeover

In **Project Chat**, open **Approve for me** beside **+** and turn on **Automatic Manager takeover**. It starts off in each project. The choice stays on this device across restarts. You can turn it off at any time. **Approve for this project** controls tool requests separately.

Enabling this setting lets Orchestra use the Manager’s model quota in two situations.

1. **A subagent exhausts its provider quota.** At the next recovery check, the Manager can take over an eligible Task on a different available provider account, without a countdown. Tasks you assigned directly and Tasks that need more tokens still wait for you.
2. **The Manager requests a takeover of stalled work.** You can allow or decline the request in Chat. If you leave it unanswered, Orchestra allows it when its decision timer expires. With the switch off, there is no automatic approval.

## The recovery ladder for a stalled Task

For other failures, the Agent follows the steps below. Sign-in and usage limits have their own recovery controls. At each step, Orchestra reports which options remain.

```mermaid
flowchart TD
    stalled(["A Task stops without a result"]) --> retry
    retry["1 · Retry the same subagent<br/>keeps its conversation and checkout"]
    retry -->|"still failing<br/>Retries of a Task without a result: 2"| fresh
    fresh["2 · Hand the Task to a fresh subagent<br/>of another model, with its saved work"]
    fresh -->|"still failing<br/>Fresh-subagent takeovers of a Task: 2"| rescue
    rescue["3 · The Agent takes the Task itself<br/>with your permission"]
    rescue -->|"still failing"| restart
    restart["4 · Restart the Task<br/>a copy replaces it and starts the ladder again"]
    restart -->|"Restarts of a Task by the Agent: 1"| you
    you(["5 · You decide<br/>in Project Chat"])
```

1. **Retry the same subagent.** The subagent keeps its conversation and its checkout, so it continues with everything it learned.
2. **Hand it to a fresh subagent of another model.** The Task and its saved work go to a new subagent from a different profile. Models that haven't failed this Task are chosen first. A model that already failed it can still take it over, with a warning.
3. **Let the Agent take over.** Select **Allow** or **Decline** on the **Takeover** card in **Project Chat**. The request waits for your answer unless you enabled [Automatic Manager takeover](#automatic-manager-takeover).
4. **Restart.** The Agent can replace the Task with a fresh copy. Tasks that waited on the original now wait on the copy, and the original is kept in the record as replaced. The copy starts the ladder from step 1.
5. **You decide.** When the limits are used up, the choice is yours. A **Recovery** card in **Project Chat** offers **Restart with a new subagent** and, when it's possible, **Let the Agent take over**. This card has no default; it waits for you.

![A Takeover card for a project with Automatic Manager takeover enabled shows the reason, the deadline and the Decline and Allow buttons.](../images/takeover-card.png)

*With Automatic Manager takeover on, the card shows when the request will be allowed if you leave it unanswered.*

## Reading the activity line

Open **All agents** above the message box to see what each Task is waiting for. A Task can be queued for a free slot or a busy local model, preparing its workspace, starting its runtime, or recovering automatically. A paused profile can hold several Tasks. A paused subagent holds just its own work. **Awaiting review** means the Agent has a decision to make. **Needs input** directs you to the recovery choice in chat.

Chat and Work use the same live Task status, reason and elapsed time. A Task marked **Working** can still have an older blocker in its history. The time label names the event being measured. Time in the queue, time since the last activity and time since a report answer different questions. An old activity timestamp alone does not mean a turn has failed.

## What the next subagent knows

When a Task reopens or builds on another Task, the subagent gets a short account of the last submission, what its owner says passed, checks left open and any reported risks. It can request the detailed evidence when needed.

For a check that depends entirely on specified files, the owner can report `kind: "fileInputs"` and list every input under `files`. At the start of the next linked turn Orchestra compares the reported hashes with those files in the prepared checkout. An unrelated edit can leave the check **matched**. An edited input makes it **changed**. Missing, unsafe or unreadable inputs leave it **unconfirmed**. Orchestra limits this comparison to 64 files, 64 MiB and a one-second read budget.

These matches describe earlier owner-reported evidence. Checks that depend on an environment, service or unspecified inputs still need confirmation. Unsettled results and older reports without declared inputs remain historical. Required project checks and independent review still apply.

Saved progress marks changed inputs and keeps unresolved effects visible. Your current instructions take precedence over an earlier suggested next step. Relevant project notes carry their source, version and verification status. A Task tied to an accepted plan also gets the plan’s guardrails and answers to its completed prerequisites. An older note cannot grant permission to publish.

For routine status questions the Agent starts with the saved overview, including recent results when space permits. Name a Task by its key to focus on that result. The Agent can delegate directly when the outcome, scope, owner and dependencies are clear. It can still request detailed evidence and check the checkout when those details matter.

## Your recovery controls

| Control | Where | What it does |
| --- | --- | --- |
| **Pause** and **Resume** | **Pause** is at the end of the Agent's progress line. **Resume** is above the message box. | Pause the Agent while you reconsider a request, then let it continue. |
| **Resume** beside the project name | Shown when the project is paused | A project you reopen, or import from a project file, opens paused. Nothing runs until you resume. |
| **Stop** | The running turn's controls in the app; `orchestra stop` in a terminal | Stops a running turn of a Task or of the Agent. |
| **Retry Agent**, or **Retry** and the Manager's name | The Agent's entry in the agent activity list, or **Progress**, after the Agent stopped | Runs the Agent's stopped turn again. |
| **Resume** and **Resume profile** | A paused Task in **View → Work** | Continues that Task with its saved work. **Resume profile** clears the pause for every Task of that profile. |
| **Retry** | A failed Task in **View → Work**, or its agent's activity | Retries the same subagent with the Task's saved work. |
| **Open sign-in settings** | **Sign-in required** in **Work**, Chat or One shot, or the Manager’s activity entry | Local Codex and Claude Code Managers reconnect automatically after sign-in here. For an individual Task, select **Resume after sign-in**. |
| **Recovery options** and **Review takeover** | A Task in **View → Work** whose recovery or takeover waits for you | Shows the same choices as its card above the message box. |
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

**One shot** continues routine phases immediately. You can [ask for a preview](../guides/plans-and-review.md#try-the-work-before-completion) and give feedback along the way. Orchestra waits if you asked it to stop, your approval is required, a check is unmet or a required step is still yours. **Guided** phase reviews always wait for you.

For cards with a deadline, Orchestra records the following defaults if you don't answer in time.

| Waiting on you | After your wait time |
| --- | --- |
| A phase review in a project with no saved mode | Approved |
| A plan change | Accepted |
| A Manager takeover request | Allowed only with **Automatic Manager takeover** on for this project. Otherwise it waits for your answer. |
| A question from the Agent | Returned to the Agent, which continues on its own judgement |

The wait time is **Settings → Limits → Decide by default after**, 10 minutes by default. The Agent never decides its own phase, plan change or takeover; the default is your decision, applied for you.

**Needs you** shows how long each request has left, across every project, such as **Approves in 8 min**. A paused project's requests show **Project paused** and wait until you resume it.

## Next steps

- [Troubleshooting](../troubleshooting.md): symptoms, causes and fixes.
- [Command line](../reference/cli.md): `status`, `retry`, `reset` and `stop` from a terminal.
- [Events and state](../architecture/events-and-state.md): how the record makes recovery safe.
