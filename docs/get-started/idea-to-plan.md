# From idea to plan

This walkthrough builds something new the long way: map the idea, design the screens, agree on a plan, then build it phase by phase. It takes longer than a single request, but you see and shape the product before any code is written. [Project flow](../concepts/project-flow.md) explains why the steps exist.

**Before you start:** open a project with a connected Agent, as in steps 1 and 2 of [Your first project](first-project.md). An empty project works well: **File → New project**.

## The four steps

The top bar shows the project's views as pills: **Chat**, then the numbered steps **Mind map**, **Design**, **Plan** and **Code**. Hover over or focus a step's pill to see where it stands:

| Step | What its line says as you go |
| --- | --- |
| 1 · Mind map | Not started → 1 mind map |
| 2 · Design | Not started → 2 designs · 9 screens |
| 3 · Plan | Not started → Draft · 3 phases → Waiting for your approval → Approved · 3 phases |
| 4 · Code | After the plan → Building phase 1 of 3 → Phase 1 of 3 waits for you → Done |

When a step is empty, opening it puts a starting request in the message box, citing the step before it. Edit it or send it as it is. Nothing gates the steps: you can skip one, go back, or start anywhere.

```mermaid
flowchart LR
    m["1 · Mind map"] -- "you pick an option" --> d["2 · Design"]
    d -- "you pick an option" --> p["3 · Plan"]
    p -- "you approve" --> c["4 · Code"]
    c -- "each phase:<br/>you review" --> c
```

## 1. Map the idea

Until you send the Agent its first message, Project Chat shows **Start with a mind map** with three starters: **Plan and execute an app**, **Plan and execute a game** and **Plan and execute research**. Choose one. The Mind map step opens, and the message box holds the start of a sentence, such as "Mind map an app idea for". Finish the sentence and send it. For example:

> Mind map an app idea for a neighborhood tool library: members borrow drills and ladders, see what's available, and get a reminder when a loan is due.

The Agent maps the people who use the product, what each of them decides, the information they need and what can wait for a later version. Shape it in chat:

- "Add a branch for the volunteers who run the library."
- "Move reminders to a later version."

![The Mind map step. A mind map titled Tool Library branches into Members, Catalog, Loans, Volunteers and Later, each with its own ideas, such as Search tools and Due-date reminders. The chat is minimized to a bubble in the corner.](../images/mind-map.png)

*A mind map for a tool-lending app, with a branch for ideas that can wait.*

You can also select the **Mind map** pill at any time: with no mind map yet, the message box holds "Mind map this project: its people, its features and its constraints."

> [!TIP]
> Opened a folder that already has code? The chat says **This folder already has code** and offers **Map this code** instead. The Agent maps the code as it is into architecture and flow diagrams, then plans its first change for you to review.

When the map is ready, the Agent asks you to choose how to go on, with options in **Waiting on you**. If you don't answer within your wait time, 10 minutes by default, it goes on with the option it proposed.

## 2. Design the screens

Select **Design**. With no design yet, the message box holds a request such as "Design the screens for the features in Diagrams/tool-library." Send it.

The Agent chooses a visual direction, or starts from one of 25 templates with a theme, and writes the screens in HTML and CSS. Each design opens in **Click through**: select links and buttons to move between screens as a person would.

- **Ask about what you see.** A message you send from Design includes the screen in view: "Make the due date stand out on this screen."
- **Try other sizes.** **Device** previews the screens at desktop, tablet or phone width without changing the design.
- **Try another look.** **Themes** lists ready-made themes, starting with any the Agent marked **Suggested for this design**. Applying one saves a new revision.

![Design mode showing an HTML design called Folio Ledger: a revenue dashboard with a sidebar, a blue revenue card with a bar chart and a card of amounts still to collect. The bar above shows the revision, History, Themes and the Device choice.](../images/design-mode.png)

*Design mode with a design started from the Dashboard template. The bar shows its revision and who saved it.*

After the designs, the Agent asks you again how to go on. See [Design mode](../guides/design-mode.md) for everything Design can do.

## 3. Agree on the plan

Select **Plan**. With no plan yet, the message box holds a request such as "Plan how to build the screens in Designs/tool-library, in phases." Send it.

The Agent proposes phases of Tasks. Each Task cites the screens and branches it builds. Read the plan in **Phases** as a **Flow**, **List**, **Board** or **Outline**. Phases that don't depend on each other run side by side; a phase waits only for the phases it names.

When the plan is ready, the Plan step says **Waiting for your approval**, and the Plan pill marks what waits on you. Decide in **Waiting on you**:

- **Approve and accept the plan** to start building.
- **Another round…**, then write a note and select **Send back for another round**, to have the Agent revise it.

You can also edit the plan yourself: the Plan menus add, rename and delete phases and tasks. See [Plans and review](../guides/plans-and-review.md).

## 4. Build, phase by phase

Once you approve, the Agent files the Tasks of every phase that's ready, and subagents build them. The Code step says, for example, **Building phase 1 of 3**. Follow the work in **View → Work** and the changes in **Code**.

When a phase's work is done, it waits for your review: **Phase 1 of 3 waits for you**. The review shows the Agent's check of what finishes the phase, marking any criterion that's **Not met**. When there's a web app to try, select **Play the Preview** first. Then:

- **Approve and continue** to start the phases that waited for this one.
- **Another round…** and **Send back for another round** to ask for fixes.

![Plan mode in the Flow layout, with Accounts waiting for review and Catalog still active. The chat window shows the Accounts phase review with Another round and Approve and continue.](../images/plan-phase-review.png)

*A phase waiting for your review while the next phase keeps working.*

## When you're away

Anything that waits on you has a default, so a long wait never stalls the project. Each card shows when its default applies.

| Waiting on you | If you don't answer in time |
| --- | --- |
| A phase review | Approved by default |
| A change to the plan | Accepted by default |
| A question from the Agent | The Agent goes on without an answer |
| A takeover of a stalled Task | Allowed by default |
| A task the Agent gave you | The Agent goes on without it |

The wait is 10 minutes by default. Change it in **Settings → Limits → Decide by default after**. The Agent never decides its own plan, change or takeover; a default uses your decision path and is marked as a default.

## Next steps

- [Plans and review](../guides/plans-and-review.md): edit plans, phase dependencies and reviews.
- [Design mode](../guides/design-mode.md): templates, themes, devices and pictures.
- [Review and ship](../guides/review-and-ship.md): checks, Preview and GitHub.
