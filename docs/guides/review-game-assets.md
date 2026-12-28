# Review project assets

Select **Assets** in the sidebar or open **Artifacts → Assets** to review images, audio, video, 3D models and Studio recipes. The project library keeps the version you approve available for future Tasks. You can try changes without replacing that version.

Search by asset name, Task title or file path. Choose **Approved versions** to open the exact version you approved, even when a newer draft exists. **Reset filters** returns to the full library.

## Arrange approved models in 3D Studio

Open **Assets → 3D Studio** once the project has an approved GLB. Drag a model onto the grid or add it from the shelf. **Duplicate** makes another copy you can edit separately.

1. Select a copy on the canvas or in **Selected object**. Drag or use the arrow keys to move it. Enter precise position, rotation and scale in the inspector. **Fit scene** brings the whole layout back into view.
2. Try **Tint**, **Finish** or an approved image under **Texture**. The model needs texture coordinates on the surfaces you want to change. **Reset material** restores the original look.
3. Choose an embedded **Animation** for each moving object. Press **Play** to see the clips together, or drag the time control to inspect a pose. Try different lighting and **Top view** to check spacing.
4. **Save layout** downloads a small `scene.orchestra.json` file containing placements, settings and exact project asset versions. **Open layout** checks those versions and file hashes before replacing the current scene. Keep the original approved files in the project.
5. To request an implementation, enter **Scene instructions** and choose **Send scene to Manager**. This sends a draft request to Chat. You can keep experimenting locally without sending anything.

A layout can hold 32 placements using up to four distinct approved models and four distinct approved textures. Earlier approvals stay unchanged. Verify the scene under the game's lighting in Preview.

### Compare with the concept

In a model review, select **Compare image**. Pick an approved PNG or JPEG, or **Choose local image** for a private reference up to 16 MiB and 16 megapixels. The local image stays out of the capture. To give the agent that reference, attach it to the Task separately.

## Ask for a Blender model

Write the tool and deliverables into your brief. For example, “Create a turtle in Blender. Give me the editable model and a preview. Wait for my approval before putting it in the game.”

You can also ask for a standalone model. With the bundled 3D Creation tool, look for `scene.blend` in **Task Output** and review the exported GLB in **Assets**. The Manager is instructed to carry your tool requirement into related revisions and ask before switching if Blender is unavailable.

Ask for a nine-view inspection sheet to compare the silhouette, wireframe, back, close-up and reference or angled view alongside the four standard views. For a smaller check, ask for a four-view sheet. In **Task Output**, open `review.png` to compare front, right, top and camera views. The first three show the whole model even if the chosen camera cuts it off. Give feedback about a specific part, for example, “Curve the front flippers more and keep the shell as it is.” The built-in 3D tool can revise individual parts from the saved recipe. Generating this sheet requires no extra approval.

For a mixed project, name the parts that need Blender. For example, “Build a Three.js pond game. Create the turtles in Blender. Use code for the ripples and reeds.” The project follows the game workflow. You can inspect the turtles in **Assets** and play the combined result in **Preview**.

If you leave the tools open, the team chooses an approach from your description. You can add or change requirements later in Project Chat. If the team needs to know which parts must use Blender, the Manager can ask you to choose. Independent work can continue while you decide.

## Play and compare game builds

Open **Preview** to play the most recent eligible private game. Orchestra checks for a submitted static build with a root `index.html`, a passing browser check and no failed required checks. The Task can still be in progress. Preview uses the saved files so ending the agent’s test session leaves the game available. Reopen Preview after restarting Orchestra to restore it. A playtest does not approve assets or publish the project.

For a Three.js game, open **Assets** and look for **In-game models**. Orchestra draws named groups from the submitted game in a separate local browser. Select a group, switch between **Top**, **Angled** and **Side**, or use **Compare with…** to see the same group in another build. **Send feedback** includes the exact build and view. **Refresh models** picks up new submissions.

These views show the game's own geometry and materials, with repeated objects spaced apart. They show up to 15 examples per group and 12 groups per build. They are not editable Blender sources or separately approvable models. For independent approval and reuse, deliver a GLB for each model and keep the editable source. Three.js authors can give an instanced mesh a stable name or set `mesh.userData.orchestraReview = true` on a named mesh. Skinned models should use the GLB viewer.

## What One shot can use

Orchestra adds eligible files from verified Task Output to **Assets** automatically. Open a saved version to inspect it or give feedback at any time. **Verified Task Output** means Orchestra checked the delivered file. You still decide whether to approve its design.

In One shot, **One shot · Available locally** identifies the exact version new Tasks can use privately without waiting for a review. Choose **Available locally · One shot** in the review status menu to find these versions. A newer draft may exist. An explicit review requirement still applies, and Guided continues to require approval before implementation.

In One shot, you can ask for feedback in private Review or require approval of the finished game while the Manager builds with verified files. To pause integration, say “Wait for my approval before using the models.” Approving a phase leaves the approval status of individual files unchanged.

You can require approval for publishing, spending or permission changes while the Manager uses verified assets in the private build. For example, “Use licensed assets and credit their creators. No publishing or permission changes without my approval.”

One shot continues automatically when the phase checks pass and no decision is required. If checks remain unmet, Progress shows how many. Open **Feedback and approval** to review the gaps and request another round.

Choose **Approve** to keep a specific version available in either mode, even if newer drafts arrive. **Reject draft** excludes that version from new Tasks. Tasks already assigned keep the copies they received. Neither local use nor approval publishes your work.

## Review a Studio recipe

1. Choose **Review recipe** beside a file in the Chat delivery. You can also choose **Studio** in **Design → Assets** and open a card under **From Task Output**. You can review existing recipes with the creation tool switched off.
2. Try a lesson question, page through a document, inspect speaker notes, switch chart series, check a workflow’s grouped results or inspect a model’s top and front views. Orchestra builds the preview from the saved inputs. It runs no exported scripts and starts no scheduled work.
3. Choose **Save for review**. Use **Save note** for a reminder or **Request changes** to ask the Manager for a revision. Name the part to change, for example “On slide 2, show how four letters fit in each mailbox.”
4. Open the replacement and choose **New version of** the original asset under **Save as**. Use **Compare versions** to check both. Notes stay with the version you reviewed.
5. Approve the version you want future Tasks to use. Ask the Manager to reuse that asset by name. The Task receives the exact recipe and its saved feedback. Later drafts leave your approval in place until you choose a replacement.

Approval covers the recipe only. Check the final HTML, PDF, drawing or printable model separately in Task Output before sharing it.

## Try an image and a sound together

1. Expand **Project style** and enter your preferences under **Visual direction** and **Sound direction**. For a winter village, try “Amber windows against deep blue snow” and “Soft glass bells, no percussion.” **Save style** makes these preferences available to agents in this project. Clear the fields and save to remove them.
2. Choose **New asset**, or use the brief in an empty library. Ask for a winter village illustration and a short chime to play when the player lights a window. Ask to review both before the game is built.
3. Open the saved image or sound in **Assets**, or choose **Review** beside it in Chat. If it still appears under **From Task Output**, open it, name the asset, choose a category and select **Save for review**.
4. Select a window in the picture and write “Keep this window lit.” Try **Zoom**, **Background** and **Pixel art** to inspect edges and transparency. Notes remember a point relative to the image, even when you zoom.
5. Play the audio. Click the waveform or scrub to a particular moment, then choose **Mark time** to pause and attach a note. Try “Soften the second bell.” Use **Loop** to check whether the ending joins cleanly to the start. Video uses the same time controls.
6. Choose **Save note** to keep feedback in the library, or **Request changes** to ask the Manager for a new version. When it arrives, choose **New version of** the existing asset under **Save as**. **Compare versions** lets you inspect a reference alongside the current draft. Only the current draft receives new notes.
7. Choose **Approve v1** or the version you prefer. To decline a draft, choose **Reject draft** and **Confirm rejection**. A rejected draft stays in history. Restore it as a new draft if you change your mind. Rejecting a draft leaves any prior approval in place.

When the active plan requires approved assets and independent work has finished, look for **Review assets** in Progress or Chat. It opens the library. You can also find the request in **Needs you**. There is no automatic approval deadline for these assets. The count shows drafts available for review. Only approve the versions you want the Manager to use.

Use the type buttons and category menu to filter the library. Choose individual checkboxes or **Select all visible drafts**. Check the names and versions under **Approve collection**, then choose **Confirm and notify Manager**. Hidden selections stay out of that decision. The count at the top shows how many assets have a saved approval.

An approval and a Chat notification have separate receipts. If you leave Assets before delivery finishes, reopen it in the same session to check the status. If delivery is uncertain, check Chat before retrying. A message saying you approved something cannot replace a saved decision.

![The approved red lighthouse on the left and the proposed blue version on the right, with the requested change pinned to the tower](../images/3d-asset-review.png)

## Review a 3D model

1. Choose **New asset**, or use the brief on the empty library. For example, “Make a little harbor lighthouse for a puzzle game. Let me review the model before you build the level.” Choose **Ask the Manager**. For local generation, [use the built-in 3D Creation MCP](tools-and-mcp.md#create-a-3d-scene).
2. When the Task delivers a model, choose **Review in 3D** in Chat. If the delivery has multiple models, open the desired GLB by name. You can also choose **Refresh** in the library and open the delivery under **From Task Output**.
3. If the model is already in **Assets**, open its saved version. Otherwise name it **Harbor light**, choose **Props** and select **Save for review**. The first saved model becomes v1. The original file stays in that Task’s Output.
4. Drag to orbit and scroll to zoom. The arrow buttons and **Camera** presets also move the view. Try **Sunset** under **Light**. Click the tower or choose it under **Part** to inspect its material. For a model with animation clips, play, pause or scrub to a specific moment.
5. Write “Try blue stripes and a matching roof. Keep the lantern warm.” Choose **Request changes**. The Manager receives the request in Chat. Select **Attach view to change request** if you want to include the captured image.
6. Open the revised delivery. Under **Save as**, choose **New version of Harbor light**, then **Save new version**. Use **Compare versions** to put v1 on the left and v2 on the right. Both panes share the camera and lighting. Make new comments on the right.
7. Choose **Approve v2** when you are happy with it. To approve several assets together, select their checkboxes in the library, choose **Approve collection**, check the names and versions, then confirm.

## What a note records

A point on the model saves the selected part, its local position, the camera, lighting, view and revision. It also saves the material and animation time when available. **Comment on view** captures the angle for a note about the whole scene. Select a saved note’s numbered link to revisit its view. If a part has disappeared from a newer version, open the original version to see it.

**Save note** stores feedback in the project without sending a Chat message. Agents can read the saved notes when working on the asset. Save before leaving the workspace. **Request changes** and approval also send messages. If the Manager is offline, choose **Send message** when Chat is ready. If delivery is uncertain, check Chat before choosing **Retry message**. The saved decision stays in effect either way.

## Check scale and compare revisions

**Game view** shows the model on a one-metre grid next to a 1.8-metre figure. Use **Game context** to add up to three other models at their original scale. Choose an approved version or one marked available locally in One shot. Check how large a door looks beside a character or whether nearby props obscure the scene. Game view shows the geometry and lighting in a local viewer. Test actual collisions, controls and gameplay in the game engine.

The version menu lets you inspect earlier work. **Restore** adds a new draft from that version, keeping the intervening history and the current approval. Later drafts require a new human decision to replace an approved asset. **Approve for me** covers tool permissions only.

## What the Manager and Task owner receive

The Manager uses `review_assets` to find asset IDs, approved versions and versions available locally in One shot. It can request a specific asset and revision to read its feedback. Local implementation Tasks can use up to 64 media files in one checkout. Other assignments accept up to 16 reviewed inputs. A Task that names a completed producer as a dependency inherits its eligible files. An explicit `reviewedAssets` list selects just the versions needed.

- For local integration, use an implementation Task with `workspaceChanges`. Supply each asset ID and its exact approved revision or the version available privately in One shot.
- If the Manager chooses `projectOutput` for local implementation, One shot switches the Task to `workspaceChanges` when a selected revision needs private access or the selection exceeds 16 approved media files. The switch keeps the same owner and selection. It records no approval. Explicit review requirements still apply, and publishing requires separate authorization.
- Orchestra checks eligibility before filing the Task. The owner gets the files and notes under `inputs/reviewed/`. For local integration, Orchestra also installs the files under `assets/models/`, `assets/textures/`, `assets/audio/` or `assets/video/`. File names use the content hash. The owner commits them with the implementation. Orchestra checks the committed bytes before a local merge. A retry keeps its pinned version. If permission for private One shot use changes, the Task must obtain approval or a new selection.
- For an edit, use `purpose: "revision"` on a local design Task with `artifactPolicy: "projectOutput"`. The owner gets the draft and its feedback, plus the editable recipe when available. Return the new version in Task Output for review.
- When approval is required, only dependent work waits. Other Tasks can proceed.

## Edit a video storyboard

1. Ask for an editable video bundle. Keep **video.mp4** and **storyboard.json** in the same Task Output folder. Save the movie for review and open the saved revision in **Design → Assets**.
2. Select a clip in the timeline to seek in the delivered movie. Each lane shows a scene, voice, art and models, music or effects. A storyboard from an older export can show approximate scene positions when narration extended a scene.
3. Step backward or forward by one frame and choose **Mark frame** to attach a note. Frame numbering starts at zero. Standalone MP4s also support frame notes. Choose the frame rate of the source movie when there is no storyboard.
4. Select a scene. Adjust the title, words, narration and minimum duration, or move the scene earlier or later. Add approved images, sprite sheets and GLB models in **Art & 3D**. Set positions as percentages of the frame. For sprites, set columns, rows, frames and playback rate. In **Audio**, music repeats and effects play once.
5. Give the scene a direction or mark it for regeneration. Choose **Request new draft** before leaving Assets. The request goes to the Manager with the original scene numbers, requested order and exact asset revisions. Unsent edits stay in this open Assets view. The player keeps showing the delivered movie while the next version is prepared.

Each scene supports up to four visual layers and four audio clips. A single request can include the source movie and up to 15 distinct approved assets. If an approval changes, remove the outdated clip and select the newly approved version. A new draft needs its own review.

## File support and recovery

The library accepts PNG, JPEG, WAV, OGG (Opus or Vorbis), MP4 and self-contained GLB. Playback depends on the installed browser codecs. Short recordings up to five minutes can show a waveform. The native player remains available for longer audio. The maximum preview size is set under **Settings → Limits → Output media size**.

Keep the tool’s editable recipe alongside the exported file in the same Task Output folder. Examples include `art.png` with `art.json`, `audio.wav` or `audio.ogg` with `audio.json`, and `video.mp4` with `storyboard.json`. Review the PNG when the artwork also includes an SVG. A future edit Task can reuse the recipe.

The 3D viewer requires WebGL 2 and a self-contained GLB 2.0 model with uncompressed geometry. Embed textures as PNG, JPEG or WebP. External resources and project scripts cannot run in the reviewer. A neighboring `render.png`, `preview.png` or matching model-name image supplies a thumbnail. The built-in tool exports stable part IDs and `scene.json` alongside a GLB. Keep the recipe in the same delivered folder so another Task can edit the scene. A model delivered alone can still be reviewed.

The library checks recent Task Output manifests on demand. Open older deliveries directly from Chat. If an asset is missing or its saved bytes have changed, restore the original Task Output or deliver a new version. If someone changed a decision while you were reviewing, refresh and check the version before trying again.

Use a version of Orchestra with artifact reviews when importing a new project archive that includes Output manifests. Older archives remain readable.
