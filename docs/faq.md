# FAQ

## About Orchestra

**What is Orchestra?**
A Windows desktop app for building software with a team of AI coding agents. You talk to one Agent, the project lead. It plans the work, splits it into Tasks and hands each Task to a subagent running a model you chose. See [How Orchestra works](concepts/how-orchestra-works.md).

**How is it different from using one coding agent directly?**
One agent works on one thing at a time, in one conversation. Orchestra gives you a lead that splits work across several agents and models in parallel, keeps every Task's instructions, changes and checks on record, recovers stalled work, and merges results with your checks in front of them. You use the agents you already have, each in its own checkout.

**Which operating systems does it run on?**
x64 Windows 11, and x64 Windows 10 version 2004 or later. There's no macOS or Linux version.

**Is it open source?**
Yes. Orchestra's own code is licensed under the [Apache License, Version 2.0](../LICENSE). Third-party components keep their own licenses.

**What does it cost?**
Orchestra doesn't charge for model use; your providers do, on your accounts. **Usage** in the toolbar shows tokens and spend by model, and **Settings → Token budget** lets you set per-execution limits and a [shared project budget](reference/limits.md#project-budget).

## Models and agents

**Which models can I use?**
Claude Code, Codex, GitHub Copilot and Muse Code with your own installation and sign-in, plus Ollama, OpenRouter, NVIDIA Kimi and any OpenAI-compatible API through the bundled OpenCode. See [Team and models](guides/team-and-models.md).

**Can I mix models in one team?**
Yes. The Agent can use one model and each subagent profile another. Mixing models also helps recovery: a stalled Task can be handed to a subagent of a different model.

**Will Orchestra ever switch my model to another one?**
No. Orchestra never substitutes a provider or model. If the one you chose can't run, the Task waits and the card tells you why.

**Can it run entirely offline?**
With a local model through Ollama, agents don't need the internet. Building Orchestra from source, installing agent tools and any hosted model or tool you connect do.

**How many agents work at once?**
Up to six subagent Tasks per project by default, plus the Agent. Helpers that Orchestra starts for a Task count too, but they only use free slots. Change it in **Settings → Limits → Subagents at once**. Tasks on the same local model server take turns.

**Can one Task use several agents?**
Yes. A Task's owner splits independent parts among its runtime's own subagents first. When they can't do the work, it can start up to three Orchestra helpers of its own profile. Another profile helps only as a configured Designer or Code reviewer, or when you ask for it. The owner checks the combined result and submits once. See [Agents and Tasks](concepts/agents-and-tasks.md#subagent-profiles).

**Who pays for a Claude Code agent?**
Each Claude Code agent has its own **Billing**: your Claude plan through Claude Code's sign-in (the default), the Anthropic API, Amazon Bedrock or Google Vertex AI. Orchestra never sees a key. **Settings → Agents** shows how much of your plan's usage windows you've used. See [Billing for Claude Code](guides/team-and-models.md#billing-for-claude-code).

**Can another model do the design or the code review?**
Yes. Give a subagent profile the **Designer** or **Code reviewer** role, and the Agent hands it that work instead of doing it itself. See [Team roles](guides/team-and-models.md#team-roles).

## Your code and data

**Does Orchestra change my files directly?**
Tasks change files in their own checkout under your project's `.orchestra` folder. A result is merged into your project's branch after your checks run. Orchestra never discards your uncommitted or untracked files. See [Workspaces and Git](concepts/workspaces-and-git.md).

**Can I keep working in the project while agents work?**
Yes. If a merge would touch a file you've changed and not committed, the merge waits and tells you, instead of overwriting your work.

**Can I undo what the agents changed?**
Yes. On a merged **Changes** card, **Undo request** reverses a whole request, **Undo Task** reverses one Task, and **Go back to this result** returns a Task to an earlier result. Each adds one new commit, so history keeps everything. See [Undo a change](guides/review-and-ship.md#undo-a-change).

**Does it push to GitHub on its own?**
No. Nothing goes to a remote unless you ask. Even with GitHub connected, a push or pull request needs a Task that asks for it. See [Review and ship](guides/review-and-ship.md#push-to-github).

**Where is my data, and what leaves my computer?**
Orchestra stores its local records in `%USERPROFILE%\.orchestra` and your project folders. Model providers and connected tool servers receive the context their work needs. If you choose an external memory provider, it also stores the notes agents save there. Orchestra sends no telemetry. See [Data and storage](reference/data-and-storage.md) and [What leaves your computer](architecture/security-model.md#what-leaves-your-computer).

**Where are my API keys kept?**
In Windows Credential Manager. You type them into a native Windows prompt, and the app window never sees them.

## Using it

**Do I have to use Mind map, Design and Plan?**
No. They help with a new product or a large goal. A folder with existing code opens in Chat so you can ask for a fix immediately. If you're already in the guide, select **Leave the guide** to ask in Chat. See [Project flow](concepts/project-flow.md#the-guided-start).

**What happens if I don't answer the Agent?**
Timed requests show their deadline, usually 10 minutes. An unanswered question goes back to the Agent and a plan change is accepted. Guided phase reviews wait for you. Manager takeover requests also wait unless you enabled **Automatic Manager takeover** for that project. See [Recovery](concepts/recovery.md#when-you-dont-answer).

**How do I resume after an agent signs out?**
Select **Open sign-in settings** and reconnect the provider in **Settings → Agents**. A local Codex or Claude Code Manager automatically continues pending work once Orchestra verifies the connection. For a subagent, select **Resume after sign-in** on the original Task. Its saved work stays with the same owner. Never paste passwords, codes, keys or tokens into chat. See [Provider sign-in](concepts/recovery.md#when-a-provider-needs-sign-in).

**Why didn't a Task restart when the provider reset?**
A subagent that exhausted its quota needs a decision. Open **Work → Recovery options** to retry after the reset or let the Manager take over if offered. For future handoffs, open **Approve for me → Automatic Manager takeover** in Project Chat. This lets the Manager pick up eligible work on a different account at the next recovery check. A Task that reached its own token limit still needs you to grant more in **Work → Token usage**. See [Usage limits](concepts/recovery.md#when-a-task-reaches-a-usage-limit).

**How do I see everything that's waiting on me?**
Select **Needs you** in the sidebar or **Recents**. It lists what waits on you in every project, such as phase reviews, questions, takeovers and tool requests, earliest deadline first. Opening one shows its card in the project and doesn't answer it. See [Answer what waits on you](guides/working-with-the-agent.md#answer-what-waits-on-you).

**What if a Task gets stuck?**
Orchestra retries what it safely can, then names the next recovery step: retry, a fresh subagent of another model, the Agent's takeover with your permission, or a restart. See [Recovery](concepts/recovery.md).

**Why did a Task take so long?**
Open the Task in **View → Work** and select **Timing and helpers**. It splits the measured time into workspace preparation, model activity, waits for tools and permission, and helper turns. See [See where time went](guides/working-with-the-agent.md#see-where-time-went).

**What happens when I close the window?**
Orchestra hides in the tray and agents keep working. Use **Quit Orchestra** from the tray icon to exit. When you open a project again, it starts paused until you select **Resume**.

**Can I use it from my phone?**
Yes, through a small gateway server you run. See [Phone access](guides/phone-access.md).

**Do I have to approve every tool request?**
No. **Allow this turn** covers one agent's current Task turn. For a project you trust, open **Approve for me** next to **+** in Project Chat and turn on **Approve for this project**: it approves eligible requests from every agent working on its Tasks until you turn it off. Release approvals stay with you. See [Tool permissions](guides/working-with-the-agent.md#tool-permissions).

**How do I show the Agent exactly what to change?**
In a Task's diff, add notes to the lines and select **Send review**: the Agent gets every note in one message. In Preview, select **Annotate** to mark up what's on screen and attach the picture to your message. See [Send one review across files](guides/review-and-ship.md#send-one-review-across-files) and [Annotate the visible Preview](guides/review-and-ship.md#annotate-the-visible-preview).

**Can I script it?**
The `orchestra` command shows status, chats with the Agent and runs your recovery commands. Add `--json` for scripts. See [Command line](reference/cli.md).

**Can agents control my desktop or browser?**
Agents use their own tools first. The bundled Windows-MCP lets one agent at a time take the desktop, and gives it back when it's done. Browsers the bundled Playwright opens run hidden unless you turn on **Show browser windows**. See [Tools and MCP](guides/tools-and-mcp.md).
