# From idea to plan

This walkthrough builds something new the long way: map the idea, design the screens, agree on a plan, then build it phase by phase. It takes longer than a single request, but you see and shape the product before any code is written. [Project flow](../concepts/project-flow.md) explains why the steps exist.

**Before you start:** choose **File → New project**. A new project opens on the **guided start**, a screen for each step, each with **Skip**, and this page follows it. If the Agent has no model yet, connect it first, as in step 2 of [Your first project](first-project.md#2-connect-the-agent).

## The four steps

The top bar shows the project's views as pills: **Chat**, then the numbered steps **Mind map**, **Design**, **Plan** and **Code**. Hover over or focus a step's pill to see where it stands:

| Step | What its line says as you go |
| --- | --- |
| 1 · Mind map | Not started → 1 mind map |
| 2 · Design | Not started → 2 designs · 9 screens |
| 3 · Plan | Not started → Draft · 3 phases → Waiting for your approval → Approved · 3 phases |
| 4 · Code | After the plan → Building phase 1 of 3 → Phase 1 of 3 waits for you → Done |

While the guided start is on, a step with no work yet shows its own screen, with an action and **Skip**. A step's button sends your words to the Agent as your message, asking for that step alone, so you see each result before the next one. Nothing gates the steps: you can skip one, go back, or start anywhere with the pills. Without the guide, opening an empty step puts a starting request in the message box instead.

```mermaid
flowchart LR
    m["1 · Mind map"] -- "next, or skip" --> d["2 · Design"]
    d -- "next, or skip" --> p["3 · Plan"]
    p -- "Start building" --> c["4 · Code"]
    c -- "each phase:<br/>you review" --> c
```

## 1. Map the idea

The guided start opens on **What are we building?** Describe the product in a sentence or two, or start from **A game**, **An app**, **A website**, **A tool** or **Research**. Then select **Create the mind map**. For example:

> A neighborhood tool library: members borrow drills and ladders, see what's available, and get a reminder when a loan is due.

![The guided start's first screen, What are we building?, in a project called Tool Library. A path across the top shows Mind map, Look, Screens, Feature tree and Build. Below the heading are buttons for kinds of project, the description of a neighborhood tool library, and the buttons Create the mind map and Skip the mind map.](../images/guided-start.png)

*The guided start's first screen, with the project described.*

While the Agent works, the screen draws a map taking shape beside the Agent's progress. The Agent maps the people who use the product, what each of them decides, the information they need and what can wait for a later version. Open the chat from its bubble and shape the map:

- "Add a branch for the volunteers who run the library."
- "Move reminders to a later version."

![The Mind map step. A mind map titled Tool Library branches into Members, Catalog, Loans, Volunteers and Later, each with its own ideas, such as Search tools and Due-date reminders. The chat is minimized to a bubble in the corner.](../images/mind-map.png)

*A mind map for a tool-lending app, with a branch for ideas that can wait.*

When the map is ready, a bar above it offers **Design the screens** or **Skip design**.

> [!TIP]
> Opened a folder that already has code? In Chat, select **Map this code**. The Agent creates architecture and flow diagrams and plans the first change. For a quick fix, you can simply type the request in Chat.

> [!NOTE]
> If you leave the guide, open Project Chat. In a new project, you can start a mind map for a game, app, video or research project. Each starter opens an editable draft. Your own words stay in the message box until you send them. Select **Step by step** to return to the guide. Without the guide, the Agent asks you how to go on after the mind map and after the designs, with options in **Waiting on you**. If you don't answer within your wait time, 10 minutes by default, it goes on with the option it proposed.

## 2. Design the screens

Select **Design the screens**. **Give it a look** offers two starting points: a ready-made design from the templates, shown with their pictures (**Preview** shows a template's screens), or **Brand new**, a look the Agent creates for your idea. Pick one and select **Design the Home screen**; with a template picked, the button names it. The Agent designs that one screen first, so you see the look before the rest.

![The guided start's Give it a look screen. The path shows Mind map done and Look in hand. Under Start from, a Brand new card is selected beside template cards with pictures: SaaS landing, Phone app, a dashboard and a support inbox. Below are Design the Home screen and Skip design.](../images/guided-look.png)

*Give it a look: a template or a brand-new look, with the Home screen first.*

When the Home screen is ready, Design mode opens it, and the bar offers **Design the other screens** or **Skip for now**. The Agent writes the screens in HTML and CSS, in the Home screen's look. Each design opens in **Click through**: select links and buttons to move between screens as a person would.

- **Ask about what you see.** A message you send from Design includes the screen in view: "Make the due date stand out on this screen."
- **Try other sizes.** **Device** previews the screens at desktop, tablet or phone width without changing the design.
- **Try another look.** **Themes** lists ready-made themes, starting with any the Agent marked **Suggested for this design**. Applying one saves a new revision.

![Design mode showing an HTML design called Folio Ledger: a revenue dashboard with a sidebar, a blue revenue card with a bar chart and a card of amounts still to collect. The bar above shows the revision, History, Themes and the Device choice.](../images/design-mode.png)

*Design mode with a design started from the Dashboard template. The bar shows its revision and who saved it.*

When the screens are ready, the bar offers **Grow the feature tree**. See [Design mode](../guides/design-mode.md) for everything Design can do.

## 3. Grow the feature tree

The feature tree is the plan: phases, each with the Tasks that build it. **Grow the feature tree** turns your mind map and screens into one. Select **Create the feature tree**.

The Agent proposes phases of Tasks. Each Task cites the screens and branches it builds. Read the plan in **Phases** as a **Flow**, **List**, **Board** or **Outline**. Phases that don't depend on each other run side by side; a phase waits only for the phases it names.

When the tree is ready, the Plan step says **Waiting for your approval**, and the bar says **Your feature tree is ready**. Look it over, then:

- **Start building** in the bar, or **Approve and accept the plan** in **Waiting on you**, approves it and starts the build. A short card, **Your project is running**, sums up what you made. Select **Watch it build**.
- **Ask for changes** opens the chat. **Another round…** in **Waiting on you**, then a note and **Send back for another round**, has the Agent revise the tree.

![Plan mode in the Flow layout for Tool Library. Planning waits for review, and three phases follow: Members and catalog, Loans and reminders, and Volunteers and release, each with its tasks. The bar above says Your feature tree is ready, 3 phases, with Start building and Ask for changes.](../images/guided-feature-tree.png)

*The feature tree, ready for your approval.*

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
