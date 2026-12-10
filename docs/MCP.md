# Connect tools with MCP

Open **Settings → MCP** to see the tools available to your agents. Bundled servers include Playwright for browser testing, Windows-MCP for desktop interaction, Serena for code navigation and Semgrep for scanning. They start when an agent needs them. The settings page shows which are enabled.

## Connect an HTTP server

1. Choose **Add MCP**. Select a preset or enter the server’s full Streamable HTTP endpoint, including its path and any project-scoping parameters.
2. Choose the authentication method supported by the server. For **API key**, enter the credential in the native secure prompt. For **OAuth**, choose **Sign in** and complete consent in your browser. If a server requires a pre-registered OAuth client, supply the client ID for your registration and use the callback URL shown in Orchestra.
3. Choose **Discover and save**. The server appears under **Your servers** with its discovered tools, resources and prompts. **Test connection** refreshes discovery.

For Supabase, use the endpoint supplied for your project, including its `project_ref` when applicable. For Render, the preset uses `https://mcp.render.com/mcp`. Keep credentials out of the endpoint URL.

Enabled connections are available to the project lead and subagents as their assignments allow. New connections can be discovered while work is running. Agents can also request a server’s guidance and any supported companion skills when relevant.
