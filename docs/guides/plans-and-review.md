# Plans and review

A plan breaks a goal into **phases** of Tasks. Open **Plan** in the top bar to follow the work. In **One shot**, routine phases continue as soon as their checks pass. Choose **Give feedback** at any time to steer the Manager. In **Guided**, you decide when to continue.

## Ask for a plan

Ask in chat: "Plan this in phases before building anything." If the project has a design, the **Plan** step leaves a request in the message box that cites it, such as "Plan how to build the screens in Designs/tool-library, in phases."

The Agent proposes the plan. Every phase has a goal and Tasks, and each Task names its owner and what it builds. Phase 0 covers planning. Its review sets the starting point for implementation.

After planning, each phase covers a new feature or a group of related features. For example, a new playable level is a phase. Investigating a jump problem, fixing the controls and testing the fix belong with that level.

If the phase is already complete, ask in Chat. The Manager can answer from existing results or file a follow-up Task in **Work** without reopening the phase. You can keep adding new features in the same project. There is no limit on the number of phases.

## Read the plan

**Phases** shows the plan in four layouts:

| Layout | Best for |
| --- | --- |
| **Flow** | Seeing which phases wait for which |
| **List** | Reading every phase and its Tasks in order |
| **Board** | Follow progress by status. **Queued**, **Running**, **Recovering** and **In review** have separate columns. **Stopped** work stays separate from **Done**. |
| **Outline** | Scanning a long plan |

Beside **Phases**, optional **Architecture**, **Flowchart** and **Sequence** tabs hold diagrams the Agent drew for the plan.

Each phase shows its status: **Active**, **Next**, **Later**, **Waiting on you** or **Done**. Under a phase, **After Phase 1** or **After Phases 1 and 2** says what it waits for.

![Plan mode in the Flow layout. Planning is done, Accounts waits for review, Catalog is active, and Loans and reminders comes after both. In the chat window, a Phase review card for Accounts lists its criteria as met, says it's approved by default at 3:28 PM, and offers Another round and Approve and continue.](../images/plan-phase-review.png)

*A plan in the **Flow** layout. Accounts and Catalog run side by side, and Accounts waits for your review in the chat window.*

## Phases run side by side

A phase waits only for the phases it names. Every phase whose prerequisites are done is active: it takes work, counts its own rounds and gets its own review.

```mermaid
flowchart LR
    p0["Phase 0<br/>Planning"] --> p1["Phase 1<br/>Accounts"]
    p0 --> p2["Phase 2<br/>Catalog"]
    p1 --> p3["Phase 3<br/>Loans and reminders"]
    p2 --> p3
```

Here Accounts and Catalog are built at the same time, and Loans waits for both. To change what a phase waits for, open the phase's menu and choose **Wait for Phase 1** or **Run alongside Phase 1**. A phase that's already running never starts waiting.

## Edit the plan

You can shape the plan yourself, or ask the Agent: "Move exports to a later phase."

- A **phase's menu** has **Rename**, **Add task**, **Add phase after**, **Wait for…** or **Run alongside…**, and **Delete phase**.
- A **Task's menu** has **Rename**, **Add task after**, **Open Task** and **Delete task**. Open a Task to change its words and owner, move it up or down, and select **Save changes**.
- **Start the plan here**, on a later phase of a plan that isn't approved yet, starts the plan at that phase. The phases before it count as done, and their unanswered tasks are removed.
- **Start from a template** replaces the plan with one of the plan templates. **Switch template** changes it later. Switching replaces the plan's phases and Tasks, so you choose **Keep my plan** or **Switch and lose changes**.

Done phases never change, and an active phase can't be deleted.

## Approve the plan

**One shot** accepts the initial plan automatically unless you asked it to wait, your approval is required, a check is unmet or a required step is still yours. When a decision is needed, open **Waiting on you** above the message box.

- **Approve and accept the plan** starts building.
- **Another round…** lets you write a note, then **Send back for another round** returns the plan to the Agent.

Later changes the Agent proposes to an approved plan show as their own card: **Accept change** or **Decline**.

## Try the work before completion

In **One shot**, you can say "Let me try the game before I approve the project" or "Show me the art for review before you finish." The Manager checks that you can open the working result privately and continues once the phase checks pass. Select [**Open Preview**](review-and-ship.md#try-it-in-preview) to play the game. Choose **Give feedback** whenever you want to suggest a change.

To pause a phase, say "Wait for my approval before finishing this phase." Orchestra also waits when a project requirement calls for your approval. Opening a preview or giving feedback never counts as your approval.

## Review each phase

When your review is needed, the Code step says which phase is waiting. The review card includes the following details.

- The Agent's check of what finishes this phase, marking each criterion that's **Not met**, with notes.
- **Play the Preview**, when there's a web app to try.

Then choose **Approve and continue**, or **Another round…** and **Send back for another round** with a note.

## Reviews inside a request

Inside a phase, results settle when their owner submits them, after your [checks](review-and-ship.md#checks) run. When a request's last Task ends, the Agent reviews the merged results once. It puts every finding into one fix Task for one subagent. A fix isn't reviewed again. Only Tasks that ask for review, approvals and work you directed wait for a decision.

If your team has a [Code reviewer](team-and-models.md#team-roles) profile, the Agent gives it the review instead, as the request's one fix Task. The Code reviewer checks the merged results against the request and fixes what it finds.

```mermaid
flowchart LR
    t1["Task A"] --> s{"All Tasks<br/>of the request<br/>ended?"}
    t2["Task B"] --> s
    s -- yes --> r["Agent reviews<br/>the merged results once"]
    r -- "findings" --> f["One fix Task"]
    r -- "all good" --> reply(["Reply to you"])
    f --> reply
    s -. "yes, with a<br/>Code reviewer" .-> cr["Code reviewer reviews<br/>and fixes, as the one fix Task"]
    cr --> reply
```

## When you're away

Guided phase reviews and required One shot phase reviews wait for your decision. Projects without a saved mode retain their timed reviews. Separate plan change proposals can still have a deadline. See [Recovery](../concepts/recovery.md#when-you-dont-answer).

## Related

- [From idea to plan](../get-started/idea-to-plan.md): the whole flow, step by step
- [Agents and Tasks](../concepts/agents-and-tasks.md): how Tasks settle
- [Review and ship](review-and-ship.md): checks, changes and Preview
