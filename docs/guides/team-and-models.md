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

![Team setup. Under Project lead, the Agent Maya runs on Claude Code and is idle. Under Subagent profiles, Builder on Codex is working, Tester on GitHub Copilot, with a Code reviewer badge, is checking, and Local on an Ollama model is idle.](../images/team-setup.png)

*A team with four runtimes: the Agent on Claude Code, and subagent profiles on Codex, GitHub Copilot and a local Ollama model. Tester has the Code reviewer role.*

### Add the Agent

1. Under **Project lead**, if it says **No Agent yet**, select **Add Agent**.
2. In **New Agent**, enter a name and pick a look under **Choose a character**. Then select **Assign Agent**.
3. On the new row, select **Connect** and choose a model. See [Connect an agent](#connect-an-agent).

The Agent can do Tasks with its own profile until you add subagent profiles.

### Add subagent profiles

1. Under **Subagent profiles**, select **Add profile**.
2. In **New subagent profile**, enter a name and choose a character.
3. Optionally, choose a **Role**: **Any work** (the default), **Designer** or **Code reviewer**. See [Team roles](#team-roles).
4. Optionally, write **Profile instructions**. Every subagent from this profile follows them, for example "Write tests first" or "Follow the style guide in docs/STYLE.md".
5. Select **Add subagent profile**, then **Connect** on the new row.

The **⋯** menu on a row has **Change runtime**, **Edit**, **Make Agent** and **Remove**. **Make Agent** makes that profile the project lead and drops its role. **Remove** takes the profile's runtime, model and instructions out of this project.

When the team is ready, select **Launch workspace**, or **Return to workspace** if the workspace is already open.

> [!NOTE]
> A project you reopen opens paused. Resume it to use agent runtimes: select **Resume** beside the project name. A new project opens ready, and while its Agent has no model, its guided start and Project Chat show a **Connect** button for it.

### Team roles

The Agent is the team's manager. It plans, files Tasks and chooses the profile for each one. Without roles, it also designs the screens and reviews each request's results itself. If another model is better at design or review, give that work to a profile with a role:

| Role | What the Agent gives the profile |
| --- | --- |
| **Any work** | Any Task. This is the default. |
| **Designer** | The design work: the look, the screens and their pictures. The Agent writes no designs itself. |
| **Code reviewer** | Each request's review. When a request's last Task ends, the Code reviewer checks the merged results against the request and fixes what it finds, as the request's one fix Task. |

The role shows as a badge beside the profile's name. Several profiles can share a role. A profile with a role gets other work only when no other profile fits. A Code reviewer adds one Task to each request that changes files.

Change a role with **Edit** in the row's **⋯** menu, even while work runs. Tasks that are already filed keep their owners. Roles travel with the team in a project file. The Agent never has a role. Roles guide the Agent's choices; Orchestra still never picks an owner itself.

### Connect an agent

**Connect** opens a dialog named after the agent: **Connect Maya**, for example.

| Option | What it does |
| --- | --- |
| **Provider and model** | Choose a provider, then a model. Search with **Search models or providers**, or filter between **Local** and **Cloud** providers. |
| **Provider account** | Choose which saved account pays for the model, if the provider has more than one. |
| **Billing** | Claude Code only: which account pays for its work. See [Billing for Claude Code](#billing-for-claude-code). |
| **Effort** and **Speed** | Appear when the model announces them. Otherwise the provider's default applies. |
| **Context management** | **Off (default)** or **Experimental**. |

Then select the **Connect** button that bears the agent's name. To switch an agent to another model later, use **Change runtime**.

### Billing for Claude Code

A Claude Code agent's **Billing** sets which account pays for its work. The Agent and each profile have their own, so the Agent can stay on your plan while a busy profile bills an API account.

| Billing | Who pays | What you need |
| --- | --- | --- |
| **Claude Code's sign-in** | The account Claude Code is signed in to, usually your Claude plan. This is the default. | Claude Code signed in, as for any Claude Code agent. |
| **Anthropic API** | The Anthropic Console account that Claude Code signed in to for API billing. | Select **Sign in for API billing** on the Claude Code card in **Settings → Agents** before you connect. |
| **Amazon Bedrock** | Your AWS account. | An **AWS region**, an optional **AWS profile**, and your own AWS credentials on this computer. |
| **Google Vertex AI** | Your Google Cloud project. | A **Google Cloud region**, a **Google Cloud project ID**, and your own Google Cloud sign-in (gcloud application default credentials). |

Orchestra never sees a key. Claude Code uses its own sign-in or your cloud credentials.

- **Anthropic API** runs Claude Code with a separate folder of its own, so your usual Claude Code settings don't apply to that agent.
- **On Bedrock and Vertex**, choose a model alias such as Opus or Sonnet. Claude Code maps it to the cloud's model.
- **Changing an agent's billing starts a new conversation.** A conversation never continues under another account.
- **Billing belongs to this computer.** It isn't saved in a project file.

> [!TIP]
> Several Claude Code agents working at once can use up a plan's usage windows quickly. Watch the **Plan usage** meters in **Settings → Agents**. Bill heavy parallel work, or work your organization pays for, to the Anthropic API or a cloud provider.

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

- **Claude Code and Codex.** Install them as you normally would. Then select the sign-in action on their card in **Settings → Agents**. The provider's own sign-in opens in your browser, and nothing from the page reaches Orchestra. For [API billing](#billing-for-claude-code), the Claude Code card also has an **Anthropic API account** with its own **Sign in for API billing**.
- **GitHub Copilot and Muse Code.** Install them and sign in with their own tools (`copilot login` for Copilot). Then select **Check again** on the first start screen, or **Refresh** in **Settings → Agents**. If a new install still isn't found, restart Orchestra.
- **An API.** Under **Provider accounts**, select **Add account**. Choose a listed API or **Other OpenAI-compatible API**, name the account and select **Add account & API key**. Type the key into the native Windows prompt. Orchestra shows each step as it runs: it saves your key, reaches the API and lists its models, then adds the account to your agents. Each API account gets its own card and its own group in the model picker.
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
- **Give design and review to the models best at them.** A **Designer** or **Code reviewer** [role](#team-roles) hands that work to a profile, so the Agent's model doesn't have to be good at everything.

## Watch the team

- **Team setup** lists **Provider issues** when a runtime can't run. Each card says why, such as **Not installed** or a missing sign-in, and links to **Settings → Agents**. A card with live work shows the work instead.
- **Settings → Agents** shows **Plan usage** on the Claude Code and Codex cards: how much of each usage window your plan has used, such as the **5-hour window** and **Weekly**, and when each one resets. Orchestra only shows these numbers. It never pauses work or switches billing because of them.
- The rail shows each agent's face and status. Select an agent to see its conversation.
- Project Chat shows your conversation with the Agent. Subagents' messages stay out of it, so the chat stays readable; open **All agents** in Project Chat to follow them.

## Related

- [Agents and Tasks](../concepts/agents-and-tasks.md): how the Agent assigns and settles work
- [Settings → Agents](../reference/settings.md#agents): every option on the providers tab
- [Remote machines](remote-machines.md): let another computer's agents take Tasks
- [Agent runtime](../architecture/agent-runtime.md): how sessions, prompts and tools work
