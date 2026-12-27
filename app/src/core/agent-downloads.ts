/** The agents a person can get from their makers, and the official page for each. Orchestra opens the page; it never installs one itself. */

/** Closed list shared with the desktop shell, which opens only its own copy of these addresses. */
export const AGENT_DOWNLOADS = [
  { id: "claude-code-cli", name: "Claude Code", needs: "A paid Claude plan or an Anthropic Console account", url: "https://code.claude.com/docs/en/setup" },
  { id: "codex-cli", name: "Codex", needs: "A ChatGPT or OpenAI account", url: "https://developers.openai.com/codex/cli/" },
  { id: "github-copilot-cli", name: "GitHub Copilot", needs: "A GitHub account with Copilot", url: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli" },
  { id: "muse-code-cli", name: "Muse Code", needs: "Its own sign-in, set up when you install it", url: "https://dev.meta.ai/docs/muse-code" },
  { id: "ollama-local", name: "Ollama", needs: "No account for models that run on this computer", url: "https://docs.ollama.com/windows" },
] as const;

export type AgentDownload = typeof AGENT_DOWNLOADS[number];
export type AgentDownloadId = AgentDownload["id"];
