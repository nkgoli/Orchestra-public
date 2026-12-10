# Connect tools with MCP

Open **Settings → MCP** to see the tools available to your agents. Bundled servers include Playwright for browser testing, Windows-MCP for desktop interaction, Serena for code navigation and Semgrep for scanning. They start when an agent needs them. The settings page shows which are enabled.

## Replace a built-in component

Open **Settings → MCP → Component providers**. Each row names a capability agents use and the server that supplies it. With the default settings, project memory uses Orchestra memory, desktop control uses Windows-MCP, code navigation uses Serena, code scanning uses Semgrep, browser automation uses Playwright, and browser debugging uses Chrome DevTools.

1. Connect the replacement using **Add MCP** and **Discover and save**. An enabled Streamable HTTP connection that advertises tools appears in the provider lists. Choose a server that offers the capability you need.
2. For example, choose your notes server under **Project memory**, or choose your desktop server under **Desktop control**. The selection saves immediately. Agents discover the selected server’s own tools and arguments. An operation already sent to the old provider can finish there.
3. To switch back, select the entry marked **(built-in)**. If you disable or remove a selected connection, the row shows it as unavailable until you re-enable it or choose another provider.

These are settings for this Orchestra installation. Before selecting a shared memory server, configure its account and project scope for the projects that will use it. New memory queries and notes can go to that server. Existing notes stay with the provider that stored them. Orchestra keeps local Task and chat history, previous reports and their citations. Desktop tool calls through a replacement use the same control queue as Windows-MCP.

## Connect an HTTP server

1. Choose **Add MCP**. Select a preset or enter the server’s full Streamable HTTP endpoint, including its path and any project-scoping parameters.
2. Choose the authentication method supported by the server. For **API key**, enter the credential in the native secure prompt. For **OAuth**, choose **Sign in** and complete consent in your browser. If a server requires a pre-registered OAuth client, supply the client ID for your registration and use the callback URL shown in Orchestra.
3. Choose **Discover and save**. The server appears under **Your servers** with its discovered tools, resources and prompts. **Test connection** refreshes discovery.

For Supabase, use the endpoint supplied for your project, including its `project_ref` when applicable. For Render, the preset uses `https://mcp.render.com/mcp`. Keep credentials out of the endpoint URL.

Enabled connections are available to the project lead and subagents as their assignments allow. New connections can be discovered while work is running. Agents can also request a server’s guidance and any supported companion skills when relevant.
