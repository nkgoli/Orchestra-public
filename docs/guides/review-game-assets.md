# Review 3D assets before building a game

Open **Design → 3D assets** or **Artifacts → 3D assets**. Use the project library to refine characters, environments, vehicles, props and animations before anyone starts work that depends on them.

![The approved red lighthouse on the left and the proposed blue version on the right, with the requested change pinned to the tower](../images/3d-asset-review.png)

## Try a first review

1. Choose **New asset**, or use the brief on the empty library. For example, “Make a little harbor lighthouse for a puzzle game. Let me review the model before you build the level.” Choose **Ask the Manager**. For local generation, [enable 3D Creation](tools-and-mcp.md#create-a-3d-scene).
2. When the Task delivers a model, choose **Review in 3D** in Chat. If the delivery has multiple models, open the desired GLB by name. You can also choose **Refresh** in the library and open the delivery under **From Task Output**.
3. Name it **Harbor light**, choose **Props** and select **Save for review**. The first saved model becomes v1. The original file stays in that Task’s Output.
4. Drag to orbit and scroll to zoom. The arrow buttons and **Camera** presets also move the view. Try **Sunset** under **Light**. Click the tower or choose it under **Part** to inspect its material. For a model with animation clips, play, pause or scrub to a specific moment.
5. Write “Try blue stripes and a matching roof. Keep the lantern warm.” Choose **Request changes**. The Manager receives the request in Chat. Select **Attach view to change request** if you want to include the captured image.
6. Open the revised delivery. Under **Save as**, choose **New version of Harbor light**, then **Save new version**. Use **Compare versions** to put v1 on the left and v2 on the right. Both panes share the camera and lighting. Make new comments on the right.
7. Choose **Approve v2 for game** when you are happy with it. To approve several assets together, select their checkboxes in the library, choose **Approve collection**, check the names and versions, then confirm.

## What a note records

A point on the model saves the selected part, its local position, the camera, lighting, view and revision. It also saves the material and animation time when available. **Comment on view** captures the angle for a note about the whole scene. Select a saved note’s numbered link to revisit its view. If a part has disappeared from a newer version, open the original version to see it.

**Save note** stores feedback in the project without sending a Chat message. Agents can read the saved notes when working on the asset. Save before leaving the workspace. **Request changes** and approval also send messages. If the Manager is offline, choose **Send message** when Chat is ready. If delivery is uncertain, check Chat before choosing **Retry message**. The saved decision stays in effect either way.

## Check scale and compare revisions

**Game view** shows the model on a one-metre grid next to a 1.8-metre figure. Use **Game context** to add up to three other approved assets at their original scale. Check how large a door looks beside a character or whether nearby props obscure the scene. Game view shows the geometry and lighting in a local viewer. Test actual collisions, controls and gameplay in the game engine.

The version menu lets you inspect earlier work. **Restore** adds a new draft from that version, keeping the intervening history and the current approval. Later drafts require a new human decision to replace an approved asset. **Approve for me** covers tool permissions only.

## What the Manager and Task owner receive

The Manager uses `review_assets` to find IDs and approvals. It can request a specific asset and revision to read its feedback. Local Tasks that use reviewed assets declare up to 16 entries in `reviewedAssets` on the assignment.

- For implementation, supply the asset ID and its approved revision. Orchestra checks the decision before filing the Task. The owner gets the exact model and notes under `inputs/reviewed/`. A retry retains the original binding even if someone has since approved a newer version.
- For an edit, use `purpose: "revision"` on a local design Task with `artifactPolicy: "projectOutput"`. The owner gets the draft and its feedback, plus the scene recipe when available. Return the new version in Task Output for review.
- Only dependent work needs to wait for approval. Ordinary Tasks without asset bindings can proceed. Asset approval grants no authority to publish a game.

## File support and recovery

The viewer requires WebGL 2 and a self-contained GLB 2.0 model with uncompressed geometry. Embed textures as PNG, JPEG or WebP. External resources and project scripts cannot run in the reviewer. A neighboring `render.png`, `preview.png` or matching model-name image supplies a thumbnail. The built-in tool exports stable part IDs and `scene.json` alongside a GLB. Keep the recipe in the same delivered folder so another Task can edit the scene. A model delivered alone can still be reviewed.

The library checks recent Task Output manifests on demand. Open older deliveries directly from Chat. If a model is missing or its saved bytes have changed, restore the original Task Output or deliver a new version. If someone changed a decision while you were reviewing, refresh and check the version before trying again.

Use a version of Orchestra with artifact reviews when importing a new project archive that includes Output manifests. Older archives remain readable.
