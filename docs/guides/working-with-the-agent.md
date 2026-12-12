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

Anything that needs you appears in **Waiting on you**, above the message box:

| Card | Your choices |
| --- | --- |
| A question from the Agent | Pick one of its choices or write an answer and select **Send**, or **Skip**. |
| A plan, or a phase review | **Approve and accept the plan** or **Approve and continue**, or **Another round…** with a note. |
| A change to the plan | **Accept change** or **Decline**. |
| A takeover of a stalled Task | **Allow** or **Decline**. When it's offered, **Let the Agent take over** gives the Task to the Agent instead. |
| A Task whose recovery steps are used up | **Restart with a new subagent**, or, when it's offered, **Let the Agent take over**. |
| A task for you | Do it, then select **Mark done**. |

Questions pause only the work that depends on them. Each card says what happens by default if you don't answer within your wait time, 10 minutes unless you change it. See [Recovery](../concepts/recovery.md#when-you-dont-answer).

![A Takeover card above the message box asks: Let the Agent take over "Check the catalog with a screen reader"? It gives the reason two subagents stopped, says the takeover is allowed by default at 3:26 PM, and offers Decline and Allow.](../images/takeover-card.png)

*A card waiting on you. This one asks to let the Agent take over a stalled Task, and shows when it's allowed by default.*

### Tool permissions

When an agent asks to use a tool that needs your permission, the request shows the tool and any command or working folder it gives. Select **Allow once** or **Deny**. **Approve for me**, when offered, allows that agent's tool requests for the rest of its current turn.

For a project you trust, select **Approve for this project** on an eligible request or turn it on in [**Settings → Tool approvals**](../reference/settings.md#tool-approvals). You can do this even when no Task is running. It's off by default. Turning it on approves eligible pending and future tool requests immediately for every agent working on Tasks in this project, including the Agent when it runs a Task. It stays on across restarts. Separate decisions such as release approvals stay with you.

Select **Stop project approval** in Chat or switch it off in Settings to return to the usual prompts. Existing turn approvals have their own **Stop auto-approval** control. Enabling project approval respects earlier denials and turns where you stopped automatic approval.

The service watches active Tasks even when you switch projects or minimize Orchestra. With project approval off, an eligible unanswered request uses **Approve for me** after the wait in **Settings → Limits → Decide by default after** (10 minutes by default). A paused Task or a change of owner prevents a pending automatic approval from going through.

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
