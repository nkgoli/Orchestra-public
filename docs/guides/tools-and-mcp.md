# Tools and MCP

Agents reach tools in three ways, and they use them in this order:

1. **Their own tools.** Claude Code, Codex and the other agents come with their own tools for web search and reading, desktop control and Windows automation. They use these first.
2. **Bundled tools.** Orchestra ships tool servers for browser testing, audits, desktop control, code navigation and scanning. They're the fallback, and the only way agents open Orchestra's Preview and design links.
3. **Your servers.** HTTP MCP servers you connect, such as Supabase or Render, give agents your own services.

All three speak the [Model Context Protocol](https://modelcontextprotocol.io) (MCP). Manage them in **Settings → MCP** and **Settings → Own tools**.

```mermaid
flowchart LR
    agent["An agent<br/>Agent or subagent"]
    own["Own tools<br/>from Claude Code, Codex,<br/>Copilot or OpenCode settings"]
    bundled["Bundled servers<br/>Playwright · Chrome DevTools ·<br/>Windows-MCP · Serena · Semgrep"]
    yours["Your servers<br/>HTTP MCP"]
    agent -- "1st" --> own
    agent -- "fallback" --> bundled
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

They start only when an agent needs them. Turn each on or off under **Bundled servers** in **Settings → MCP**; changes apply when a project next starts or resumes. Playwright's browsers run hidden unless you turn on **Show browser windows**. Chrome DevTools always runs hidden, in a throwaway browser profile.

The desktop is shared: an agent takes it before using Windows-MCP and gives it back when it's done, and the hold ends with its turn at the latest. See [Bundled tools](../reference/bundled-tools.md) for versions and protections.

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
- **Permissions.** When a tool call needs your approval, you choose **Allow once**, **Deny** or, when offered, **Approve for me**.

## Related

- [Bundled tools](../reference/bundled-tools.md): versions, pins and protections
- [Settings → MCP](../reference/settings.md#mcp)
- [Agent runtime](../architecture/agent-runtime.md): how tools reach agents
- [Security model](../architecture/security-model.md): what tool servers can reach
