# Tools and MCP

Agents can use tools from three sources.

1. **Their own tools.** Claude Code, Codex and the other agents come with their own tools for web search and reading, desktop control and Windows automation. They use these first.
2. **Component providers.** Orchestra supplies defaults for memory, desktop control, code navigation, scanning, browser work, artwork, sound, video, 3D and Studio creation. You can assign a connected server to any of these capabilities. Private Preview and design links require the corresponding bundled browser.
3. **Your servers.** HTTP MCP servers you connect, such as Supabase or Render, give agents your own services.

All three speak the [Model Context Protocol](https://modelcontextprotocol.io) (MCP). Manage them in **Settings → MCP** and **Settings → Own tools**.

```mermaid
flowchart LR
    agent["An agent<br/>Agent or subagent"]
    own["Own tools<br/>from Claude Code, Codex,<br/>Copilot or OpenCode settings"]
    providers["Selected component providers<br/>Built-in or connected server"]
    yours["Your servers<br/>HTTP MCP"]
    agent -- "1st" --> own
    agent -- "component tools" --> providers
    agent -- "your services" --> yours
    project{{"This project allows"}} -.-> own
```

## Bundled tools

All ten bundled servers are enabled by default. Upgrades keep saved switches and provider selections. If a tool was off in an earlier installation, you can turn it on under **Settings → MCP → Component providers**.

Rendering tools download their dependencies on first use. Paid integrations still require separate approval.

| Server | What agents use it for |
| --- | --- |
| **Playwright** | Drive a browser: open pages, click, type and take screenshots. |
| **Chrome DevTools** | Lighthouse audits for accessibility and performance, and performance traces. |
| **Windows-MCP** | Control the Windows desktop, one agent at a time. |
| **Serena** | Navigate code by symbol: definitions, references and structure. |
| **Semgrep** | Scan the project for security and quality issues. |
| **3D Creation MCP** | [Build local 3D scenes, interactive viewers and orbit videos](#create-a-3d-scene). |
| **2D Art Creation MCP** | [Draw layered illustrations, icons and sprite sheets](#create-artwork-and-sound). |
| **Audio Creation MCP** | [Make effects, music and narration](#create-artwork-and-sound). |
| **Video Creation MCP** | [Create narrated videos and animate approved assets](#create-a-video). |
| **Studio Creation MCP** | [Create lessons, documents, slides, dashboards, workflows and printable models](#create-a-lesson-document-deck-dashboard-workflow-or-printable-model). |

On first use or after a runtime update, Orchestra may start a bundled server to discover its tools. On later connections it can list the saved tools without launching the server. A tool call starts the server when needed. Orchestra checks the current project settings before forwarding the call.

When a built-in server is selected under **Settings → MCP → Component providers**, you can switch it on or off. Its launch preference applies when a project next starts or resumes. Playwright's browsers run hidden unless you turn on **Show browser windows**. Chrome DevTools always runs hidden, in a throwaway browser profile.

The desktop is shared: an agent takes it before using Windows-MCP and gives it back when it's done, and the hold ends with its turn at the latest. See [Bundled tools](../reference/bundled-tools.md) for versions and protections.

## Carry creative choices into later Tasks

The 3D Creation MCP reports its private Blender cache and Task export access through `scene_get` with no arguments. This check never installs a program. A cached copy works without a system-wide installation. Orchestra verifies its contents before rendering.

Tell the Manager which tools matter and name the assets they apply to. For example, “Make the turtle in Blender. Use Three.js for the water.” When you ask for a better turtle shell later, the owner receives the Blender requirement again. To change direction, say “Use Godot instead of Blender for the turtle” or “Blender is no longer required.”

Orchestra reads explicit tool directions from your saved project conversation. Short, direct instructions in English are easiest to recognize. A question about a tool does not select it. The Manager should clarify conflicting requirements before switching tools. These choices leave your enabled providers, spending permissions and review settings unchanged.

Creative Tasks receive instructions for the work at hand. A rigged model needs a motion check. A slide deck with narration needs a playback check as well as a slide review. Implementation helpers get the relevant instructions, and the Task owner checks the combined result.

Before completion, the owner reports the checks, observations and files tested. Orchestra matches the report to the current files and checks common file headers. Missing checks, failed results and invalid exports go back to the same owner for repair. The owner reports visual and listening judgments. You can still inspect the result in Assets or Preview.

## Create artwork and sound

The built-in **2D Art Creation MCP** and **Audio Creation MCP** render on this PC. Their switches apply across projects. An active agent can discover a change on its next tool lookup.

Try this in Chat.

> Make a small winter village with a courier, a fox, music and two sound effects. Let me review the pictures and sounds before you build the game.

Open **Review** next to a delivered image or recording, or go to **Design → Assets**. Set the project's visual and sound preferences there. Pin a note to a spot on an image or a time in a recording. Ask for changes, compare versions and approve the versions you want used. See [Review project assets](review-game-assets.md).

| Result | What to keep |
| --- | --- |
| Illustration, icon or sprite sheet | Review `art.png`. Keep `art.json` for another Task to edit and `art.svg` for an external editor. |
| Music, narration or sound effect | Review `audio.wav` or request an Ogg Opus file. Keep `audio.json` for revisions. A MIDI export carries the score only. |
| Manual editing | Open a copy of the PNG in an image editor such as Krita, or the WAV in Audacity. Attach the edited file to your next request. Changes in other editors do not rewrite the saved recipe. |

Drawing and synthesizing audio require no new account, paid model or installer. The local drawing tool uses Orchestra’s existing Chromium. For audio, simple notes, stereo mixes and MIDI need no extra downloads. English narration uses Kokoro and compressed Ogg export uses FFmpeg. These tools download on first use and share the verified video cache. An agent provider may still charge for the conversation.

### Details for agents

Use one local Task with `artifactPolicy: "projectOutput"` for a standalone creative outcome. Read `review_assets` for the project's style, notes and approvals. Use `mcp_connections` and `mcp_tools` to discover the selected providers. The following names apply only to the built-ins.

- Use `art_create` with shapes, text, paths or pixel layers. Give important layers stable IDs. A palette lets you recolor multiple layers together. For a sprite sheet, specify frames and columns. Crop and resize operate per frame. You can adjust brightness, contrast and saturation. Review clipped edges and transparent areas.
- Use `audio_create` with timed note tracks, gains and stereo positions. Use `playback: "loop"` for repeating music. Preview the beginning and ending. Inspect the reported duration, waveform and peak. An audio preview is a short excerpt of the mix.
- Keep one connection per component. Use the provider's catalog revision for `mcp_call` and the draft's revision inside its arguments. Use `art_preview` or `audio_preview`, then poll the matching status tool with the job ID. Edit with `art_update` or `audio_update`. Export the draft with `art_export` or `audio_export` and submit the returned files together. Exporting a draft for review does not approve it.
- A session's drafts are temporary. Reopen the saved JSON with the matching create tool for later revisions. Keep unchanged parts intact. A cancellation can stop a render before saving. Check existing job receipts and Output before retrying interrupted work.

### Optional local SDXL backgrounds

Ordinary illustrations and sprites work without a diffusion model. The optional background adapter expects an existing trusted [ComfyUI server](https://docs.comfy.org/development/comfyui-server/comms_routes) running on this computer. Orchestra does not install ComfyUI, accept licenses, download model weights or use a cloud fallback. Review [the SDXL 1.0 license and its use restrictions](https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/blob/main/LICENSE.md) before opting in.

1. Check that your server reports at least 12 GiB of system RAM and a primary CUDA device with 8 GiB of video memory and 4 GiB available. These are Orchestra's minimums for this adapter.
2. In the Orchestra data directory, create `managed-mcp/art-cache/checkpoints`. Place a regular copy of the [SDXL 1.0 base checkpoint](https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/blob/main/sd_xl_base_1.0.safetensors) there as `orchestra-sdxl-31e35c80.safetensors`. The adapter checks the full SHA-256 before dispatch.
3. Add that checkpoints directory to [ComfyUI’s model paths](https://github.com/Comfy-Org/ComfyUI/blob/master/extra_model_paths.yaml.example). Keep this filename unique in the server's search paths. Start ComfyUI on `127.0.0.1:8188` with trusted nodes only.
4. To allow local requests, create `managed-mcp/art-cache/enable-local-sdxl.txt` as plain UTF-8 with the single line `enable-sdxl-1.0`. Remove it to disable the integration. Only the user should change this setting.

Ask for a local SDXL background. The agent can include an `ai` prompt and seed in a single 1024 × 1024 draft. Preview first. Export reuses that session’s preview. The prompt and seed are part of the editable recipe and may remain in ComfyUI history. Keep sensitive information out of prompts. Stopping a preview stops Orchestra waiting. Check local history before starting another job if the outcome is uncertain.

## Create a lesson, document, deck, dashboard, workflow or printable model

The built-in **Studio Creation MCP** works locally and uses Orchestra’s bundled browser to create PDFs. It needs no separate account. As with any Task, your chosen agent provider may charge for its work.

Describe the outcome in Chat. You can use these examples without naming a tool. The last column identifies the built-in tool for anyone inspecting the run.

| Ask the Manager | What to open in Task Output | Tool |
| --- | --- | --- |
| Teach me how to compare fractions with a step-by-step example and a short practice quiz. | The interactive lesson reveals steps, scores answers and explains each choice. | `lesson_create` |
| Turn our project notes into a field guide with chapters and a printable copy. | Open the linked contents in HTML or print the PDF. | `document_create` |
| Prepare a six-slide pitch with speaker notes. Include a PDF for the audience. | Use the arrow keys to present. The slide PDF omits speaker notes. | `presentation_create` |
| Chart monthly orders and returns. Let me compare the two series. | Switch between bars, lines and the data table in the dashboard. | `dashboard_create` |
| Group sales by region and total them every 15 minutes while I work. | Open the report and choose **Start schedule**. | `workflow_create` |
| Make a 90 × 42 × 5 mm mounting plate with two rows of three 4 mm holes. | Check the SVG plan, then open the STL in a slicer set to millimetres. | `cad_create` |

Choose **Review recipe** on a delivery or open **Design → Assets → Studio** to [preview the saved inputs, compare versions and approve a recipe](review-game-assets.md#review-a-studio-recipe). Each export includes an editable `recipe.json`. Ask the Manager for a change by asset name to reuse the approved version.

To use the exported file, open it in Task Output and choose **Download**. Open a trusted **index.html** in a browser for the full interactive experience. Orchestra displays its source without running it. The first four formats also support a tagged PDF.

**Scheduled reports.** The report initially calculates the embedded data. In a supported browser, choose **Connect JSON file** to read fresh rows each time. Use an array such as `[{"group":"North","value":4},{"group":"North","value":8}]`. The report can count rows, add values or take their average after applying a minimum value. **Run now** refreshes once. **Pause schedule** stops automatic runs. Keep the page open and the device awake. Inactive tabs can delay updates. **Save history** downloads up to 32 results before you close or reload the page. No system job is installed.

**Printing.** The first two shapes are rectangular plates and round spacers, with optional through-holes. Dimensions range from 1 to 500 mm. Each hole leaves at least 1 mm to the edge of its grid cell. Check slicer units, fit, material and printer tolerances before printing.

## Create a video

The built-in **Video Creation MCP** renders on this PC.

1. In Project Chat, try “Make a 30-second narrated SAT lesson showing why a 20% rise followed by a 20% drop leaves $100 at $96. Show each step and return the video, captions and storyboard.”
2. Open the **Watch** link in Chat or select **video.mp4** in the Task result. A single movie opens paused in the right panel. For a video bundle, **All files** also lists the storyboard and any caption file. The default preview limit is 30 MiB under **Settings → Limits → Output media size**.
3. [Edit the storyboard in Assets](review-game-assets.md#edit-a-video-storyboard) or ask for a revision, such as “Replace the first scene with a question and keep the math.” Within the same tool session, unchanged scenes can be reused. For a later session, supply the saved **storyboard.json** if you asked for a bundle. Each export gets a new folder.

Enabling the server, listing tools and drafting scenes do not install video engines. First render needs internet access for verified downloads. Allow about 40 MB for silent title cards or up to 304 MB for a narrated lesson with math, plus space for installed tools, working files and exports. It uses Windows x64, the Windows archive utility, the Visual C++ runtime and Orchestra's Chromium. No system Python, HeyGen account or video API key is needed. Your chosen agent provider can still charge for its work.

The built-in provider renders locally. Your configured agent receives the request and can review sample frames. Ask for a standalone MP4 to keep the captions visible in the movie. Ask for a bundle to get **video.mp4**, **storyboard.json** and a separate **captions.vtt** for narrated scenes. The player does not automatically load separate captions. Cue times follow scene audio with approximate phrase timing.

For agents, use one local Task with `artifactPolicy: "projectOutput"`. Check `mcp_connections` and read the selected provider’s tools with `mcp_tools`. With the built-in server, follow these steps.

- `video_create` takes a title and 1–16 scenes. Use `title` or `explain` for motion graphics and `math` for up to four lines of text or Unicode equations. Each scene accepts optional English narration and a duration of 3–60 seconds. Longer speech extends a scene up to 60 seconds.
- Add `visual: "process"` to show two to four ordered steps, `"particles"` to show grains in liquid, or `"snow-globe"` to illustrate snowfall. For particles and globes, choose `motion` from `rest`, `stir`, `settle` or `cycle`. Visuals work on title and explanation scenes.
- Review with `video_preview`. Omit `number` for the whole draft. Poll `video_status` with the job ID and a wait of up to ten seconds. A completed preview returns sampled frames to the agent and leaves Task Output untouched. Keep the same connection for editing and rendering. `video_storyboard` lists drafts and jobs. `video_edit_scene` replaces one numbered scene and returns a new revision.
- Use the same `format` for preview and export. Choose `mp4` for a standalone movie or `bundle` (the default) for companion files. Call `video_export` on the final revision, wait for `video_status` to finish, check playback and submit the returned files in `output/videos/`. No manual file move is needed. `video_cancel` stops a render before saving. Completed exports stay intact. Nothing is posted or deployed.

## Create a 3D scene

On Windows x64, the built-in **3D Creation MCP** is available by default.

A One shot Task can integrate a model from a completed Task it depends on. Orchestra verifies the original Blender source, exported model and any accompanying review files against that Task’s saved submission and current asset permissions. Keep their original paths. The new Task still checks how the model looks and behaves in the project. New or changed models need a fresh review and export.

1. Describe the result you want. For example, “Create an interactive 3D harbor at sunset.” The Manager can assign this directly. The owner discovers the selected tools, checks the rendered result and delivers the files. Name a format only if it matters to you.
2. Open the completed Task's **Output**. Each render has its own folder under `output/three-d/`. Keep the whole `godot` folder together if you copy the project.

| Output | How to use it |
| --- | --- |
| `preview.png` or `render.png` | Inspect a quick preview or the final still. |
| `review.png` | Compare the front, right, top and chosen camera views in one image when the agent requests a four-view preview. |
| `scene.blend` | Open the editable scene and camera in Blender. |
| `model.glb` | [Review the model in Design](review-game-assets.md) or import the objects into a 3D editor. |
| `scene.json` | Reopen the editable scene with `scene_create`. Keep this recipe with the GLB for revision Tasks. |
| `godot/project.godot` | Import this project in Godot 4.8 and run it. |
| `index.html` | Open in Orchestra Preview or a browser with WebGL 2. The single file includes the model and Three.js and works offline. |
| `orbit.mp4` | Play the camera orbit, encoded locally with FFmpeg. |

In the original interactive viewers, drag to orbit, scroll to zoom, press Space to play or pause, and press R to reset. Custom experiences may have their own controls.

Drafting, editing and listing tools do not install dependencies. The first preview downloads Blender (about 398 MB). The full export also downloads Godot, Three.js and FFmpeg. Allow room for temporary frames, the downloaded archives and the extracted tools. Orchestra verifies and reuses its private copies. When the built-in 3D component has a temporary startup failure, Orchestra can retry the launch once before sending the operation. This recovery never repeats a dispatched operation or retries a paid request. A local failure never triggers a paid generation. Your configured agent provider may still charge for the conversation.

### Model from a reference image

Attach a PNG or JPEG in **Chat**, or name an image already in the project. Tell the agent what to match and whether it may use the image as a texture.

> Model a sea turtle in Blender. Use the attached photo for the shell profile and flipper proportions only. Compare the front and side views before exporting.

The agent cites the image in the assignment. The built-in renderer can use the assigned project images and approved image versions supplied for implementation. An agent with image support can compare the reference with the render, change specific parts and check the same views again. If it cannot see the images, it should report what it measured and leave visual quality unverified.

In **One shot**, the agent can refine the model from your feedback and continue within the agreed scope. In **Guided**, you decide the next step at review. Both modes keep explicit stops and approvals.

The agent can look up nine guides with `engineering_guide` as needed. You can describe the result in your own words.

| Goal | Guides |
| --- | --- |
| Shape creatures, props and scenery | `3d-organic-modeling`, `3d-hard-surface`, `3d-environment` |
| Set surface detail, light and motion | `3d-materials`, `3d-lighting`, `3d-animation` |
| Test the model in a game and refine it | `3d-game-integration`, `3d-performance`, `3d-visual-review` |

### Modeling, materials and animation

- Use `cutouts` on an unbeveled primitive to subtract local boxes, cylinders or spheres. Use `array` with a count and an XYZ step for a centered row of copies. The Blender project keeps the Boolean and Geometry Nodes modifiers editable.
- Set `finish.pattern` to `scales`, `stone`, `weave` or `wood`, or use an assigned image as `finish.baseMap`. Set `normalMap`, `roughnessMap`, `repeat`, `bump` and `uv` as needed. UV options are `planar`, `box` and `cylindrical`. Use `coat`, `transmission`, `ior` and `emission` for optical properties.
- Read `scene_get` without arguments to find available images. Use the exact `assetId` and `revision` for each map or `reference`. A comparison image appears on the review sheet. Only use it for textures or geometry when authorized. On an unbeveled box without cuts, `relief` uses image brightness to raise a surface by the supplied `depth`. For a freestanding model, ask for modeling by hand or opt into local AI reconstruction below.
- Set `environment.preset` to `studio`, `sunset`, `moonlight` or `underwater`. Adjust rotation, intensity and fog. Check the exported scene because engines shade materials differently.
- Define `bones` with an ID, head, tail and optional parent. In `bindings`, give each moving part one bone for rigid motion or several for smooth weights. Use `shapeKeys` for expressions and local deformations. Keep cutouts and arrays on separate static parts.
- Name up to eight `clips` at 24 frames per second. Each track controls bone rotations, translations, a repeating wave or shape key weights. Match the start and end poses for a loop. The first clip plays in the interactive exports and movie. GLB retains the named clips.
- Use `quality: "auto"` for routine exports. An estimate above 120,000 triangles triggers lighter geometry and viewer settings. `mobile` always uses the lighter settings. `full` preserves authored detail and skips packing. GLB exports are checked for invalid geometry and broken references. Inspect `performanceReport` for actual triangles, materials, meshes, clips and file sizes. Measure frame time in the target game separately.

#### Reconstruct a model from an image

Attach a PNG or JPEG of one isolated subject, ideally on a transparent background. For example, ask “Use local AI image-to-3D on my attached vase. Show me the front, side and back before using it.” A comparison reference alone does not request reconstruction.

The first render downloads about 453 MB of additional, hash-verified files for the [TripoSR ONNX model](https://huggingface.co/fernandotonon/QtMeshEditor-triposr-onnx) and ONNX Runtime. The 3D tool runs inference on the local CPU and never uploads the input to a generation service. Your selected chat provider still handles your conversation. A single picture leaves unseen geometry and colors uncertain. Inspect those areas and verify proportions before accepting the asset.

Use one part with `shape: "imageModel"`, `imageModel: {assetId, revision}`, `position` and optional `size` in XYZ order. Without a size, the longest axis measures one unit and the original proportions are preserved. Choose an exact image from `scene_get`. Leave color, modifiers and finish unset. Reconstruction creates an editable mesh with vertex colors. The recipe keeps the reference, so rebuilding requires the same image revision. The exported GLB and Blender file stand alone.

#### Simulate rigid objects

Ask for a bouncing ball, a hinged sign or a stack of blocks. Give each participant a stable part ID and set `physics.bodies`. Dynamic bodies move and static bodies act as obstacles. A visible floor collides at Z zero. Use metres, seconds and kilograms. Set friction and restitution from 0 to 1. A hinge, fixed joint or point joint connects two participants at a world-space pivot.

```json
{
  "title": "First bounce",
  "duration": 2,
  "objects": [
    { "id": "ball", "shape": "sphere", "position": [0, 0, 2], "size": [0.6, 0.6, 0.6] }
  ],
  "physics": {
    "gravity": 9.81,
    "bodies": [{ "partId": "ball", "type": "dynamic", "restitution": 0.8 }]
  }
}
```

Blender bakes motion at 24 frames per second into the first clip, `Physics`. Scrub it in Assets to check contacts. For interactive collisions, configure the game engine as well. A scene can simulate up to 32 rigid bodies with 16 joints. Keep deformation, generated image meshes, cutouts and arrays separate from simulated parts. Set `physics: {bodies: []}` to remove the simulation.

The [working scene examples](../../scripts/test/three-d-turtle.mjs) show a rigged turtle and an image relief with repeated details.

### Optional paid 3D asset

The built-in server offers a separate **Tripo via fal** text-to-3D request. Only request it if you want to use your fal account. The Windows dialog shows the exact description and estimated price. Check [current fal pricing](https://fal.ai/models/tripo3d/h3.5/text-to-3d) before proceeding. Enter your fal API key in that dialog only, check the consent box and choose **Approve once and pay**. Cancel, close the window or wait five minutes to decline. **Approve for me** cannot authorize a purchase.

Approval sends the displayed description with fixed standard generation settings. Orchestra does not upload project files, store the key or give it to the agent. The result is a separate `asset.glb`. It is never loaded automatically into a local scene. If a request is interrupted after approval, check your fal history for a result and any charge before asking for another. Cancellation cannot reverse a submitted charge. Other MCP providers have their own billing and permission policies.

### Agent workflow for the built-in server

Use one local Task with `artifactPolicy: "projectOutput"`. Discover `3d-creation` via `mcp_connections`. Keep the same connection throughout the job.

- `scene_create` accepts a title and 1–64 objects. Use box, sphere, cone, cylinder, torus or icosphere primitives. Positions use XYZ coordinates with Z up. Dimensions are full local sizes, angles are degrees and colors use six-digit hex. The camera frames the objects automatically unless you override it.
- Use `loft` to join 2–32 elliptical sections into a body or hull. Supply `sections` as `[z, xRadius, yRadius, xOffset, yOffset]` in ascending Z order. Use `sweep` to draw a tapered tube along 2–48 distinct `path` points of the form `[x, y, z, radius]`. Keep all radii positive.
- For custom surfaces, use `mesh` with up to 512 XYZ `vertices` and 1,024 zero-based `triangles`. Use each vertex and wind adjacent triangles in opposite directions along their shared edge. The geometry must span all three axes. Check for self-intersections visually.
- For all three shapes, `position` centers the local bounds. Optional `size` rescales those bounds before rotation and smoothing. Use `mirror` on a second part for a left/right pair, `smooth` for shading and `subdivision` from 0 to 2 to round the form. The Blender file retains editable control meshes. The GLB includes the applied modifiers. Keep the scene within 250,000 triangles from custom geometry and 112 KiB of compact recipe data including IDs.
- Keep the `partIds` from `scene_create` or request `scene_get` with the scene ID and `includePartIds: true`. Use `scene_update` at the current revision with `"changes":{"partEdits":[{"id":"shell-rim","color":"#FFBE51"}]}` to edit just that part. Use the returned revision for the next call. To add or remove parts or change a shape type, replace `objects` and preserve the existing IDs.
- Call `scene_preview` with the scene ID and revision for a still. Set `review: true` for four views. For important models, use `inspection: true` to get nine views. A review with a reference automatically uses nine views.
- Check `scene_status.reviewMetrics` for measured dimensions, triangle count, camera clipping and floor intersections. For moving models the measurements sample up to nine poses of the first clip. Review the actual motion for problems between samples. Inspect the returned JPEG or `review.png` for visual quality.
- The **Camera** label shows an advisory score out of 100 for the first pose. In `reviewMetrics.quality`, four checks count equally. Composition measures framing, lighting measures exposure and tonal range, and materials measures visible surface detail. Proportions compares the visible width-to-height ratio with the reference when usable, otherwise with a parallel projection at the same angle. A deliberate close-up or smooth finish can score lower. Always check the separate gap, crop and floor findings.
- For **Reference**, use an assigned image of one subject with a clear margin and a plain or transparent background. Match the camera angle. `reviewMetrics.referenceMatch` centers the silhouettes and scales them uniformly. Outline overlap counts for half the score, proportions and foreground color each count for a quarter. A cropped, tiny or indistinct subject can produce **N/A**. Read `advice` and compare the pictures yourself. These local checks cannot verify hidden geometry, artistic intent or approval.
- If a request is invalid, use `correction.field` and `correction.action` when available to fix the offending field. The previous draft stays intact.
- For an assembled object, check `partGaps` for the widest empty interval along each world axis in the first pose. A Z gap of `[2, 2.5]` means no part bridges those heights. `groundGap` gives the minimum clearance over the sampled poses when a floor is present. These are cues for inspection. Overlapping bounds do not prove contact. To stack an upright part on a loft, set its center Z to the top of the loft plus half the part's height.
- For a clear gap in a static assembly, `scene_status` may offer `placementSuggestion`. Only when contact is intended, pass that entire object to `scene_update`. It carries the reviewed scene ID and revision. Inspect the result again. Intentional spacing, moving parts and ambiguous assemblies need individual judgment.
- In One shot, use `refine: true` when the whole model should be visible and above the floor. This checks the framing and can run one more render to correct it or lift an unrigged model. A correction creates a new draft revision only if the second check clears both problems. Read `refinement` and the completed job's `revision` before continuing. Leave refinement off for intentional close-ups, submerged subjects or Guided review. Check `recommendedChanges` before applying any suggested edits with `scene_update`.
- When you export `scene.blend`, Blender reopens its own saved file with scripts disabled. Orchestra checks part names, IDs and meshes before delivering it. The completed job’s `blendVerification` includes the mesh count and file digest. Visual review and playtesting are still separate.
- `scene_export` produces all six local formats by default. Set `formats` to a subset of `blend`, `glb`, `godot`, `web`, `mp4` and `png` to avoid unused dependencies. Orbit clips run for 1–12 seconds at 24 fps.
- Poll `scene_status` with the job ID and a wait of up to 10 seconds. Use `scene_cancel` before the final save. Check the completed file list and cite the paths. Unexported drafts and unfinished jobs end with the session. For review, export `glb` and `png`, deliver the model, recipe and thumbnail together, and preserve object IDs across edits.
- Only when the human specifically requests paid generation, call `scene_request_asset` with a fresh UUID v4 request ID and a plain description. Keep that ID on retries. The local tools cache retains a content-free record of used request IDs to prevent repeat purchases. Never retry a refusal or uncertain charge automatically.

## Replace a built-in component

Open **Settings → MCP → Component providers**. Each row names a capability agents use and the server that supplies it. With the default settings, project memory uses Orchestra memory, desktop control uses Windows-MCP, code navigation uses Serena, code scanning uses Semgrep, browser automation uses Playwright, and browser debugging uses Chrome DevTools.

1. Connect the replacement using **Add MCP** and **Discover and save**. An enabled Streamable HTTP connection that advertises tools appears in the provider lists. Choose a server that offers the capability you need.
2. For example, choose your notes server under **Project memory**, or choose your desktop server under **Desktop control**. The selection saves immediately. Agents discover the selected server’s own tools and arguments. An operation already sent to the old provider can finish there.
3. To switch back, select the entry marked **(built-in)**. If you disable or remove a selected connection, the row shows it as unavailable until you re-enable it or choose another provider.

These are settings for this Orchestra installation. Before selecting a shared memory server, configure its account and project scope for the projects that will use it. New memory queries and notes can go to that server. Existing notes stay with the provider that stored them. Orchestra keeps local Task and chat history, previous reports and their citations. Desktop tool calls through a replacement use the same control queue as Windows-MCP.

## Connect your own server

1. In **Settings → MCP**, select **Add MCP**.
2. Choose a preset, **Supabase** or **Render**, or enter the server's **MCP endpoint URL**. Use the full Streamable HTTP endpoint, including its path and any project-scoping parameters. Keep credentials out of the URL.
3. Choose its **Authentication**:
   - **No authentication**.
   - **API key**: select **Add API key** and type the key into the native Windows prompt.
   - **OAuth — sign in with browser**: select **Sign in** and finish in your browser. If the server needs a pre-registered OAuth client, enter its **Registered OAuth client ID** and register the **Callback URL** Orchestra shows.
4. Select **Discover and save**. The server appears under **Your servers** with the tools it offers, and agents can use it at once.

| Preset | Notes |
| --- | --- |
| Supabase | Include `project_ref` and `features` in the endpoint URL to scope access to your project. |
| Render | Render requires an OAuth client ID registered for Orchestra. Use your registered client ID, or choose **API key**. |

Keys and sign-in tokens are kept in Windows Credential Manager. **Edit** changes a server; deleting one lets active calls finish but stops new ones.

### If it doesn't connect

| Message | Fix |
| --- | --- |
| The MCP endpoint was not found. | Enter the server's full MCP URL, including the path. |
| The MCP connection failed. | Check that the server is running and supports Streamable HTTP. |
| The server requires authentication. | Choose **OAuth** or check its API key. |
| This server requires a registered OAuth client ID. | Enter the client ID registered for Orchestra, or use an API key. |
| Browser sign-in expired. | Select **Sign in** to try again. |

## The agents' own tools

The first start screen lists the names of the MCP servers it finds in your agents' settings, before you have a project.

Claude Code and Codex bring MCP servers and connectors from their own settings. **Settings → Own tools** lists them for the open project, and you choose which ones this project allows. GitHub Copilot keeps its built-in servers and your MCP configuration, with blocked servers switched off. OpenCode uses the `mcp` servers from your own and the project's OpenCode configuration, and may fetch and search the web.

## Who gets which tools

- **The Agent and subagents** get the tools their role and Task need. A subagent sees design, research and image tools only when its Task needs them.
- **Desktop control** is for the Agent's project work and subagents; the human-facing conversation gets none.
- **Permissions.** When a tool call needs your approval, you choose **Allow once**, **Deny** or, when offered, **Allow this turn**. To [approve eligible requests across Tasks](working-with-the-agent.md#tool-permissions), open **Approve for me** in Project Chat.

## Related

- [Bundled tools](../reference/bundled-tools.md): versions, pins and protections
- [Settings → MCP](../reference/settings.md#mcp)
- [Agent runtime](../architecture/agent-runtime.md): how tools reach agents
- [Security model](../architecture/security-model.md): what tool servers can reach
