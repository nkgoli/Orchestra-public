# Team and models

Every project has one **Agent**, the project lead you talk to, and any number of **subagent profiles**. The Agent plans, splits work into Tasks and assigns each Task to a profile. For each Task, Orchestra starts a fresh subagent from that profile. This page covers setting up the team, connecting providers and choosing models. [Agents and Tasks](../concepts/agents-and-tasks.md) explains how they work together.

```mermaid
flowchart LR
    You([You]) -- chat --> Agent["Agent<br/>project lead"]
    Agent -- "Task + profile" --> P1["Profile: Builder<br/>Claude Code"]
    Agent -- "Task + profile" --> P2["Profile: Tester<br/>Codex"]
    Agent -- "Task + profile" --> P3["Profile: Local<br/>Ollama model"]
    P1 -. "one fresh subagent per Task" .-> S1[["Builder subagent"]]
    P2 -.-> S2[["Tester subagent"]]
    P3 -.-> S3[["Local subagent"]]
```

## Set up the team

Open **Edit → Team setup**. **Project team** has two parts: **Project lead** and **Subagent profiles**.

![Team setup. Under Project lead, the Agent Maya runs on Claude Code and is idle. Under Subagent profiles, Builder on Codex is working, Tester on GitHub Copilot is checking, and Local on an Ollama model is idle.](../images/team-setup.png)

*A team with four runtimes: the Agent on Claude Code, and subagent profiles on Codex, GitHub Copilot and a local Ollama model.*

### Add the Agent

1. Under **Project lead**, if it says **No Agent yet**, select **Add Agent**.
2. In **New Agent**, enter a name and pick a look under **Choose a character**. Then select **Assign Agent**.
3. On the new row, select **Connect** and choose a model. See [Connect an agent](#connect-an-agent).

The Agent can do Tasks with its own profile until you add subagent profiles.

### Add subagent profiles

1. Under **Subagent profiles**, select **Add profile**.
2. In **New subagent profile**, enter a name, choose a character and, optionally, write **Profile instructions**. Every subagent from this profile follows them, for example "Write tests first" or "Follow the style guide in docs/STYLE.md".
3. Select **Add subagent profile**, then **Connect** on the new row.

The **⋯** menu on a row has **Change runtime**, **Edit**, **Make Agent** and **Remove**. **Make Agent** makes that profile the project lead. **Remove** takes the profile's runtime, model and instructions out of this project.

When the team is ready, select **Launch workspace**, or **Return to workspace** if the workspace is already open.

> [!NOTE]
> A project you reopen opens paused. Resume it to use agent runtimes: select **Resume** beside the project name. A new project opens ready, and while its Agent has no model, its guided start and Project Chat show a **Connect** button for it.

### Connect an agent

**Connect** opens a dialog named after the agent: **Connect Maya**, for example.

| Option | What it does |
| --- | --- |
| **Provider and model** | Choose a provider, then a model. Search with **Search models or providers**, or filter between **Local** and **Cloud** providers. |
| **Provider account** | Choose which saved account pays for the model, if the provider has more than one. |
| **Effort** and **Speed** | Appear when the model announces them. Otherwise the provider's default applies. |
| **Context management** | **Off (default)** or **Experimental**. |

Then select the **Connect** button that bears the agent's name. To switch an agent to another model later, use **Change runtime**.

## Runtimes

Agents work over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP). Orchestra drives the agent programs below. It never swaps a model or provider for another one.

| Runtime | What it runs | What you need |
| --- | --- | --- |
| **Claude Code** | Anthropic's coding agent | Claude Code installed on this computer and signed in |
| **Codex** | OpenAI's coding agent | Codex installed on this computer and signed in |
| **GitHub Copilot** | GitHub's coding agent | The GitHub Copilot CLI installed on this computer and signed in with `copilot login` |
| **Muse Code** | The Muse coding agent | Muse installed on this computer and signed in |
| **Ollama** | Local models through OpenCode | Ollama running on this computer or your network |
| **OpenRouter** | Hosted models through OpenCode | An OpenRouter API key |
| **NVIDIA Kimi** | Kimi models hosted by NVIDIA, through OpenCode | An NVIDIA API key |
| **Custom API** | Any OpenAI-compatible API, through OpenCode | Its base URL and API key |

Claude Code and Codex always run from your own installation. If Orchestra can't find it, the card says so and nothing starts. OpenCode is bundled with Orchestra.

## Connect a provider

Providers are managed in **Settings → Agents**. **Provider settings** in Team setup opens the same place.

- **Claude Code and Codex.** Install them as you normally would. Then select the sign-in action on their card in **Settings → Agents**. The provider's own sign-in opens in your browser, and nothing from the page reaches Orchestra.
- **GitHub Copilot and Muse Code.** Install them and sign in with their own tools (`copilot login` for Copilot), then restart Orchestra.
- **An API.** Select **Add provider account**. Choose a listed API or **Other OpenAI-compatible API**, name the account and select **Add account & API key**. Type the key into the native Windows prompt. Orchestra shows each step as it runs: it saves your key, reaches the API and lists its models, then adds the account to your agents. Each API account gets its own card and its own group in the model picker.
- **Ollama.** Start Ollama on this computer or a computer on your network, then select **Refresh** in **Settings → Agents**. Choose which of its models to offer and select **Save models**.

An API's base URL must use `https://`, unless the API runs on this computer or your local network. Keys go into Windows Credential Manager, and the app window never sees them.

> [!TIP]
> If a model doesn't appear in the picker, refresh the model list in **Settings → Agents** and check that it's selected for new agents there.

## Choose models

- **Make the Agent your strongest model.** The Agent plans, splits work and reviews results, so a capable model makes every Task better.
- **Mix models across profiles.** When a Task stalls, the Agent can hand it to a subagent of another model. See [Recovery](../concepts/recovery.md).
- **Add more profiles for parallel work.** The Agent gives each independent Task to the profile with the fewest active Tasks before any profile gets a second. Up to six subagent Tasks run at once per project. You can change that number in [Settings → Limits](../reference/limits.md).
- **Local models run one at a time per server.** Two Tasks on the same Ollama server take turns, so a small local model doesn't run out of memory. You can raise this in `limits.json`.
- **Write profile instructions for habits, not Tasks.** Each Task's own instructions come from the Agent. Profile instructions are standing rules for every Task the profile runs.

## Watch the team

- **Team setup** lists **Provider issues** when a runtime can't run. Each card says why, such as **Not installed** or a missing sign-in, and links to **Settings → Agents**. A card with live work shows the work instead.
- The rail shows each agent's face and status. Select an agent to see its conversation.
- Project Chat shows your conversation with the Agent. Subagents' messages stay out of it, so the chat stays readable; open **All agents** in Project Chat to follow them.

## Related

- [Agents and Tasks](../concepts/agents-and-tasks.md): how the Agent assigns and settles work
- [Settings → Agents](../reference/settings.md#agents): every option on the providers tab
- [Remote machines](remote-machines.md): let another computer's agents take Tasks
- [Agent runtime](../architecture/agent-runtime.md): how sessions, prompts and tools work
