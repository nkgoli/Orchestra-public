# Settings

Open Settings with **Edit → Settings…**. The tabs are grouped by what they affect. In a narrow window, use the category picker below the search box.

Press **Ctrl+F** to search. Try `dark mode` or look up a bundled tool by name or version. Press **Enter** to move to the selected category. While typing, **Escape** clears the search first. Press it again to leave Settings.

Tabs in the **Project** group act on the project that's open. With no project selected, they ask you to select one. The agent tabs appear once the local service is running.

| Group | Tab | Use it to |
| --- | --- | --- |
| Personal | [Personalization](#personalization) | Choose the app’s theme and project animations on this device. |
| Agents & tools | [Agents](#agents) | Connect AI providers, sign in to agent runtimes and choose models. |
| | [MCP](#mcp) | Choose component providers and connect HTTP MCP servers. |
| | [Token budget](#token-budget) | Set shared project spending limits and per-execution allowances. |
| | [Limits](#limits) | Adjust retries, timeouts, sizes and how much the agents see. |
| | [Remote machines](#remote-machines) | Pair other computers so their agents can run Tasks. |
| Project | [Own tools](#own-tools) | Choose which of the agents' own servers and connectors this project allows. |
| | [Tool approvals](#tool-approvals) | Manage automatic tool approvals for this project. |
| | [Checks](#checks) | Set commands, such as tests, lint or build, that run on every result. |
| | [Project GitHub](#project-github) | Inspect the project's local Git source and connect it to GitHub. |
| Application | [Phone access](#phone-access) | Use Project Chat from your phone through your own Orchestra server. |
| | [General](#general) | See the installed components and install the agent tools. |
| | [Data & support](#data--support) | Measure storage, clean up old checkouts, save or restore a project, and export diagnostics. |

## Personalization

**Project activity animation** sets the default scene for **Progress** and **Guided** on this device. Choose a favorite, or leave **Automatic** selected to match the project type.

| Project type | Automatic scene |
| --- | --- |
| Apps, websites and research | **Neural spark** |
| 3D models | **Summit lift** |
| Games | **Star courier** |
| Videos | **Projection booth** |

To change just one project, use [**Scene** on Progress](../get-started/idea-to-plan.md#choose-a-progress-scene). **Off** in Settings hides the scenes and their picker across all projects. Turning them back on restores your project choices.

During **In progress** and **Using tools**, a dad joke changes every 12 seconds. Use **Pause jokes** beside the joke to keep a favorite on screen while work continues. **Resume jokes** starts the rotation again.

Choose an **Editor theme**. The change applies immediately to all projects on this device and stays in place when you reopen Orchestra.

- **Graphite** is the default. It pairs a charcoal sidebar with a white canvas and amber activity indicators. If you previously chose Light, you’ll see Graphite.
- **Paper** uses a warm ivory canvas, clay accents and serif headings. Chat uses the same compact sans-serif text in every palette.
- **Dark** uses a deep charcoal sidebar, slate panels and lilac selections. Blue highlights work in progress, green marks completed work, and amber calls out items that need attention.
- **Match system** switches between Graphite and Dark when your device changes appearance.

Orchestra keeps your existing Dark or Match system preference. This setting leaves your project's designs and previews unchanged.

## Agents

This is where agents get their models. Every runtime you choose in [Team setup](../guides/team-and-models.md) must be ready here first.

- **Available providers** lists each provider and agent runtime Orchestra found and whether it can run. When the service starts, Orchestra checks the local command-line tools selected for saved Managers in the background. You can open a project while those checks run. Providers used only by idle subagents can stay unchecked until needed. Select **Refresh** to check all providers, for example after installing a tool or signing in.
- **Installed agent updates.** A new service checks each installed provider when it first needs it. When the desktop opens or reconnects, Orchestra rechecks the local Codex, Claude Code, GitHub Copilot and Muse Code installations already in use. Active turns finish on their current version. If an update removes an executable or a previously present Codex tool host, Orchestra checks that provider again before starting the next turn. You can also select **Refresh** at any time.
- **Codex selection on Windows.** Orchestra compares the CLI versions from the Microsoft Store app, the desktop installation, npm and your search path. New turns use the newest working version unless you set `ORCHESTRA_CODEX_BIN` to a specific executable. Choose any new models you want and select **Save models** to enable them.
- **Sign in.** Claude Code and Codex sign in from their cards with their own sign-in flow, which opens in your browser. Nothing from the sign-in page reaches Orchestra.
- **Reconnect an agent.** If a Task says **Sign-in required**, choose **Open sign-in settings**, reconnect that provider here, then select **Resume after sign-in** on the Task. If a local Codex or Claude Code Manager stopped for sign-in, Orchestra checks its connection and resumes the saved work automatically. If the warning persists, check the account and use **Retry now** in **All agents**. See [Provider sign-in](../concepts/recovery.md#when-a-provider-needs-sign-in).
- **Anthropic API account.** The Claude Code card has a second sign-in, for agents whose **Billing** is **Anthropic API**. **Sign in for API billing** opens Claude Code's own Anthropic Console sign-in, and usage is billed to that Console account. Your usual Claude Code sign-in stays as it is. After **Sign out**, agents billed to the API stop until you sign in again. See [Billing for Claude Code](../guides/team-and-models.md#billing-for-claude-code).
- **Plan usage.** The Claude Code and Codex cards show each of your plan's usage windows, such as **5-hour window**, **Weekly** or **Weekly, Opus**. Each one shows how much is used and when it resets. **Limit reached** means the account can't do more work in that window until it resets. When the card says extra usage is in use, further work is billed beyond your plan. Claude Code reports these numbers with its replies on a Claude plan, and Codex when Orchestra checks its sign-in. The meters appear after the first report and start empty when Orchestra restarts. Orchestra only shows them; it never pauses work or switches billing because of them.
- Under **Provider accounts**, select **Add account** to connect an OpenAI-compatible API. Choose a well-known API, whose base URL is filled in, or **Other OpenAI-compatible API**. Enter an **Account name**, then select **Add account & API key**. You type the key into a native Windows prompt, never into the app window. Orchestra then shows three steps as they run: it saves the key, tests the API and lists its models, then adds the account to your agents.
- **Models.** For each provider, choose which models are offered for new agents, pick the **Default for new selections**, and select **Save models**. Ollama shows **Optional benchmarks**. Their results are information only; you can choose any model without one.
- **Capability checks.** Choose a supported model to see measured results for tools, file edits, session recovery and images. Testing starts only when you confirm **Run live check** and may use provider credits. See [Check a model in Settings](provider-checks.md#check-a-model-in-settings).
- **Replace key** and **Remove** change or delete an account.

Keys are stored in Windows Credential Manager. See [Team and models](../guides/team-and-models.md#connect-a-provider).

## MCP

- **Component providers** lets you select a built-in or a connected server for each capability. Provider changes apply across projects immediately, including running agent sessions. See [Replace a built-in component](../guides/tools-and-mcp.md#replace-a-built-in-component).
- Each selected bundled server has an on/off switch for its next project start or resume. Playwright also has **Show browser windows**. Its browser runs hidden by default.
- **Your servers** are HTTP MCP servers you add with **Add MCP**. A server can use an API key (**Add API key** opens the secure prompt) or a browser sign-in (**Sign in**; **Open sign-in again** if you closed that window). **Discover and save** connects and lists the server's tools. **Edit** changes a server. Use its switch to disable it temporarily. To remove it, select **Delete**, check the server name and select **Delete connection**.

See [Tools and MCP](../guides/tools-and-mcp.md) and [Bundled tools](bundled-tools.md).

## Token budget

With a project open, set an optional **Shared budget** for all its Agent turns, Tasks, helpers and retries. You can limit weighted tokens, USD costs or both. New turns stop when recorded usage reaches either limit. Running turns can exceed it, and prices may be missing. See [Project budget](limits.md#project-budget) for coverage and how to reset it.

The following per-execution controls apply across projects.

| Setting | Default | What it does |
| --- | --- | --- |
| **Limit tokens per Task execution** | On | When an execution spends this many weighted tokens, the Task pauses. Cache reads count at 10%. |
| **Tokens per execution** | 10,000,000 | Any whole number from 10,000 to 10,000,000,000. |
| **Limit model requests per execution** | On | Applies to OpenRouter, Ollama, NVIDIA and custom API agents. A response after tool results counts as another request. |
| **Model requests per execution** | 500 | From 1 to 10,000. It counts only while the provider reports no token use, or every request when the token budget is off. |
| **Use limits.json or default for model requests** | | Uses `executionRequestLimit` from [`limits.json`](limits.md#using-limitsjson) instead of the saved number. |

When a Task reaches its token limit, open it in **Work → Token usage**. Choose **Continue with … more** to grant the current owner the amount shown. The earlier usage stays in the Task history and project budget. Changes to per-execution settings apply to new executions without restarting the app.

## Limits

Use **Filter limits by keyword** to find editable limits. While editing a limit, **Ctrl+F** focuses this filter. Your edits stay in the form when you filter the list. Use the hidden edits button to review any changes outside the filter. **Save** applies all edits, including hidden ones. **Discard** restores the saved values. See the [Limits reference](limits.md) for defaults, ranges and additional settings in `limits.json`.

## Remote machines

Pair another Windows computer so its installed agents can run Tasks for this one. See [Remote machines](../guides/remote-machines.md).

- **Agents this computer can share.** **Test agents and make this computer available** tests the installed agents and copies a pairing code to paste into Orchestra on the other computer. **Make a new pairing code** replaces it, and **Stop sharing this computer** ends sharing.
- **Nearby computers** lists computers found on your network. Select **Scan again** to look again.
- **Connected computers.** To add one, enter its computer name, LAN address or VPN address, paste its pairing code and select **Connect computer**. **Disconnect** removes it.

## Own tools

Claude Code and Codex can bring MCP servers and connectors from their own settings. This tab lists them for the open project, and you choose which ones the project allows. Select **Save**.

## Tool approvals

**Approve for me** automatically approves eligible tool requests from all agents working on Tasks in the open project. It covers pending requests and future Tasks, even after a restart. It's off by default. When enabled, Orchestra checks new requests as they arrive, even while you’re viewing another project. One shot uses this same setting. Actions that require separate approval still wait for you.

To change the same setting in Project Chat, select **Approve for me** next to **+** and use the **Approve for this project** switch. A check mark beside **Approve for me** means tool approval is on.

The separate **Automatic Manager takeover** switch in this menu is off by default. Turn it on to allow unanswered Manager takeover requests after their deadline and eligible handoffs to another account when a subagent exhausts provider quota. This uses the Manager’s quota. See [Automatic Manager takeover](../concepts/recovery.md#automatic-manager-takeover).

- **Turning it off** brings back the usual prompts. Turn approvals you already gave stay until you end them with **Stop auto-approval**.
- **While it's off**, **Allow this turn** and the wait for unanswered requests still apply.
- **Separate decisions stay with you.** Release approvals and the Agent's ordinary conversation aren't covered.
- **It belongs to this computer.** It isn't saved in a project file, and an imported project can't turn it on.

See [Tool permissions](../guides/working-with-the-agent.md#tool-permissions).

## Checks

### Engineering standards

These preferences guide agents writing code for the selected project. They start enabled, including for existing projects. Select **Save** to apply your choices to subsequent Task instructions. Saving leaves running work in place. Turning off **Use engineering standards** preserves your individual choices.

| Preference | What the agent is asked to do |
| --- | --- |
| Documentation | Describe what each source file does. Document public behavior, complex functions and decisions that future maintainers need to understand. |
| Observability | Trace meaningful waits, retries, failures and recovery with safe identifiers and timings. Keep secrets and content out of diagnostics. |
| Regression tests | Cover changed behavior and reproduce the original bug when feasible. |
| Auto-format | Use the configured local formatter on the agent's edits and keep unrelated files intact. |
| Self-review | Review the final diff for defects and unintended changes before submission. |

The Task owner passes the same instructions to native helpers. Orchestra supplies the project's preferences to isolated implementation helpers. The owner verifies their combined changes. Read-only investigations and Preview checks keep their original scope.

Agents can request short, built-in engineering guides for specific languages and topics. They load on demand and work offline. A guide grants no permission to install software or expand a Task's scope.

### Check commands

By default, checks run on every submitted result of the open project. They can include tests, lint or a build.

- Add each command in **Command**. **Suggested checks** offers common checks to add. Orchestra never adds a check itself.
- **When a check fails**: turn on **Hold the merge when a check fails** to stop a failing result from merging. When it's off, results merge as before, and a failure only shows on the result's **Changes** card.
- **Stop a check after** sets a time limit in minutes.
- **Reuse a passing result for unchanged files** is for deterministic, read-only checks. Give each check a feature name and list **every** tracked file it reads, one exact path per line, including scripts, rules and fixtures. Use the same feature name for related checks. Editing a command turns its reuse off. Leave this off for installers, commands that write files, checks using external services or anything with uncertain inputs.
- **How checks start.** Checks run in list order by default, each after the ones above it pass. From the second check, **Run alongside** gives a check the same prerequisites as the one before it, so the two start together. From the third, **Choose prerequisites** shows **Wait for** with the earlier checks: keep only those that must pass first, or clear them all to start at once. **Use list order** restores the default. Checks share one folder, so overlap only commands that can safely share files and ports.

Select **Save**. See [Review and ship](../guides/review-and-ship.md#checks).

Reuse starts when every check has a feature and file list, and the entire suite has passed. For example, if independent checks cover `src/map.js` and `src/audio.js`, editing only the map reruns its checks and any dependent checks. Open **Changes → Show check output** to see which passes were reused.

Orchestra compares the complete Git tree, including incoming changes on the project branch. Shared inputs, configuration and dependency changes, edits outside the lists, new or missing files, a failed run or a service restart trigger a full run. If the check folder changes during a partial run, Orchestra reports an error and runs the full suite on retry.

## Project GitHub

- **Local Git source** shows the project's Git coordinates and the refs its source advertises. **Refresh source status** reads them again.
- **GitHub** connects the project to one GitHub repository with **Connect GitHub**. It uses your GitHub CLI login (run `gh auth login` first), or a protected token under **Advanced: protected token connection**. Enter the owner and repository name, not a URL. **Enabled operations** lists what the connection allows: reading the repository, and reading or writing issues and pull requests. **Refresh GitHub status** checks the connection. **Disconnect GitHub**, then **Confirm disconnect**, removes it; your GitHub CLI login stays.

Connecting GitHub doesn't let agents push or publish on their own. That still needs a Task that asks for it. See [Review and ship](../guides/review-and-ship.md#push-to-github).

## Phone access

Enter your Orchestra server's address and select **Save address**. Add the enrollment key you gave the server with **Enter key…**; **Replace key…** and **Remove key** change it later. The key is kept in Windows Credential Manager and never shown again. See [Phone access](../guides/phone-access.md).

## General

Lists the versions bundled with Orchestra, grouped as **Agent core**, **Browser automation**, **Code intelligence**, **Desktop control** and **Bundled runtime**.

If the agent tools aren't installed, select **Install agent tools**, or **Use downloaded packs…** to install from packs you've already downloaded. After a failure, **Try again** appears.

## Data & support

- **Local support bundle** saves a bundle of restricted diagnostic records around one diagnostic ID:
  1. Enter the **Diagnostic ID** from an error message.
  2. Optionally open **Narrow the diagnostic scope** to set the time window, the number of records, the link depth and the segments.
  3. Select **Preview bundle**. The preview shows the time window, the record count, the size, the SHA-256 checksum, and which categories are included and always left out.
  4. Select **Save support bundle…** and choose where to save it.

  Prompts, chat, credentials, paths, provider content and project data are always left out. The bundle is saved on your computer and never uploaded. Share it only if you choose to.
- **Project data**
  - **Project storage.** Measure managed files by category and queue a safe cleanup of unused Task checkouts in the current project. [What the totals include](data-and-storage.md#project-storage).
  - **Project backups.** Save a settled project or restore a project file on an installation where it is absent. Back up the code separately with Git. [Backup coverage and restore steps](data-and-storage.md#backups).
  - **Project definition.** A definition holds configuration only: no runs, messages, Tasks or credentials. **Import definition…** creates a project from one, and so does **File → Import… → Definition…**. The new project gets a copy of your current team and opens ready on its guided start, like a new project.
