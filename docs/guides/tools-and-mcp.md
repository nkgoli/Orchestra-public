# Tools and MCP

Agents can use tools from three sources.

1. **Their own tools.** Claude Code, Codex and the other agents come with their own tools for web search and reading, desktop control and Windows automation. They use these first.
2. **Component providers.** Orchestra supplies defaults for memory, desktop control, code navigation, scanning browser work and optional video creation. You can assign a connected server to any of these capabilities. Private Preview and design links require the corresponding bundled browser.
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
| **Video Creation MCP** | Create narrated explainers and animated math lessons. Off by default. |

On first use or after a runtime update, Orchestra may start a bundled server to discover its tools. On later connections it can list the saved tools without launching the server. A tool call starts the server when needed. Orchestra checks the current project settings before forwarding the call.

When a built-in server is selected under **Settings → MCP → Component providers**, you can switch it on or off. Its launch preference applies when a project next starts or resumes. Playwright's browsers run hidden unless you turn on **Show browser windows**. Chrome DevTools always runs hidden, in a throwaway browser profile.

The desktop is shared: an agent takes it before using Windows-MCP and gives it back when it's done, and the hold ends with its turn at the latest. See [Bundled tools](../reference/bundled-tools.md) for versions and protections.

## Create a video

1. In **Settings → MCP → Component providers**, switch on **Video creation**. This applies across projects. Leave the built-in provider selected for local rendering.
2. In Project Chat, try “Make a 30-second narrated SAT lesson showing why a 20% rise followed by a 20% drop leaves $100 at $96. Show each step and return the video, captions and storyboard.”
3. After submission, open **video.mp4** in the Task result or Artifacts menu. Playback starts paused. The default preview limit is 30 MiB under **Settings → Limits → Output media size**.
4. Ask for a revision, such as “Replace the first scene with a question and keep the math.” Within the same tool session, unchanged scenes can be reused. For a later session, supply the saved **storyboard.json**. Each export gets a new folder.

Enabling the server, listing tools and drafting scenes do not install video engines. First render needs internet access for verified downloads. Allow about 40 MB for silent title cards or up to 304 MB for a narrated lesson with math, plus space for installed tools, working files and exports. It uses Windows x64, the Windows archive utility, the Visual C++ runtime and Orchestra's Chromium. No system Python, HeyGen account or video API key is needed. Your chosen agent provider can still charge for its work.

The built-in provider renders locally. The Agent and its configured provider still receive your request. **captions.vtt** is a separate file. Cue times follow scene audio with approximate phrase timing. The player does not automatically load captions.

For agents, use a local Task with `artifactPolicy: "projectOutput"`. Look up `video-creation` in `mcp_connections` and use the selected provider's tools. With the built-in server:

- `video_create` takes a title and 1–16 scenes. Use `title` or `explain` for motion graphics and `math` for up to four lines of text or Unicode equations. Each scene accepts optional English narration and a duration of 3–60 seconds. Longer speech extends a scene up to 60 seconds.
- `video_storyboard` reads drafts. `video_edit_scene` replaces one numbered scene. Keep the returned revision.
- `video_preview` renders a single scene and `video_export` renders the full draft. Keep the same connection open and poll `video_status` with the job ID and a wait of up to ten seconds until finished. `video_cancel` stops a render before saving.
- Check and submit the returned files from `output/videos/`. Drafts and unfinished renders end with the session. Completed exports stay in Task Output. Nothing is posted or deployed.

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
