# Orchestra feature guide

Use **Chat** to tell the project lead what you want to accomplish. The tabs beside the project name let you work on a mind map, a design, a plan or the code itself. For a small change to an existing project, you can go straight to the relevant tab. For help opening a project and connecting your first agent, see [Your first project](FIRST_PROJECT.md).

## Give the lead a useful brief

In **Chat**, describe the result and how you will recognize it. For example, “Add a filter to the support inbox. I should be able to see only tickets assigned to me and clear the filter in one click.” Use **Attach files** to include the current screen, a sample ticket or a written brief. You can also paste or drop files into the message box.

The lead can answer a question directly or divide a request into tasks. If you need a particular task owner to see a correction, use **Reply** on their update. To pause the lead while you reconsider the brief, choose **Pause** on its progress line. Choose **Resume** above the message box when you are ready.

When an agent needs permission to use a tool, its request shows the tool and any command or working folder provided. Choose **Allow once** or **Deny** for that request. When offered, **Approve for me** allows tool requests from that agent for the rest of its current task turn.

## Choose who does the work

Open **Edit → Team setup**. Under **Project lead**, choose **Connect** to assign a runtime and model. Use **Add profile** under **Subagent profiles** to give the lead someone to delegate to. Each profile has its own model and instructions. For example, one profile can implement the inbox filter while another checks the design against the sample tickets. If you start with just the lead, it uses its own profile for tasks.

Open **Edit → Settings → Agents** to see available connections and their readiness. Options include installed coding agents such as Codex and Claude Code, models served by Ollama, and API providers such as OpenRouter. The choices you can assign depend on your setup and the models the connection makes available.

## Shape an idea before building it

| When you want to… | Open | What to try |
| --- | --- | --- |
| Decide what belongs in the project | **Mind map** | Ask the lead to map the people using the inbox, their decisions and the information each needs. Ask it to move “export tickets” to a later milestone. |
| Try a screen layout | **Design → New design** | Start blank or preview a template. **Support inbox** includes an Inbox and a Ticket screen. Choose **Use template**, give the design a title and select **Start**. Use **Device** to see how a screen reads at phone or desktop width. |
| Agree on the work | **Plan → Phases** | Ask for a first phase that covers filtering and a later phase for exports. **List** shows the tasks by phase. **Board** groups them by progress. Review the proposed plan and request changes or approve it when prompted. |

![Support inbox template preview with the Screen selector on the left and Use template on the right](images/support-inbox-template-preview.png)

*Select **Ticket** from the **Screen** menu to see what opens when someone chooses a ticket. Select **Use template** when you are ready to start from this design.*

Chat floats over these three views. Move it aside or minimize it while inspecting a diagram or layout. A message sent from **Design** includes the screen in view, so you can ask “Move the assignee filter above the ticket list” while looking at the Inbox screen.

## Inspect what the team delivered

- **View → Work** groups tasks by request. Open one to see its owner, instructions, completion criteria and latest report. A submitted result can include check references, artifacts and reported risks.
- **Artifacts** in the menu bar reopens the latest mind map, design or plan. It also lists categories that contain files. Look in **Inputs** for the screenshot you attached, **Deliverables** for a finished report and **Evidence** for a recorded check.
- **Code** lets you browse and search project files. Press **Ctrl+P** to open a file by name and **Ctrl+S** to save an edit to a current file. When a task submits a Git change, its **Changes** card in Chat offers **Show changed files** and **Review changes** to inspect the diff.
- **Open Preview** in Chat opens a panel where you can run a supported web delivery. Try the filter with a sample ticket. If Preview says **Nothing to preview yet**, the project has no runnable delivery available there. For a report or image, open the file from the delivery card in Chat.

## Check project context and usage

Open **View → Memory** to see notes the agents saved and which records reached an agent turn. Open **Usage** from the Chat toolbar to inspect tokens and spend by model. The dashboard distinguishes provider-reported costs, estimates and missing cost data. **Edit → Settings → Token budget** sets limits for new executions. In **Settings → Checks**, you can add a project test command and choose whether a failure holds up a merge.

To connect tools or choose a different provider for memory, desktop control or browser testing, see [Connect tools with MCP](MCP.md). To use this project's chat from a paired phone, see [Phone access](REMOTE_CHAT.md). For the path a request takes from chat to a saved result, see [How Orchestra works](ARCHITECTURE.md).
