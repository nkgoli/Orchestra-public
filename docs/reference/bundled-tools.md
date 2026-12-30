# Bundled tools

Orchestra enables all ten bundled MCP servers by default. Upgrades preserve saved switches. Servers start as needed, and creative tools download rendering dependencies on first use. **Settings → MCP** shows which are enabled, and **Settings → General** lists the installed components and their versions.

| Server | Version | What agents use it for |
| --- | --- | --- |
| **Playwright MCP** | 0.0.86, with Chrome for Testing 159 | Browsing, testing web apps, filling forms, taking screenshots, checking a Preview |
| **Chrome DevTools MCP** | 1.14.0, on the same Chrome | Lighthouse audits, performance traces, network and console inspection |
| **Windows-MCP** | 0.8.5 | Seeing and controlling Windows applications on your desktop |
| **Serena** | 1.7.0, with the TypeScript language server | Finding symbols, references and definitions across the code |
| **Semgrep** | 1.188.0 | Scanning code for bugs and security issues with rules |
| **3D Creation MCP** | Blender 4.5.17 LTS, Godot 4.8, Three.js 0.187.0 and FFmpeg 9.0.2 | [Local 3D scenes, web viewers and orbit videos](../guides/tools-and-mcp.md#create-a-3d-scene) |
| **2D Art Creation MCP** | 1.0.0, with the bundled Chromium | [Layered SVG, PNG and pixel art](../guides/tools-and-mcp.md#create-artwork-and-sound) |
| **Audio Creation MCP** | 1.0.0, with optional Kokoro and FFmpeg | [Effects, music and voice](../guides/tools-and-mcp.md#create-artwork-and-sound) |
| **Studio Creation MCP** | 1.0.0, with local Chromium for PDFs | [Lessons, guides, slides, dashboards, report workflows and printable models](../guides/tools-and-mcp.md#create-a-lesson-document-deck-dashboard-workflow-or-printable-model) |
| **Video Creation MCP** | HyperFrames 0.10.39, Manim 0.22.1, Kokoro ONNX 0.6.1 and FFmpeg 9.0.2 | [Narrated videos and animated lessons](../guides/tools-and-mcp.md#create-a-video) |

Versions and download hashes are pinned. Video and 3D tools download on first use and are verified before use.

## Agents' own tools come first

Agents use their own tools first for web search and reading pages, desktop control and Windows automation. Playwright and Windows-MCP are the default providers for browser automation and desktop control. You can [choose a different provider](../guides/tools-and-mcp.md#replace-a-built-in-component) for either. Private Preview and design links require the corresponding bundled browser. Copilot keeps its built-in servers and your MCP configuration. OpenCode uses the `mcp` servers from your own configuration and from the project's. **Settings → Own tools** shows which of an agent's own servers this project allows.

## How each server is protected

Every bundled server:

- starts per launch with a random private credential, and its listener refuses any request without it;
- receives no provider, Orchestra or project credential: its launcher removes them from the environment;
- has its usage statistics and analytics turned off.

Server-specific protections:

| Server | Protections |
| --- | --- |
| Playwright MCP | Runs headless unless you turn on **Show browser windows** in **Settings → MCP**. Its browser state is private to Orchestra. Pages can't add tools to an agent's tool list. |
| Chrome DevTools MCP | Always headless, in a throwaway profile, without `file:` pages. No usage statistics, Chrome UX Report lookups, update checks or configuration discovery. |
| Windows-MCP | Its analytics key is forced empty. Agents take turns at the desktop: an agent takes it with `take_desktop` and gives it back with `release_desktop`. The hold also ends with the agent's turn, with **Stop** or after a time limit. |
| Serena | Keeps its project data in private state. Uses the bundled TypeScript language server instead of downloading one. |
| Semgrep | Scans only inside the Task's workspace and refuses files outside it. Metrics are off. |
| 3D Creation MCP | Structured local scenes and writable local Task Output only. Optional Tripo generation through fal requires a separate native approval and API key for each asset. |
| 2D Art Creation MCP | Renders structured drawings offline. Optional local SDXL generation needs [separate setup and consent](../guides/tools-and-mcp.md#optional-local-sdxl-backgrounds). |
| Audio Creation MCP | Synthesizes local scores and effects. Only narration or Ogg export needs the corresponding tools from the video cache. |
| Video Creation MCP | Accepts structured scenes with approved, Task-bound images, 3D models and sound. Agents cannot provide paths, scripts or URLs. |
| Studio Creation MCP | Writes to local Task Output. Report schedules run only in an open browser page after the reader starts them. |

## Previews

Agents can open your project's **Preview** in the bundled Playwright to check their work. A Task can also run its own Preview of its work in progress, separate from the project's Preview, within a limit on how many run at once.

### Review interactions and movement

When a browser Task calls for a visual interaction or motion check, the owner captures a pair of screenshots from the tested build. The check describes what changed and identifies the part of the screen to compare. For example, feeding a fish should change the area where the fish swims. A clock advancing in the corner does not count as movement there.

Orchestra checks the screenshot hashes against the Task report and compares visible pixels inside that area. The owner still judges whether the intended action caused the right change. These screenshots document an observed run. They do not establish that every control works or replace a playtest.

For each `visual-interaction` or `visual-motion` check, use two same-size Chromium PNGs in before and after order. Include a tight subject box in the check details, such as `region=120,90,80,45`. The numbers are the left edge, top edge, width and height in screenshot pixels. Keep the box inside the screenshot and within half its area. Use RGB or RGBA screenshots of up to 8,847,360 pixels and 36 MiB per file. The [browser screenshot limit](limits.md) controls which pictures remain available in review. A larger screenshot can still pass comparison. Orchestra reads screenshots in `output/` through a managed link only when it points to this Task attempt’s assigned folder.

If cited evidence is missing, a required check fails or the selected area shows no visible change, the owner receives a correction on the same Task before delivery. The owner can reuse valid evidence for unchanged results and recheck what changed. If verification is unavailable, the owner reports the blocker.

## Connect more tools

To add your own HTTP MCP servers, such as a database, a design tool or a hosting provider, see [Tools and MCP](../guides/tools-and-mcp.md).
