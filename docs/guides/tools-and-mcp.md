# Tools and MCP

Agents can use tools from three sources.

1. **Their own tools.** Claude Code, Codex and the other agents come with their own tools for web search and reading, desktop control and Windows automation. They use these first.
2. **Component providers.** Orchestra supplies defaults for memory, desktop control, code navigation, scanning, browser work, video creation and 3D creation. You can assign a connected server to any of these capabilities. Private Preview and design links require the corresponding bundled browser.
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

| Server | What agents use it for |
| --- | --- |
| **Playwright** | Drive a browser: open pages, click, type and take screenshots. |
| **Chrome DevTools** | Lighthouse audits for accessibility and performance, and performance traces. |
| **Windows-MCP** | Control the Windows desktop, one agent at a time. |
| **Serena** | Navigate code by symbol: definitions, references and structure. |
| **Semgrep** | Scan the project for security and quality issues. |
| **3D Creation MCP** | [Build local 3D scenes, interactive viewers and orbit videos](#create-a-3d-scene). Off by default. |
| **Video Creation MCP** | Create narrated explainers and animated math lessons. Off by default. |

On first use or after a runtime update, Orchestra may start a bundled server to discover its tools. On later connections it can list the saved tools without launching the server. A tool call starts the server when needed. Orchestra checks the current project settings before forwarding the call.

When a built-in server is selected under **Settings → MCP → Component providers**, you can switch it on or off. Its launch preference applies when a project next starts or resumes. Playwright's browsers run hidden unless you turn on **Show browser windows**. Chrome DevTools always runs hidden, in a throwaway browser profile.

The desktop is shared: an agent takes it before using Windows-MCP and gives it back when it's done, and the hold ends with its turn at the latest. See [Bundled tools](../reference/bundled-tools.md) for versions and protections.

## Create a video

1. In **Settings → MCP → Component providers**, switch on **Video creation**. This applies across projects. Leave the built-in provider selected for local rendering.
2. In Project Chat, try “Make a 30-second narrated SAT lesson showing why a 20% rise followed by a 20% drop leaves $100 at $96. Show each step and return the video, captions and storyboard.”
3. Open the **Watch** link in Chat or select **video.mp4** in the Task result. A single movie opens paused in the right panel. For a video bundle, **All files** also lists the storyboard and any caption file. The default preview limit is 30 MiB under **Settings → Limits → Output media size**.
4. Ask for a revision, such as “Replace the first scene with a question and keep the math.” Within the same tool session, unchanged scenes can be reused. For a later session, supply the saved **storyboard.json** if you asked for a bundle. Each export gets a new folder.

Enabling the server, listing tools and drafting scenes do not install video engines. First render needs internet access for verified downloads. Allow about 40 MB for silent title cards or up to 304 MB for a narrated lesson with math, plus space for installed tools, working files and exports. It uses Windows x64, the Windows archive utility, the Visual C++ runtime and Orchestra's Chromium. No system Python, HeyGen account or video API key is needed. Your chosen agent provider can still charge for its work.

The built-in provider renders locally. Your configured agent receives the request and can review sample frames. Ask for a standalone MP4 to keep the captions visible in the movie. Ask for a bundle to get **video.mp4**, **storyboard.json** and a separate **captions.vtt** for narrated scenes. The player does not automatically load separate captions. Cue times follow scene audio with approximate phrase timing.

For agents, use one local Task with `artifactPolicy: "projectOutput"`. Check `mcp_connections` and read the selected provider’s tools with `mcp_tools`. With the built-in server, follow these steps.

- `video_create` takes a title and 1–16 scenes. Use `title` or `explain` for motion graphics and `math` for up to four lines of text or Unicode equations. Each scene accepts optional English narration and a duration of 3–60 seconds. Longer speech extends a scene up to 60 seconds.
- Add `visual: "process"` to show two to four ordered steps, `"particles"` to show grains in liquid, or `"snow-globe"` to illustrate snowfall. For particles and globes, choose `motion` from `rest`, `stir`, `settle` or `cycle`. Visuals work on title and explanation scenes.
- Review with `video_preview`. Omit `number` for the whole draft. Poll `video_status` with the job ID and a wait of up to ten seconds. A completed preview returns sampled frames to the agent and leaves Task Output untouched. Keep the same connection for editing and rendering. `video_storyboard` lists drafts and jobs. `video_edit_scene` replaces one numbered scene and returns a new revision.
- Use the same `format` for preview and export. Choose `mp4` for a standalone movie or `bundle` (the default) for companion files. Call `video_export` on the final revision, wait for `video_status` to finish, check playback and submit the returned files in `output/videos/`. No manual file move is needed. `video_cancel` stops a render before saving. Completed exports stay intact. Nothing is posted or deployed.

## Create a 3D scene

1. On Windows x64, go to **Settings → MCP → Component providers**, choose **3D Creation MCP (built-in)** for **3D creation** and switch it on. It starts off for both new and existing projects.
2. Describe the result you want. For example, “Create an interactive 3D harbor at sunset.” The Manager can assign this directly. The owner discovers the selected tools, checks the rendered result and delivers the files. Name a format only if it matters to you.
3. Open the completed Task's **Output**. Each render has its own folder under `output/three-d/`. Keep the whole `godot` folder together if you copy the project.

| Output | How to use it |
| --- | --- |
| `preview.png` or `render.png` | Inspect a quick preview or the final still. |
| `scene.blend` | Open the editable scene and camera in Blender. |
| `model.glb` | [Review the model in Design](review-game-assets.md) or import the objects into a 3D editor. |
| `scene.json` | Reopen the editable scene with `scene_create`. Keep this recipe with the GLB for revision Tasks. |
| `godot/project.godot` | Import this project in Godot 4.8 and run it. |
| `index.html` | Open in Orchestra Preview or a browser with WebGL 2. The single file includes the model and Three.js and works offline. |
| `orbit.mp4` | Play the camera orbit, encoded locally with FFmpeg. |

In the original interactive viewers, drag to orbit, scroll to zoom, press Space to play or pause, and press R to reset. Custom experiences may have their own controls.

Drafting, editing and listing tools do not install dependencies. The first preview downloads Blender (about 398 MB). The full export also downloads Godot, Three.js and FFmpeg. Allow room for temporary frames, the downloaded archives and the extracted tools. Orchestra verifies and reuses its private copies. When the built-in 3D component has a temporary startup failure, Orchestra can retry the launch once before sending the operation. This recovery never repeats a dispatched operation or retries a paid request. A local failure never triggers a paid generation. Your configured agent provider may still charge for the conversation.

### Optional paid 3D asset

The built-in server offers a separate **Tripo via fal** text-to-3D request. Only request it if you want to use your fal account. The Windows dialog shows the exact description and estimated price. Check [current fal pricing](https://fal.ai/models/tripo3d/h3.5/text-to-3d) before proceeding. Enter your fal API key in that dialog only, check the consent box and choose **Approve once and pay**. Cancel, close the window or wait five minutes to decline. **Approve for me** cannot authorize a purchase.

Approval sends the displayed description with fixed standard generation settings. Orchestra does not upload project files, store the key or give it to the agent. The result is a separate `asset.glb`. It is never loaded automatically into a local scene. If a request is interrupted after approval, check your fal history for a result and any charge before asking for another. Cancellation cannot reverse a submitted charge. Other MCP providers have their own billing and permission policies.

### Agent workflow for the built-in server

Use one local Task with `artifactPolicy: "projectOutput"`. Discover `3d-creation` via `mcp_connections`. Keep the same connection throughout the job.

- `scene_create` accepts a title and 1–64 objects. Use box, sphere, cone, cylinder, torus or icosphere primitives. Positions use XYZ coordinates with Z up. Dimensions are full local sizes, angles are degrees and colors use six-digit hex. The camera frames the objects automatically unless you override it.
- `scene_get` reads a draft or lists the session. `scene_update` replaces the supplied fields at the specified revision. To change one object, send the full revised object list.
- Call `scene_preview` with the scene ID and revision. Check the PNG before exporting. `scene_export` produces all six local formats by default. Set `formats` to a subset of `blend`, `glb`, `godot`, `web`, `mp4` and `png` to avoid unused dependencies. Orbit clips run for 1–12 seconds at 24 fps.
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
