# Working with the Agent

You talk to one Agent in **Project Chat**. It answers questions directly, or turns a request into Tasks for subagents and tells you the outcome. This guide covers writing requests, steering work while it runs, attaching files and answering the Agent. For the views around the chat, see [Find your way around](#find-your-way-around).

## Write a good request

Say what you want and how you'll know it's done. A useful request names:

- **The outcome:** "Add a filter to the support inbox so I see only tickets assigned to me."
- **The boundary:** "Don't change how tickets are sorted."
- **The proof:** "Add a test for the filter and run it."
- **What to report:** "Tell me the files you changed and the test result."

For example:

> Add a filter to the support inbox. I should see only tickets assigned to me and clear the filter in one click. Don't change how tickets are sorted. Add a test for the filter and run it, and tell me the files you changed and the test result.

The Agent decides how to split the work. By default it files one Task per outcome, with one subagent implementing, testing and submitting it. It splits work only for independent parts, which then run in parallel. To ask for something specific, say so: "Track this as one Task" or "Have the Tester profile check it against the sample tickets."

> [!TIP]
> For a new product or a large goal, start with the [project flow](../concepts/project-flow.md): a mind map, designs and a plan you approve before building.

## Attach files

Select **Attach files** (the **+** beside the message box), or paste or drop files into it. A message can carry up to 10 files of up to 30 MiB each; both limits are in **Settings → Limits**.

Attached files become the project's **Inputs**. When a Task needs one, the Agent cites it, and the subagent gets its own copy when the Task starts. Find them again under **Artifacts → Inputs**.

Switching projects keeps a separate draft for each project during this session. Before sending, check the recipient above the message box. A Task reply goes to its owner and accepts text only. To send files, select **Move draft to** followed by your Agent's name, then send the message in **Project Chat**.

## Point at what you mean

To ask about one part of a screen, point at it instead of describing where it is. Select **Point** on an HTML design in Design mode, or in Preview while the app runs, then select the part. The message box names it, for example **Preview › /settings › Button “Save”**, and the Agent gets it with your message. See [Point at part of a screen](design-mode.md#point-at-part-of-a-screen) and [Point at part of the app](review-and-ship.md#point-at-part-of-the-app).

## While work runs

Your messages always come first. The Agent runs one turn at a time and never cuts a turn off, but your messages wait ahead of everything else it has queued.

| You want to | Do this |
| --- | --- |
| Add something to the current request | Send a message while the Agent works. When its runtime accepts input mid-turn, the message joins the running turn; otherwise it's next in line. |
| Correct a subagent | Select **Reply** on its update, so your words reach that Task's owner. |
| Hold everything while you think | Select **Pause** on the Agent's progress line. **Resume** appears above the message box when you're ready. |
| Stop one agent's current step | Select **Stop** on that agent. Its work is kept until you resume. |
| Pause every Task of one profile | Select **Pause** on that profile in **All agents**. Select it again to resume. |

Subagents' messages stay out of Project Chat, so it reads as your conversation with the Agent. Select **All agents** to follow the whole team, and expand **Details** on a Task to see what it's doing or why it waits.

## Answer what waits on you

Select **Needs you** in the sidebar or **Recents** to see requests across projects, with the earliest deadline first. Filter by project, agent or request. If a project couldn't be checked, select **Refresh** to try again.

Open a request to see its current card in the project. Opening it leaves paused work paused and sends no answer. Select **Show all requests** to return to the other cards in that project.

The **Waiting on you** cards appear above the message box.

| Card | Your choices |
| --- | --- |
| A question from the Agent | Pick one of its choices or write an answer and select **Send**, or **Skip**. |
| A plan, or a phase review | **Approve and accept the plan** or **Approve and continue**, or **Another round…** with a note. |
| A change to the plan | **Accept change** or **Decline**. |
| **Sign-in required** | **Open sign-in settings**, reconnect the affected provider, then **Resume after sign-in**. Your Task keeps its owner. See [Provider sign-in](../concepts/recovery.md#when-a-provider-needs-sign-in). |
| A takeover of a stalled Task | **Allow** or **Decline**. When it's offered, **Let the Agent take over** gives the Task to the Agent instead. |
| A Task whose recovery steps are used up | **Restart with a new subagent**, or, when it's offered, **Let the Agent take over**. |
| A task for you | Do it, then select **Mark done**. |

Questions pause only the work that depends on them. Timed cards show what happens if you leave them unanswered, usually after 10 minutes. By default, a Manager takeover request waits for your answer.

To allow the Manager to take over automatically, open **Approve for me** next to **+** in Project Chat and turn on **Automatic Manager takeover**. Unanswered takeover requests can then go ahead after their deadline. If a subagent runs out of provider quota, the Manager can take over eligible work on a different account at the next recovery check. This uses the Manager’s quota. See [Recovery](../concepts/recovery.md#automatic-manager-takeover).

![The Takeover card shows the reason for switching agents, a deadline and the Decline and Allow buttons.](../images/takeover-card.png)

*This project has Automatic Manager takeover on. The deadline shows how long you have to decline.*

### Tool permissions

In **Project Chat**, select **Approve for me** next to **+** to open the **Approve for this project** switch. A check mark beside **Approve for me** means it's on. You can also change it in [**Settings → Project → Tool approvals**](../reference/settings.md#tool-approvals), even when no Task is running.

Project approval is off by default. Turning it on immediately approves eligible pending and future tool requests from all agents working on Tasks in this project, including the Agent when it runs a Task. It stays on across restarts and respects previous denials and turns where you stopped automatic approval. Release approvals stay with you.

When a Task needs permission, Chat and Work show **Waiting for approval**. Open the agent’s activity or **Project Chat** to see the tool and any command or working folder provided. The agent view shows only that agent’s requests. Choose **Deny**, **Allow once** or, when offered, **Allow this turn**. The last option covers that agent for the rest of its current Task turn. Turning off project approval leaves existing turn approvals in place. Use **Stop auto-approval** to end one.

Orchestra monitors active Tasks even when you switch projects or minimize the app. With project approval off, eligible unanswered requests default to **Allow this turn** after the wait in **Settings → Limits → Decide by default after** (10 minutes by default). A paused Task or a change of owner prevents a pending automatic approval from going through.

## Check progress and resume work

Open **View → Work** and select **Running** to see Tasks with an active turn. **Stage** filters by the recorded Task stage, so **In progress** can include queued or paused work.

For a paused Task, **Resume** continues that Task. **Resume profile** clears the pause for all Tasks on that profile. For a failed turn, use **Retry** when offered to keep the saved work. If Orchestra is already recovering the turn, wait for the status to update. **Recovery options** and **Review takeover** appear when a decision is needed.

### Find a project or Task

Use **Recents** to search by project name. When one match remains, press **Enter** to open the project. Opening a paused project leaves it paused until you choose **Resume**.

In **Work**, search by title, Task ID, owner or request. Combine the search with a status filter to narrow the list. Press **Esc** in the search field to clear your query.

### See where time went

In **Work**, open a Task or expand a request’s results and select **Timing and helpers**. The breakdown loads only when opened. **Refresh** reads the latest retained measurements.

**Measured time** counts overlapping preparation, owner turns and helper turns once and excludes gaps. Individual bars add up the recorded work across turns, so their sum can exceed elapsed time. While a tool waits for approval, that interval counts toward permissions. Concurrent tools count once.

**Provider** measures time waiting for the first response bytes when Orchestra can observe the request. Direct command-line agents often handle the connection themselves. On turns without a provider measurement, **First activity** measures time until the first output, reasoning, tool call or permission request. It can include startup and hidden model work. The two measures never cover the same turn. A dash means unavailable, while 0 ms means the wait was measured.

Open **Reliability** for project totals, including archived Tasks. **Merge recovery** counts Tasks that recovered after a failed check or blocked merge, divided by all Tasks with those problems. A Task can appear under more than one cause. A dash means there is no measurement. **Refresh** reads the latest saved history.

**Weekly delivery** covers the last 28 UTC dates in four groups of seven. Expand **Completed features** to page through deliveries. A feature counts once all its Tasks are delivered. Undoing the latest merge removes it from the delivered count. Elapsed time includes waits and restarts, with parallel work counted once.

Select a loaded Task for the longest recorded wait, measurement coverage and suggested next steps. Only a recorded timeout is shown as a stall. **Unclassified** time can include hidden work, especially when an agent reports little activity.

**Requested helpers** come from the Task instructions. **Observed helper turns** show the profiles Orchestra saw start and any recorded outcomes. A start alone doesn’t confirm a helper is still running. Provider-native helpers may be invisible, and older records may have expired. Missing measurements stay unmeasured.

## Find your way around

| Where | What's there |
| --- | --- |
| **Chat** | Your conversation with the Agent, the **Changes** cards and deliveries. |
| **Mind map**, **Design**, **Plan** | The [project flow](../concepts/project-flow.md). The chat floats over these views; drag it aside or minimize it to a bubble. |
| **Code** | Browse and search the project's files. **Ctrl+P** opens a file by name, **Ctrl+Shift+F** searches, **Ctrl+S** saves an edit. |
| **View → Work** | Tasks grouped by request: owner, instructions, what finishes them, latest report or result. |
| **View → Memory** | Notes saved in Orchestra memory and the local records supplied to each agent turn. Notes saved to an [external memory provider](tools-and-mcp.md#replace-a-built-in-component) stay with that provider. |
| **Artifacts** menu (**Alt+A**) | The latest mind map, designs and plan, plus **Inputs**, **Deliverables**, **Evidence**, **Research** and **Assets**. |
| **Usage** in the toolbar | Tokens and spend by model, telling provider-reported costs apart from estimates and missing data. |
| **Open Preview** in the toolbar | Run the app the team built. See [Review and ship](review-and-ship.md#try-it-in-preview). |

The rail on the left holds the project, its agents and their conversations. Docked, it shows the agents' faces and labelled icons.

## Use the command line

The `orchestra` command chats with the Agent and runs your recovery commands from a terminal:

```powershell
npm.cmd run orchestra -- chat "Add a test for the inbox filter."
npm.cmd run orchestra -- tasks
```

See [Command line](../reference/cli.md).

## Related

- [Agents and Tasks](../concepts/agents-and-tasks.md): what happens to a request
- [Team and models](team-and-models.md): who does the work
- [Keyboard shortcuts](../reference/keyboard-shortcuts.md)
