# Troubleshooting

Find the message you see, or the symptom, and follow the fix. Messages are quoted as the app shows them.

**Start here when work stops:**

1. Look at **Waiting on you** above the message box. A question, approval or recovery choice may be waiting for you. **Needs you** in the sidebar lists what waits in every project.
2. Open **All agents** in Project Chat and expand **Details** on the Task. It says why the Task is waiting. In **View → Work**, a paused Task offers **Resume** and a failed one **Retry**.
3. If the project says **Project paused**, select **Resume** beside the project name.
4. Still stuck? [Collect diagnostics](#collect-diagnostics).

## Agents and models

| Message or symptom | Fix |
| --- | --- |
| **Not installed** on an agent's card | Install that agent on this computer, then restart Orchestra. Orchestra uses your installation; it doesn't install agents for you. |
| **Sign-in required** | Choose **Open sign-in settings**. Reconnect the affected provider in **Settings → Agents**. A local Codex or Claude Code Manager reconnects automatically after sign-in here. If the warning remains, check the account and select **Retry now** in **All agents**. For an individual Task, select **Resume after sign-in**. Keep credentials out of chat. See [Provider sign-in](concepts/recovery.md#when-a-provider-needs-sign-in). |
| "Install GitHub Copilot, sign in with copilot login, then restart Orchestra." | Install the GitHub Copilot CLI, run `copilot login` in a terminal, then restart Orchestra. |
| "This installed version of the agent has no ACP server. Update the agent, then restart Orchestra." | Update the agent to a version that supports the Agent Client Protocol. |
| "The selected model is unavailable. Refresh its provider in Settings > Agents." | Select **Refresh** in **Settings → Agents**, then pick an available model with **Change runtime** in Team setup. |
| "The provider is rate limited or out of quota. Retry later or update the account." | Temporary rate limits can clear on their own. For **Provider usage limit**, open the Task in **Work → Recovery options**. You can retry once the provider account has quota again or let the Manager take over if offered. |
| "Resume the project to use agent runtimes" | Select **Resume** beside the project name. |
| A model you expect isn't in the picker | In **Settings → Agents**, refresh the provider, check the model is offered for new selections, and select **Save models**. |
| Two Tasks on one Ollama server run one after another | That's by design: Tasks on a model server on this computer or your network run one at a time per server. Raise it in [`limits.json`](reference/limits.md) if your hardware allows. |
| An API account test fails | Check the base URL and key. The URL must use `https://` unless the API runs on this computer or your local network. Select **Try again** to test the saved key, or **Replace key**. |
| "Sign in for API billing in Settings → Agents → Claude Code first." | The agent's **Billing** is **Anthropic API**, and that account isn't signed in. Select **Sign in for API billing** on the Claude Code card in **Settings → Agents**, then select **Connect** again. |
| **Limit reached** under **Plan usage** | That usage window of your plan is used up until the time shown. Wait for it to reset, or change a Claude Code agent's [Billing](guides/team-and-models.md#billing-for-claude-code) to the Anthropic API or a cloud provider. Orchestra never switches billing for you. |

## Tasks and the Agent

| Message or symptom | Fix |
| --- | --- |
| "Paused: this execution reached its token budget." | Open the Task in **Work → Token usage**. Review the amount and select **Continue with … more** to grant those tokens to its current owner. This preserves earlier usage and leaves the project budget unchanged. |
| `PROJECT_BUDGET_REACHED` | Open **Settings → Token budget**, raise the shared limit or choose **Reset period**, then retry the work. See [Project budget](reference/limits.md#project-budget). |
| A Task on OpenRouter, Ollama, NVIDIA or a custom API stops after many model requests | Raise **Model requests per execution** in **Settings → Token budget**, then retry the Task. |
| A Task shows **Stale** | It has made no recent progress. Check **Details**; select **Retry** if it's stuck. |
| A provider reset time passed but my Task is still waiting | Tasks queued behind a provider limit can start after the reset. The Task that reached the limit waits for your decision unless [Automatic Manager takeover](concepts/recovery.md#automatic-manager-takeover) is on and a different eligible account is available. |
| A Task keeps failing for reasons other than sign-in or usage limits | Follow the [recovery ladder](concepts/recovery.md): retry the same subagent, hand it to a fresh subagent of another model, let the Agent take over, then **Reset and retry**. |
| The Agent stopped responding | Select **Retry Agent** in the agent activity list. Turns stopped by a rate limit, a silent model or a lost connection also continue on their own. |
| “Delivery is unconfirmed. Check Chat before retrying this draft.” | Orchestra checked for a saved copy and kept your draft. Check Chat after reconnecting. If the message is missing, resend the unchanged draft. Orchestra checks its original message ID again before sending. |
| A Task retry stops at provider sign-in | Sign in under **Settings → Agents**, then retry the same Task. Its assignment and saved work are unchanged. |
| “Orchestra couldn’t verify this Task.” | The permission request is checked again. Confirm the Task and tool shown before choosing again. Other independent Tasks can keep running. |
| The Agent is busy and your message waits | Your messages run before any other queued work, but a running turn finishes first. Send your message anyway: it joins the running turn when the runtime allows. |
| You want everything to stop | Select **Pause** on the Agent's progress line, or **Stop** on one agent's current step. From a terminal: `npm.cmd run orchestra -- stop <task or agent>`. |
| "Project approval changed elsewhere. Check the latest setting before trying again." | The setting changed in Chat or Settings at the same time. Check **Settings → Tool approvals**, then try again. |
| "Couldn’t check *project*. Refresh to try again." in **Needs you** | Orchestra couldn't read that project's requests. Select **Refresh**; the other projects' requests are still shown. |
| "This request is no longer waiting for you." | It was answered, or its default applied, after **Needs you** was read. Select **Show all requests** to see what still waits. |
| "The Task or its attempt changed. Refresh activity before retrying." | The Task moved on after **Retry** appeared, for example because another attempt started. Check it in **View → Work**, and retry if it's still offered. |
| "Couldn’t confirm the resume. Try again to check the pause first." | Select **Resume** again. Orchestra checks the current pause first, so trying again can't pause the Task by mistake. |
| "Some measurements are unavailable or outside the current results." | **Timing and helpers** shows only what the logs still hold. Select **Refresh**; older records may be gone. |

## Changes and merges

| Message | Fix |
| --- | --- |
| "The project folder has uncommitted changes to files this merge changes, or changes staged in Git." | Commit or set aside your own changes to those files, then ask the Agent to try again. Orchestra never discards your work to make a merge fit. |
| "These changes conflict with the project branch." | Ask the Agent to resolve it; the Task's owner repairs the conflict. |
| "The project folder is not on the project branch." | Switch your folder back to the project's branch. |
| "Another Git operation was using the project folder. Try again." | Let your own Git command finish, then try again. |
| "Later changes touched the same lines, so undoing would conflict." | Undo can't apply cleanly. Ask the Agent to reverse the change instead. |
| "This Task is still working. Undo it once it has finished." | Wait for the Task to finish, then select **Undo Task** again. |
| "Nothing of this Task is left to reverse on the project branch." | An earlier undo, such as **Undo request**, already reversed it. Nothing more is needed. |
| "This result is no longer on the project branch, so Orchestra cannot go back to it." | An undo already reversed that result. Go back to a result that's still merged, or ask the Agent. |
| "This diff exceeds the review limit (1 MiB or 20,000 lines)." | Select **Browse files** to review one file at a time, or inspect the change in Git using **Copy identifiers** on the **Changes** card. |
| "Review the current version before sending." | A newer submission or an undo replaced the diff you added notes to. Open the current version and add your notes at the right lines. |
| "The file version couldn’t be confirmed. Reopen the file and check the lines before sending." | The file changed after you selected the lines. Reopen it, check the lines, then send. |
| "The file changed again. Review the new version before continuing. Nothing was saved." | Another editor or an agent saved the file while you compared. Compare again: your draft is kept. |
| "Choose each prerequisite once, from earlier checks in the list." | A check can only wait for checks above it. Move it below its prerequisites in **Settings → Checks**, or select **Use list order**. |
| A check shows **skipped**: "Not run, because an earlier check did not pass." | A check it waits for failed or timed out. Fix that check; checks that don't depend on it still finish. |

## Preview and designs

| Message | Fix |
| --- | --- |
| A private game opens an older version after a failed launch | Without a selected Output, Orchestra can reopen the last static version that passed its startup check. Open the intended Output and start Preview again. |
| **Nothing to preview yet** | The project has nothing runnable yet. Ask the Agent for a web app it can preview. |
| **Needs attention**; "Preview couldn't start" | Select **Reload preview**, or ask the Agent to check how the app starts. |
| "The preview server has stopped. Reload to start it again." | Select **Reload preview**. |
| "Showing HTML designs needs Orchestra's browser, which isn't set up on this computer." | Select **Install agent tools** in **Settings → General**. |
| A theme doesn't seem to apply | Save your own edits first: a theme applies to the saved design. A wireframe shows no theme until you turn off **Wireframe** under **Look**. |
| **Point** isn't shown | **Point** appears on the latest revision of an HTML design, and in Preview while it's **Live**. In a block design, turn off **Click through** and select a block instead. |
| "Couldn’t draw the page to point at." | Select **Retry**. If it keeps failing, select **Install agent tools** in **Settings → General**: Orchestra's browser draws the page. |
| "The visible Preview could not be captured." | Choose a PNG or JPEG screenshot instead; Orchestra labels it **Manual screenshot**. Capturing the running app works on Windows, while the Preview is visible. |

## Settings, tools and phone

| Message or symptom | Fix |
| --- | --- |
| "Agent tools aren't installed yet." | Select **Install agent tools** in **Settings → General**, or **Use downloaded packs…**. |
| An MCP server won't connect | See [Tools and MCP](guides/tools-and-mcp.md#if-it-doesnt-connect). |
| Phone access errors | See [Phone access](guides/phone-access.md#if-it-doesnt-work). |
| A remote computer won't connect | See [Remote machines](guides/remote-machines.md#if-it-doesnt-connect). |
| "GitHub CLI is unavailable." or "No authenticated GitHub CLI account is available." | Install the GitHub CLI and run `gh auth login`, then select **Refresh GitHub status** in **Settings → Project GitHub**. |
| An edit to `limits.json` has no effect | The file is read when Orchestra starts, so restart it. Unknown keys, keys that belong in Settings and invalid values are skipped. See [Limits](reference/limits.md#using-limitsjson). |
| The `orchestra` command exits with code 3 | Orchestra isn't running. Start it, then run the command again. |

## Building from source

| Message | Fix |
| --- | --- |
| "Orchestra has active work. Let its Tasks finish before rebuilding." | Let the Tasks finish, or pause the project, then run `npm.cmd run dev:refresh` again. |
| "Run the Development rebuild from an external PowerShell window…" | Run the rebuild from a PowerShell window outside Orchestra, not from an agent's Task. |
| "This older service cannot stop gracefully…" | Let its Tasks finish, then run `npm.cmd run dev:refresh -- -StopLegacyService` once. |
| "Windows refused to register the Development package…" | `reset-orchestra-development.ps1` registers a package, which needs Windows Developer Mode: **Settings → System → For developers**. |
| "WinGet is missing…" | Install **App Installer** from the Microsoft Store, then run the install command again. |
| "…could not be installed (exit code …)" | Restart Windows if an installer asked for it, then run the install command again. It skips what's already installed. |
| "…already exists and isn't an Orchestra checkout…" | Move that folder, or [choose another one](get-started/install.md#install-with-one-command). |
| A tool isn't found after installing it | Open a new PowerShell window so it picks up the updated PATH. |

See [Development setup](../DEVELOPMENT.md) for prerequisites.

## Collect diagnostics

Orchestra's logs are content-free: they hold identifiers, outcomes and timings, never prompts, code, credentials, paths, URLs or model output. Many error messages show a **Diagnostic ID** that finds the matching records.

1. Copy the diagnostic ID from the message.
2. Open **Settings → Data & support**. Under **Local support bundle**, paste it into **Diagnostic ID**.
3. Optionally, open **Narrow the diagnostic scope** to change the time window or record count.
4. Select **Preview bundle** and check what's included and what's always left out.
5. Select **Save support bundle…** and choose where to save it.

The bundle is saved on your computer and never uploaded; share it only if you choose to. The raw logs are in `%USERPROFILE%\.orchestra\logs`. See [Data and storage](reference/data-and-storage.md).

## Still stuck?

- Read the [FAQ](faq.md).
- For a security problem, follow the [security policy](../SECURITY.md) instead of opening a public issue.
- Otherwise, open an issue with the steps to reproduce, the message you saw and its diagnostic ID. Don't attach prompts, code or credentials.
