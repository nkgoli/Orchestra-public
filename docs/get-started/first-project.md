# Your first project

In about ten minutes, you'll ask Orchestra for one small change and check the result yourself. The example is a small task-list app: you ask the team to reject a blank task title, then inspect the code and rerun the test.

**Before you start:** Orchestra is open ([Install](install.md)). You also need one agent, such as Claude Code, Codex or an Ollama model ([Install an agent](install.md#install-an-agent)).

### Check your agents

The first time Orchestra opens, **Start your first project** also lists the agents it finds on your computer: Claude Code, Codex, GitHub Copilot, Muse Code and a running Ollama.

- **Ready** agents can run your projects. GitHub Copilot shows **Installed**, because its sign-in is only checked when it first runs.
- **Sign-in required** means the agent is installed but signed out. Select **Sign in** for Claude Code or Codex. Sign in to Muse Code with its own tools.
- If you see **Get an agent to start**, none was found. Select **Get** beside one to open its official install page. Install it, sign in, then return to Orchestra, which checks again. To use OpenRouter or another model API, select **Use an API key instead**.

**MCP servers** lists the servers already in your agents' own settings. You don't need any to start. Select **Check again** after you change something outside Orchestra. You can create a project before an agent is ready, but the Agent needs one to work.

## 1. Open a project folder

Choose **File → Open folder…** and select the root folder of your app. To start without an app, choose **File → New project** to create an empty workspace.

A folder with existing code opens in **Chat**. You can type immediately or select **Request a change** to focus the message box. This keeps any unfinished draft. Choose **Map this code** for an architecture and flow overview, or **Step by step** for the guided start. An empty project lets you [choose Guided or One shot](idea-to-plan.md).

A project you reopen opens paused, so nothing runs until you say so. If you see **Project paused**, select **Resume** beside the project name.

## 2. Connect the Agent

1. If the Agent has no model yet, the guided start's first screen shows a **Connect** button that bears the Agent's name, such as **Connect Agent**. Project Chat shows the same button on a **Connect your Agent** card. Select it. If the Agent already has a model, skip to step 3. You can also connect from **Edit → Team setup**: under **Project lead**, select **Connect**. If it says **No Agent yet**, select **Add Agent**, enter or keep a name, select **Assign Agent**, then select **Connect** on the new row.
2. Under **Provider and model**, choose an available model. Select a provider account if asked, then select the **Connect** button that bears the agent's name. If no model is available, select **Manage models in Settings**, expand your provider and follow its connection instructions. Select **Save models** if you change its model list, then return to the Agent's **Connect** dialog.
3. *Optional.* The Agent can do this Task with its own profile. To have a subagent implement it instead, open **Edit → Team setup** and select **Add profile** under **Subagent profiles**. Give it a name, select **Add subagent profile**, then select **Connect** on the new row and choose its model. Select **Return to workspace** or **Launch workspace**, whichever appears.

![Team setup. Under Project lead, the Agent Maya runs on Claude Code. Under Subagent profiles, Builder runs on Codex, Tester on GitHub Copilot with a Code reviewer badge, and Local on an Ollama model. Each row shows its status and a Change runtime button.](../images/team-setup.png)

*Team setup in a sample project: the Agent under **Project lead**, and three subagent profiles on different runtimes.*

## 3. Ask for the change

In Chat, paste the request below and select **Send**. If the guide is open, choose **Leave the guide** first.

> Track this change as one Task. On the new-task form, show "Enter a title" if I submit an empty or spaces-only title. Keep the task list unchanged. Add a regression test for blank titles and run it. In your reply, name the files you changed and give me the test command and its result.

For an empty workspace, start the request with "Create a minimal task-list app with a new-task form."

This request works well because it states the outcome, sets a boundary ("Keep the task list unchanged"), asks for proof ("Add a regression test … and run it") and says what to report. See [Working with the Agent](../guides/working-with-the-agent.md) for more.

### What happens next

```mermaid
sequenceDiagram
    actor You
    participant Agent
    participant Orchestra
    participant Sub as Subagent
    You->>Agent: Your request
    Agent->>Orchestra: File one Task with its instructions and checks
    Orchestra->>Sub: Start a fresh subagent in the request's checkout
    Sub->>Sub: Change files, add the test, run it
    Sub->>Orchestra: Submit the result with its evidence
    Orchestra->>Orchestra: Run your checks, merge, close the Task
    Orchestra->>Agent: The request is settled
    Agent->>You: Files changed, test command and result
```

Without a subagent profile, the Agent runs the Task with its own profile. Either way, you see the Agent's reply in Project Chat, and the Task in **View → Work**.

## 4. Check the result

Read the Agent's reply in **Project Chat**. Then:

- Under **View → Work**, select the Task by its title. Look for **Result**, or **Latest report** while it's still running. If the agent supplied **Check references**, they appear below the report.
- In **Code**, use **Files** to open the form and the test named in the reply.

![The Work panel open beside Project Chat. One request, Open the library to members, holds five Tasks with their owners and states: Closed, In progress, Verifying, Ready and Backlog.](../images/work-view.png)

*The Work panel in a sample project: a request's Tasks, who owns each one, and where each one stands.*

Run the reported test command from the project folder. Then start the app as you normally would and submit a title made of spaces. You should see "Enter a title" and the same number of tasks. Submit a real title such as "Buy milk" and check that it appears once.

If something is off, say exactly what you saw, for example: "It rejects an empty title but still accepts three spaces." The Agent files a fix.

## If work stops

- **The model is unavailable.** Open **Edit → Team setup → Provider settings**. Expand the provider, follow the reason shown and select **Refresh** after you fix the connection.
- **A subagent stops.** Open **All agents** in Project Chat and expand **Details** for the Task to see why it's waiting. When the agent's activity shows **Retry**, that button retries the Task with its saved work and the same profile.
- **Something waits on you.** Questions, approvals and recovery choices appear in **Waiting on you**, above the message box. See [Recovery](../concepts/recovery.md).

## Next steps

- [From idea to plan](idea-to-plan.md): build something new with Mind map, Design and Plan.
- [Working with the Agent](../guides/working-with-the-agent.md): write requests, steer running work and attach files.
- [Review and ship](../guides/review-and-ship.md): checks, changes, Preview and GitHub.
