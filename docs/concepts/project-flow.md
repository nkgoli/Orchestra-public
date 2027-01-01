# Project flow: from an idea to working code

A small change goes straight to work: ask for it in **Project Chat**. A new product or a large goal benefits from agreeing on the idea, the screens and the plan first. The tabs beside the project name show the four steps. In **Guided** mode you choose when to move on.

```mermaid
flowchart LR
    idea(["Your idea"]) --> map
    map["1 · Mind map<br/>who it's for, what it does,<br/>what comes later"]
    design["2 · Design<br/>the screens and their look"]
    plan["3 · Plan<br/>phases and Tasks that build<br/>the screens and branches"]
    code["4 · Code<br/>subagents build, check<br/>and deliver"]
    map -- "you choose" --> design
    design -- "you choose" --> plan
    plan -- "you approve" --> code
    code -. "Preview, review,<br/>next request" .-> idea
```

Each tab shows where its step stands. The flow is a guide, not a gate: you can start at any step, skip one or go back.

## The guided start

An empty project offers **Guided** and **One shot**. Both use the same saved work. In Guided you choose when to move on. In One shot the Manager proceeds through authorized stages to a private result. You can switch modes from **Progress**. When you open a folder with existing code, you start in **Chat**. Ask for a change directly, select **Map this code** to explore the project first, or choose **Step by step** to follow the guide.

```mermaid
flowchart TD
    idea["What are we building?"] -- "Create the mind map" --> look["Give it a look"]
    idea -. "Skip" .-> look
    look -- "Design the Home screen" --> home["Home screen ready"]
    look -. "Skip design" .-> tree["Grow the feature tree"]
    home -- "Design the other screens" --> tree
    home -. "Skip for now" .-> tree
    tree -- "Create the feature tree" --> ready["Feature tree ready"]
    ready -- "Start building" --> build(["The build runs"])
```

- **A step without work shows its own screen**, with its action and **Skip**. While the Agent makes the step, the screen shows it taking shape beside the Agent's progress. When it's ready, a bar above the canvas offers the next step.
- **Only you send.** A step's button sends your words to the Agent as your message, asking for that step alone, and the Agent does just that step. Skipping sends nothing.
- **Start building is your approval.** It approves Phase 0 of the plan, as **Approve and accept the plan** does, and the build starts.
- **Imports preserve progress.** A project file arrives paused with its history. The steps it already holds show as done. Resume the project when you're ready to work.
- **Leave it any time.** **Leave the guide** takes you to Project Chat. While the project has nothing made yet, the chat's welcome card offers **Step by step** to come back. The guide remembers where you are on this computer only.

Without the guide, an empty step offers a starting request in the message box, citing the step before it.

## How the Agent uses the flow

For a new product or a large goal, the Agent maps the idea, designs the screens and then plans Tasks that cite the screens and branches they build. On the guided start you choose each next step, and the Agent does one step at a time. In One shot the Agent picks routine details and asks about missing inputs and required approvals. An ordinary chat request with no mode selected keeps the existing project workflow. [Review the steps and deadlines](../get-started/idea-to-plan.md).

## 1 · Mind map

The mind map captures the idea before anything is designed: the people who use the product, their decisions, the information each one needs and what can wait for a later version. Ask the Agent to add, move or drop branches. For example: "Move exports to a later milestone."

## 2 · Design

**Design** holds the project's screens. The Agent writes designs in HTML and CSS, starting from a blank design or from one of 30 templates such as a dashboard, a museum exhibition, a rail journey or a support inbox. Each design has a theme you can change, and screens link to each other so you can click through them.

- [**Design in progress**](../guides/design-mode.md#while-screens-are-in-progress) shows how many screens are ready, even while the Manager works on the plan.
- Follow links directly on **HTML** screens. On block designs, turn **Click through** off to edit the blocks.
- **Device** previews a screen at desktop, tablet or phone width without changing the design.
- A message you send from **Design** includes the screen you're looking at, so "Move the filter above the list" applies to that screen.
- When a save contains words that won't be readable on their background, or links to a screen that doesn't exist yet, the Agent gets a warning so it can fix the design.

See [Design mode](../guides/design-mode.md) for the full guide.

## 3 · Plan

In **Progress**, look below **Project stages** for **Phase progress**. The count starts at Phase 1 because Phase 0 covers planning. The timeline follows the current work, including phases running in parallel. Choose **Show all phases** to see the full history and upcoming work. Expand a phase to see its goal and Tasks. Choose **View assets** to open its deliveries.

In **Assets**, use **All phases** to choose a phase or **No linked phase** to find files without a matching Task in the plan. Each phase shows the latest version of each asset delivered in that phase, incoming Task files and game builds. Combine the phase with search, type or review status. **Approved versions** shows the approved revision in its own phase. **Reset filters** returns to the full library.

**Plan → Phases** shows the plan as phases of Tasks. You can view it as **Flow**, **List**, **Board** or **Outline**. Optional **Architecture**, **Flowchart** and **Sequence** diagrams sit beside it.

Phases run side by side unless one depends on another. A phase names the earlier phases it waits for, so unrelated parts of a product can be built at the same time:

```mermaid
flowchart LR
    p0["Phase 0<br/>Planning"] --> p1["Phase 1<br/>Sign-in"]
    p0 --> p2["Phase 2<br/>Catalog"]
    p1 --> p3["Phase 3<br/>Checkout"]
    p2 --> p3
```

In this plan, Sign-in and Catalog run at the same time once you approve the plan, and Checkout waits for both. Each active phase takes work and has its own review.

When the Agent proposes a plan or a change to it, the proposal waits for your decision in **Project Chat**. Request changes or approve it. See [Plans and review](../guides/plans-and-review.md).

## 4 · Code

Once the plan is approved, the Agent files the Tasks and the subagents build them. Tasks cite the screens and plan items they implement, and each subagent receives the outline of the design screens it builds. Follow the work in **View → Work**, inspect changes in **Code**, and try the result in **Preview**. See [Agents and Tasks](agents-and-tasks.md) and [Review and ship](../guides/review-and-ship.md).

## Next steps

- [From idea to plan](../get-started/idea-to-plan.md): a hands-on walkthrough of the four steps.
- [Design mode](../guides/design-mode.md): templates, themes, devices and pictures.
