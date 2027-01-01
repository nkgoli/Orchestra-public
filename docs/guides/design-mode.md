# Design mode

Design mode holds the project's screens. The Agent designs them with you, and subagents build the product from them. Open it with the **Design** pill in the top bar. [Project flow](../concepts/project-flow.md) shows where design fits.

Open **Assets** to [review images, audio, video and 3D models, request edits and approve versions for implementation](review-game-assets.md).

## What a design is

A design is a set of linked screens with a shared look, saved with every revision. The Agent writes new designs in **HTML and CSS**. Orchestra checks every save: a design holds no scripts, no web addresses and no remote styles. Links go to other screens, pictures are the project's own, and fonts are the ones bundled with Orchestra.

Older designs made of typed blocks still work, and you can edit those by hand. See [Edit a block design](#edit-a-block-design).

```mermaid
flowchart LR
    ask(["Your request"]) --> agent["Agent<br/>writes screens"]
    tpl["Template<br/>(optional)"] --> agent
    theme["Theme<br/>(optional)"] --> agent
    agent --> save{"Orchestra checks<br/>the save"}
    save -- "stored as a<br/>new revision" --> design[("Designs/name")]
    save -. "warnings: unreadable text,<br/>links to missing screens" .-> agent
    design --> view["Design mode<br/>Screen tabs · Device · Themes"]
    design --> tasks["Build Tasks<br/>get the screens' outline"]
```

## Start a design

The quickest way is to ask in chat: "Design the main screens of this app." With no design yet, the **Design** step leaves a request like that in the message box. If your team has a [Designer](team-and-models.md#team-roles) profile, the Agent gives it the design work and writes no designs itself.

To start one yourself, select **New design**:

1. Under **Start from**, choose **Blank** or one of 30 templates. Filter them with **All purposes**.
2. **Preview** a template's screens at **Desktop**, **Tablet** or **Phone** size.
3. Select **Use template**, enter a **Title** and select **Start**.

Try one of these three-screen examples. The trains, apartments, events, records and trails are fictional.

| Template | Purpose filter | What to try |
| --- | --- | --- |
| Rail journey | Dashboards or Shops | Choose the available train, check each stop and open the sample ticket. |
| Museum exhibition | Editorial, Marketing or Learning | Inspect a print and find the gallery on the visitor map. |
| Apartment finder | Shops or Marketing | Open Apartment 04 and compare the room dimensions with the furnished plan. |
| Independent record label | Editorial or Marketing | Browse the two releases, open a tracklist and expand the recording credits. |
| Trail guide | Learning or Editorial | Trace the climb on the elevation chart and tick off sightings in the field notes. |

A design you start from a template is the project's own copy. Ask the Agent to make every screen your product's own.

![Support inbox template preview with the Screen selector on the left and Use template on the right](../images/support-inbox-template-preview.png)

*A template preview. Choose a screen to see what opens when someone selects a link, then select **Use template**.*

## While screens are in progress

The Agent can save screen names before filling in the design. Open a screen marked **Design in progress** to see how many screens are ready in this design. If another screen is ready, use its **View** button to open it.

A screen can also be waiting for artwork from a Task. Check **Work** for that Task. The project’s **Design** step counts screens across all designs, so its total can differ from the one you’re looking at.

- **Empty screen in this revision** means you’re reading an earlier save. Choose **Back to the latest** to check the current version.
- **Couldn’t draw this screen** or **Couldn’t open this design** means the viewer had trouble loading it. Choose **Retry**. Your saved revision stays intact.

## Look at a design

![Design mode showing the Overview screen of an HTML design called Folio Ledger, a revenue dashboard. Above it are the design picker, "Revision 3, saved by the Agent", New design, History, Themes, Remove, the screen tabs, Point, the HTML badge and Device set to Desktop. The chat is minimized to a bubble.](../images/design-mode.png)

*An HTML design. Follow links directly or use the tabs to switch screens.*

| Control | What it does |
| --- | --- |
| **Open a design** | Select the current design’s title to switch designs. |
| **Click through** | On block designs only. Turn it off to edit the blocks or leave it on to follow links. |
| **Device** | Preview the screens as **Web**, **Desktop**, **Tablet** or **Phone**. The design itself doesn't change. |
| **Point** | On an HTML design, point at a part of the screen so your next message names it. See [Point at part of a screen](#point-at-part-of-a-screen). |
| **Themes** | Apply a ready-made look. See [Themes](#themes). |
| **History** | Open an earlier revision to read. **Back to the latest** returns. |

The bar shows the revision you're looking at and who saved it, the Agent, a subagent or you. HTML designs are shown in an isolated view with scripts and network access turned off. If Orchestra's browser isn't set up on this computer, Design mode says so: install it with **Settings → General → Install agent tools**.

## Change a design by talking

The chat floats over Design mode. Drag it by its bar or move it with the arrow keys, or select **Minimize** to leave a chat bubble you can drag anywhere. A dot on the bubble means something waits on you.

A message you send from Design mode includes the design and screen in view, so you can talk about what you see. It also names the part you pointed at, or in a block design, the block you selected:

- "Make the due date stand out on this screen."
- "Add an empty state for when there are no loans."
- "Try a warmer palette and a serif heading font."
- "Draw this as a wireframe first, so we can settle the layout."

When the Agent saves, Orchestra tells it about words that won't be readable on their background (below WCAG contrast of 4.5:1, or 3:1 for large text) and links to screens that don't exist yet. The design is still saved; the Agent fixes what it can see.

### Point at part of a screen

To change one part of an HTML design, point at it instead of describing where it is:

1. On the latest revision, select **Point** beside the **HTML** badge. The screen shows as a picture. Each part you can point at is outlined and named as you move over it.
2. Select the part you mean, or move between parts with the arrow keys and press **Enter**. Select it again to let it go.
3. Say what to change in the message box. The box names the part, for example **About Folio Ledger › Overview › Heading “Revenue overview”**. Select **×** to leave it out of the message.

![Design mode with Point on, over the Overview screen of Folio Ledger. The Revenue overview heading is outlined, and the line above the screen reads: Pointing at Heading “Revenue overview”. Say what to change in the message box. In the floating chat, the message box names About Folio Ledger › Overview › Heading “Revenue overview”, above the words Make this heading smaller, so the numbers stand out.](../images/design-point.png)

*Pointing at a heading. The message box names it, so the message only has to say what to change.*

Select **Point** again, or press **Escape**, to return to the live design. The part you pointed at stays named in the message box. The Agent gets the part's place on the screen and its words with your message. The sent message says what it was about; select that line to open the screen again.

You can also [point at part of the app](review-and-ship.md#point-at-part-of-the-app) or [compare a saved design with the running app](review-and-ship.md#compare-a-design-with-the-running-app).

## Themes

**Themes** lists about seventy themes, light and dark, with readable text measured for each. Themes the Agent picked for this design appear first, under **Suggested for this design**, with its reasons. Filter by **Light**, **Dark** or **Light and dark** and by the kind of project. **Apply** saves the theme as a new revision.

Orchestra filters and converts themes; it never picks one. Save your own edits before applying a theme, because a theme applies to the saved design. A design drawn as a wireframe shows no theme until you turn off **Wireframe** under **Look**.

## Pictures

Templates mark places for pictures. To fill them:

- Attach a PNG, JPEG, GIF or WebP to a message and ask the Agent to use it on a screen.
- Ask for a Task that makes pictures: a design Task's subagent can generate images and place them in the design.

A design can show only the project's own pictures, never a web address.

## Edit a block design

Block designs can be edited by hand. HTML designs are changed by asking the Agent. Turn off **Click through** to edit:

- **Blocks** lists the blocks you can drag onto the screen: layout, content, navigation, controls and more. Choose a block on the screen to change its properties.
- **Goes to** on a button or link sets the screen it opens.
- **Make component** turns the selected block into a component that other screens can place. Changing it changes every screen that places it.
- **Look** sets the title, what the screens are for, colors, fonts, corner radius and spacing.
- The screen bar adds, renames, moves and deletes screens.
- **Save** stores your edits as a new revision.

**Remove** takes a design out of Design mode for you and the Agent; its earlier revisions stay on record. Only you and the Agent can remove a design.

## From design to code

When the plan cites a design, each build Task carries the outline of the screens it builds. The Agent can also read a design's look as design tokens, one variables file for colors, fonts and spacing, so build Tasks use the same names in code instead of copying values. A subagent checking its work in a browser can compare its result with the screen it built.

## Related

- [From idea to plan](../get-started/idea-to-plan.md): design as part of the whole flow
- [Plans and review](plans-and-review.md): plans that cite screens
- [Bundled tools](../reference/bundled-tools.md): the browser that draws designs
