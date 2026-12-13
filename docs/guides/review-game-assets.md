# Review project assets

Select **Assets** in the sidebar or open **Artifacts → Assets** to review images, audio, video, 3D models and Studio recipes. The project library keeps the version you approve available for future Tasks. You can try changes without replacing that version.

Search by asset name, Task title or file path. Choose **Approved versions** to open the exact version you approved, even when a newer draft exists. **Reset filters** returns to the full library.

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
3. Choose **Review** beside an image or sound in the Chat delivery, or choose **Refresh** and open it under **From Task Output**. Name the asset, choose a category and select **Save for review**.
4. Select a window in the picture and write “Keep this window lit.” Try **Zoom**, **Background** and **Pixel art** to inspect edges and transparency. Notes remember a point relative to the image, even when you zoom.
5. Play the audio. Click the waveform or scrub to a particular moment, then choose **Mark time** to pause and attach a note. Try “Soften the second bell.” Use **Loop** to check whether the ending joins cleanly to the start. Video uses the same time controls.
6. Choose **Save note** to keep feedback in the library, or **Request changes** to ask the Manager for a new version. When it arrives, choose **New version of** the existing asset under **Save as**. **Compare versions** lets you inspect a reference alongside the current draft. Only the current draft receives new notes.
7. Choose **Approve v1** or the version you prefer. To decline a draft, choose **Reject draft** and **Confirm rejection**. A rejected draft stays in history. Restore it as a new draft if you change your mind. Rejecting a draft leaves any prior approval in place.

Use the type buttons to filter the library. The category menu applies to saved assets. Use the checkboxes to approve several assets together.

![The approved red lighthouse on the left and the proposed blue version on the right, with the requested change pinned to the tower](../images/3d-asset-review.png)

## Review a 3D model

1. Choose **New asset**, or use the brief on the empty library. For example, “Make a little harbor lighthouse for a puzzle game. Let me review the model before you build the level.” Choose **Ask the Manager**. For local generation, [enable 3D Creation](tools-and-mcp.md#create-a-3d-scene).
2. When the Task delivers a model, choose **Review in 3D** in Chat. If the delivery has multiple models, open the desired GLB by name. You can also choose **Refresh** in the library and open the delivery under **From Task Output**.
3. Name it **Harbor light**, choose **Props** and select **Save for review**. The first saved model becomes v1. The original file stays in that Task’s Output.
4. Drag to orbit and scroll to zoom. The arrow buttons and **Camera** presets also move the view. Try **Sunset** under **Light**. Click the tower or choose it under **Part** to inspect its material. For a model with animation clips, play, pause or scrub to a specific moment.
5. Write “Try blue stripes and a matching roof. Keep the lantern warm.” Choose **Request changes**. The Manager receives the request in Chat. Select **Attach view to change request** if you want to include the captured image.
6. Open the revised delivery. Under **Save as**, choose **New version of Harbor light**, then **Save new version**. Use **Compare versions** to put v1 on the left and v2 on the right. Both panes share the camera and lighting. Make new comments on the right.
7. Choose **Approve v2** when you are happy with it. To approve several assets together, select their checkboxes in the library, choose **Approve collection**, check the names and versions, then confirm.

## What a note records

A point on the model saves the selected part, its local position, the camera, lighting, view and revision. It also saves the material and animation time when available. **Comment on view** captures the angle for a note about the whole scene. Select a saved note’s numbered link to revisit its view. If a part has disappeared from a newer version, open the original version to see it.

**Save note** stores feedback in the project without sending a Chat message. Agents can read the saved notes when working on the asset. Save before leaving the workspace. **Request changes** and approval also send messages. If the Manager is offline, choose **Send message** when Chat is ready. If delivery is uncertain, check Chat before choosing **Retry message**. The saved decision stays in effect either way.

## Check scale and compare revisions

**Game view** shows the model on a one-metre grid next to a 1.8-metre figure. Use **Game context** to add up to three other approved assets at their original scale. Check how large a door looks beside a character or whether nearby props obscure the scene. Game view shows the geometry and lighting in a local viewer. Test actual collisions, controls and gameplay in the game engine.

The version menu lets you inspect earlier work. **Restore** adds a new draft from that version, keeping the intervening history and the current approval. Later drafts require a new human decision to replace an approved asset. **Approve for me** covers tool permissions only.

## What the Manager and Task owner receive

The Manager uses `review_assets` to find IDs and approvals. It can request a specific asset and revision to read its feedback. Local Tasks that use reviewed assets declare up to 16 entries in `reviewedAssets` on the assignment.

- For implementation, supply the asset ID and its approved revision. Orchestra checks the decision before filing the Task. The owner gets the exact approved file and notes under `inputs/reviewed/`. A retry retains the original binding even if someone has since approved a newer version.
- For an edit, use `purpose: "revision"` on a local design Task with `artifactPolicy: "projectOutput"`. The owner gets the draft and its feedback, plus the editable recipe when available. Return the new version in Task Output for review.
- Only dependent work needs to wait for approval. Ordinary Tasks without asset bindings can proceed. Publishing still requires separate authorization.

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
