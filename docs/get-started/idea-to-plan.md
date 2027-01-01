# From idea to plan

Choose **File → New project**, describe what you want and check the suggested project type. You can change it without losing your brief. If the Agent needs a model, [connect it first](first-project.md#2-connect-the-agent).

On **What are we building?**, select **Add files**, paste a copied document or image into the brief, or drop files onto it. Pasted text stays editable. Check the filenames and use **Remove** to leave out a file. If your document already describes the project, choose the project type and send the files on their own.

Both modes send the files with the first message. You can find them later under **Artifacts → Inputs**.

## Choose how to work

| Mode | What happens after you send the brief |
| --- | --- |
| **Guided** (default) | Review the mind map, shape the design and approve the plan. Choose when to continue. Phase reviews wait for your decision. |
| **One shot** | The Manager maps your idea, designs it, plans the work and checks the private result. Routine phases, including the initial plan, continue immediately without an approval prompt or countdown. |

A game starts with art direction and a gameplay scene. Video projects use a storyboard and shot list. A 3D model uses a concept sheet and materials. Research starts with the question and sources. Apps and websites offer screen templates. The walkthrough below follows a Guided app.

## Follow work and give feedback

Open **Progress** to see the current activity, saved stages and team. Select **Watch me work** to open Project Chat. Answer questions directly on **Progress** or the current Guided step. Pick an option and add an optional note, or type your own answer. Select **Send answer** to confirm or **Skip** to continue without answering. For a Task that asks you to choose, pick an option and select **Submit choice**. A timed decision shows its deadline.

You can give feedback at any time. For a phase decision, choose **Feedback and approval**. If the Manager needs an asset decision, select **Review assets**. You can also open saved work through **Artifacts** beside **Project stages**.

**One shot** stays on after feedback. When the next phase or another round starts, Orchestra returns from Project Chat to **Progress**. If you have an unsent message, another decision to make, or a different view open, you can stay there and reopen **Progress** when ready.

When the last phase finishes, **Progress** puts the result first. Select **Play game** or **Open preview** to try the build, or open the delivered media and files. The preview is private, and opening it approves and publishes nothing. You can still give feedback on any stage.

If the Manager stops before the work is done, **Progress** says so and offers **Retry**. When Orchestra has already scheduled another start, you see the time instead. See [Your recovery controls](../concepts/recovery.md#your-recovery-controls).

After the plan is complete, ask in Chat for what you want. “Find out why the dog sometimes jumps twice” is an investigation the Manager can handle with a Task in **Work**. “Add a new lakeside level” adds a feature, so the Manager proposes a phase. Once the proposal is accepted, including by the configured default, **One shot** starts it automatically.

Under **Project stages**, the gold marker shows the current stage. **Saved** means the stage has a saved artifact. **Approved** means the plan was accepted. Select a saved stage to inspect it, or choose **Give feedback** and select the stage your note concerns. For example, “Keep the camera above the skier so I can see the next turn.” A note keeps the revision you selected, even if another version arrives. Check the Manager’s response and the new version to confirm the change.

### Choose a progress scene

On **Progress**, open **Scene** to change the animation for this project. You can also change it while a **Guided** step is running. Orchestra remembers your choice on this device.

| Summit lift | Neural spark |
| --- | --- |
| ![A penguin riding a red cable car above snow-covered trees, with gold stops along the cable](../images/progress-summit.png) | ![Violet and blue signals flowing into a brain, with extra amber pulses while tools run](../images/progress-neural.png) |
| The gondola moves when the project changes stage or build phase. During a long Task the snow keeps falling and the car stays at the same spot. | Signals travel along curved paths as the Agent works. Extra amber pulses appear during **Using tools**. |

Check **Project stages** and **View work** to see what finished. The scene shows activity and gives no time estimate. It holds still when a question needs your attention and disappears when you pause the project. With reduced motion enabled, you see still pictures.

- **Default** follows [Settings → Personalization](../reference/settings.md#personalization).
- **Automatic** matches this project's type, even if you chose a favorite in Settings.
- **Off** in the **Scene** menu hides this project's animation. If the menu is missing, check whether **Project activity animation** is off in Settings.

### Switch modes

To switch modes on **Progress**, select the other mode and read what will change. **Preview message** shows exactly what the Manager will receive in Project Chat. Confirm the switch to send it, or choose **Cancel** to keep your mode without sending anything. Existing assignments continue.

- **Guided** asks the Manager to wait at the next checkpoint for your review.
- **One shot** resumes from saved work. A routine phase already waiting for review can continue immediately. You can [ask to try the work](../guides/plans-and-review.md#try-the-work-before-completion) while the Manager continues. Orchestra still waits if you asked it to stop, your approval is required, a check failed or a Task needs your input. Publishing and spending still require your approval.

## The four steps

The top bar includes **Chat** and four numbered steps. Hover over a step or focus it to check its status.

| Step | What its line says as you go |
| --- | --- |
| 1 · Mind map | Not started → 1 mind map |
| 2 · Design | Not started → Design in progress · 2 of 3 screens ready → 1 design · 3 screens |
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

When the Home screen is ready, Design mode opens it, and the bar offers **Design the other screens** or **Skip for now**. The Agent writes the screens in HTML and CSS, in the Home screen's look. Follow links directly on the **HTML** screens. If a screen is still empty, [check how many screens are ready](../guides/design-mode.md#while-screens-are-in-progress).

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

When a phase is ready, open its result from **Project progress** or the **Phase review** card in Chat. Choose **Play game** to try the game, **Play the Preview** to open a managed web app, or **Watch video** or **View image** to inspect the submitted files in Studio. The screenshots below the result show what the agent checked.

A game with a single submitted static build can open privately from its saved revision. Apps that need a server or a build step need a working project Preview. If you cannot open the result, ask the Manager to provide a playable build or attach the exported files.

You can open the result before deciding. Choose **Feedback and approval** from Project progress to return to the review in Chat. Review the checks and any criteria marked **Not met**, then choose one of the following.

- **Approve and continue** to start the phases that waited for this one.
- **Another round…** and **Send back for another round** to ask for fixes.

![Plan mode in the Flow layout, with Accounts waiting for review and Catalog still active. The chat window shows the Accounts phase review with Another round and Approve and continue.](../images/plan-phase-review.png)

*A phase waiting for your review while the next phase keeps working.*

## When you're away

Guided phase reviews stay open until you decide. In One shot, the Manager asks only when something blocks the work or needs your decision. For timed requests, check the deadline on the card.

| Waiting on you | If you don't answer in time |
| --- | --- |
| A phase review | Guided waits. One shot continues immediately unless you required approval, a check failed or a Task still needs your input. |
| A change to the plan | Accepted by default |
| A question from the Agent | The Agent goes on without an answer |
| A Manager takeover request | Waits for you unless you enabled [Automatic Manager takeover](../concepts/recovery.md#automatic-manager-takeover) for this project. |
| A task the Agent gave you | The Agent goes on without it |

Timed requests give you 10 minutes by default. Change it in **Settings → Limits → Decide by default after**. The Agent never decides its own plan, change or takeover; a default uses your decision path and is marked as a default.

## Next steps

- [Plans and review](../guides/plans-and-review.md): edit plans, phase dependencies and reviews.
- [Design mode](../guides/design-mode.md): templates, themes, devices and pictures.
- [Review and ship](../guides/review-and-ship.md): checks, Preview and GitHub.
