# Review and ship

When a subagent submits a result that changes files, Orchestra runs your checks and merges it into the project's branch. This guide covers what you can inspect along the way, how to try the result, and how to get it to GitHub. [Workspaces and Git](../concepts/workspaces-and-git.md) explains where the changes are made.

```mermaid
flowchart LR
    sub["Subagent submits<br/>a result"] --> checks{"Your checks"}
    checks -- "pass, or failures<br/>don't hold merges" --> merge["Merged into<br/>the project branch"]
    checks -- "fail, and failures<br/>hold merges" --> held["Not merged<br/>owner repairs"]
    merge --> card["Changes card<br/>in Project Chat"]
    card --> inspect["Show changed files<br/>Review changes"]
    card --> preview["Open Preview"]
    card --> undo["Undo request<br/>Undo Task · Go back"]
    merge --> push["Push or pull request<br/>when you ask"]
```

## Checks

In **Settings → Checks**, [Engineering standards](../reference/settings.md#engineering-standards) guides how agents write and review code. To verify a rule automatically, add a check command. The standards switches never install tools, add commands or change merge policy.

For example, if a Python project already uses Ruff, filter **Suggested checks** for Ruff. Add **Python lint** and **Python format**, review the commands and select **Save**. These checks inspect the configured paths in the check folder. A preset using a dot can report existing problems anywhere in the project. Narrow its paths as needed before enabling a merge hold. If a tool is missing, install it separately in the check environment or choose a command the project supports.

Checks run on submitted changes and can include tests, lint, a type check or a build. Set them per project in **Settings → Checks**:

1. Add each command under **Command**, or pick from **Suggested checks**. Orchestra never adds a check on its own.
2. Choose **When a check fails**. With **Hold the merge when a check fails** on, a failing result isn't merged and its owner repairs it. With it off, results merge anyway and the failure shows on the result's **Changes** card.
3. Set **Stop a check after** to a time limit in minutes, and select **Save**.

Checks run in list order by default. Each waits for all earlier checks to pass. To overlap independent commands, choose how they start in **Settings → Checks**. All commands share one folder, so keep commands that might overwrite the same files or use the same port in order.

- **Run alongside** starts a check with the same prerequisites as the preceding check.
- **Choose prerequisites** appears from the third check onward. Leave checked only the earlier commands that must pass first. Clear every box to start immediately. **Use list order** restores the default.

For example, put **Install** first, **Build** second, **Lint** third and **Preview tests** fourth. If Lint can safely share the build folder, set it to run alongside Build. Set Preview tests to wait only for Build. As soon as Build passes, Preview tests start even if Lint is still running.

When a check fails or times out, Orchestra skips the checks that depend on it. Independent branches still finish. The Changes card lists results in the order you set. Removing a selected prerequisite returns its dependents to list order.

Checks run in a separate checkout at `<project>\.orchestra\checks\repository`. If the target branch has moved, Orchestra prepares the combined files there. Two changes that passed individually can fail when combined. A conflict is reported before applying the changes to your branch.

Orchestra reuses a passing candidate check when the combined files are identical. Otherwise it binds the result to the target commit and combined tree. A new target or changed check commands can require a new run. With **Hold the merge when a check fails** enabled, the exact result must pass before integration. With the setting off, checks remain advisory.

A subagent’s own observations cannot replace required project checks.

## The Changes card

Each request that changes files posts a **Changes** card in Project Chat. Its status reads **Merged into** *branch*, **Not merged yet** or **Not merged**.

![A Changes card under the Agent's reply. It reads Merged into main, names the Task, lists two passed checks, Tests and Lint, and offers Show check output, Show changed files, Review changes, Undo request, Undo Task and Copy identifiers.](../images/project-chat.png)

*A Changes card after a merge.*

Select the checks summary to see individual checks and **Show check output**. Failed checks open automatically. **Details** lists the branch, recording time and **Copy identifiers**. When an undo is available, the menu reads **Details & undo**.

| Action | What it does |
| --- | --- |
| **Show changed files** | Lists the files the request changed, with line counts. |
| **Review changes** | Opens a read-only diff with line notes. Use **Browse files** when the patch exceeds 1 MiB or 20,000 lines. |
| **Show check output** | Shows each check's output for this result. |
| **Copy identifiers** | Copies the full candidate, commit and branch identifiers, for Git or a bug report. |
| **Undo request** | Adds one commit that reverses every merge of this request on the project branch. History keeps both the merge and the undo. |
| **Undo Task** | Adds one commit that reverses what this Task's merges brought into the project branch. The request's other Tasks stay. |
| **Go back to this result** | Shown when the Task merged later results too, for example after another round of changes. Adds one commit that reverses only those later results and keeps this one. Use it to return to an earlier attempt that was nearly right. |

### Send one review across files

1. Open **Review changes** on the Task’s Changes card. Choose **Browse files** to focus on one file. You can do this even when the full diff exceeds the display limit.
2. Select an old or new line number, describe the change and choose **Add note**. With the keyboard, Tab to the first line number, use the arrow keys to move and press Enter. Line notes are available in the editor diff for a known Task submission.
3. Open another file in the same submission and add more notes. Select the review button with your note count to edit or remove any of them.
4. Expand **Preview one message to Project Chat**. Select **Send review** to send the Agent one message containing the Task, candidate, base and commit, plus the file, side, line number and text of each note. Orchestra leaves your regular chat draft alone.

After **Add note**, notes follow you when you switch projects. To recover them after a restart, reopen the same file version or Task submission on this device. Check that the review says **Notes saved on this device** before closing Orchestra. If local recovery is unavailable, copy the message first. See [Line notes](../reference/data-and-storage.md#line-notes). If Orchestra sees a newer submission or a reversal, it disables sending from the old diff. Check the new version and add notes at the correct lines. Old line numbers never move to a new commit automatically.

To comment outside a Task diff, select text in a saved file in **Code** and choose **Comment on selection**. The message includes the path, line range and file version. The selected code stays out of the message. Orchestra checks the version of a current file again before sending.

### Compare concurrent edits in Code

If another editor or an agent changed a file since you opened it, **Ctrl+S** keeps your draft and offers **Compare versions**. Compare **Your draft** with **On disk**, or expand the original to see what each version changed. Use the copy button beside a version to keep a separate copy.

- Choose **Reload from disk** to use the current file. **Ctrl+Z** brings back your draft.
- Choose **Combine changes** to edit a combined draft. Orchestra suggests both edits when it can separate them. If they overlap, start with your draft and bring over the changes you want. Read the result before choosing **Save combined draft**.
- Choose **Save my draft** to replace the version you reviewed, or **Cancel** to keep editing without writing anything.

If the file changes again during comparison, Orchestra keeps your draft and asks you to check the new version. A deleted file has a separate **Recreate file** action. A partial or read-only file cannot be overwritten here.

### Undo a change

Each undo asks you first, then adds one new commit. Nothing is reset or force-pushed, and history keeps every merge.

- **A Task can be undone once it has finished.** While it's still working, the card says so; try again when it's done.
- **Nothing is reversed twice.** After **Undo Task**, **Undo request** reverses only what's left. A result that an undo already reversed says so on its card.
- **Undo changes only the project branch.** Tasks keep their status, and delivered files and a running Preview stay as they are.
- **The Agent hears about it.** Each undo is posted as your message in Project Chat, and the Agent decides what follows, such as filing the Task again.

Undo refuses when later changes touched the same lines. Nothing changes, and you can ask the Agent to sort it out.

> [!NOTE]
> The Tasks of one request can share a checkout, so a Task's merge can carry another Task's earlier commits. **Undo Task** reverses everything its merges brought in, including those commits.

### When a merge doesn't happen

| The card says | What to do |
| --- | --- |
| The project folder has uncommitted changes to files this merge changes, or changes staged in Git. | Commit or set aside your own changes to those files, then ask the Agent to try again. |
| These changes conflict with the project branch. | Ask the Agent to resolve it. The Task's owner repairs the conflict. |
| The project folder is not on the project branch. | Switch your folder back to the project's branch. |
| Another Git operation was using the project folder. | Wait for your own Git command to finish, then try again. |

Orchestra never discards your uncommitted or untracked files to make a merge work.

## Try it in Preview

Select **Open Preview** in the toolbar to run what the team built. Preview starts the project's app on this computer and shows it as soon as its server answers.

Each project keeps its own private static Preview, including game playtests. Opening, reloading or stopping one leaves other projects’ static Previews running. A project that runs a Node server still shares one server slot with other Node projects.

After restarting Orchestra, choose **Open Preview** to reopen a saved static game. A selected project Output takes priority. If none is selected, Orchestra checks the last private Preview for a self-contained build with a single `index.html` at its root. This leaves the project’s Output selection and approvals unchanged.

| Preview shows | Meaning |
| --- | --- |
| **Preparing preview**, **Starting server** | It's starting. |
| **Live** | The app is running. Use it as you would in a browser. |
| **Needs attention** | It couldn't start. Reload to try again, or ask the Agent to check how the app starts. |
| **Stopped** | The server stopped. **Reload preview** starts it again. |
| **Nothing to preview yet** | The project has nothing runnable yet. When the Agent delivers something you can run, it opens here. |

Subagents can also run a Preview of their own Task to test their work, without changing yours. Updating the project's Preview to a new result is a Task the Agent files.

### Point at part of the app

To ask for a change to one part of the app, point at it instead of describing where it is:

1. While Preview is **Live**, select **Point** beside the Preview's address. The page shows as a picture. Each part you can point at is outlined and named as you move over it.
2. Select the part you mean, or move between parts with the arrow keys and press **Enter**. Select it again to let it go.
3. Say what to change in the message box. The box names the part, for example **Preview › /settings › Button “Save”**. Select **×** to leave it out of the message, or **Include it** to put it back.

Select **Point** again, or press **Escape**, to return to the live app. The part you pointed at stays named in the message box. The Agent gets the page, the part and its words with your message. Your message shows **About the app ›** and the part.

**Point** draws a fresh copy of the page. To show an open menu, a partially filled form or an error that appears only after a click, use **Annotate**.

### Annotate the visible Preview

1. Open the state you want to show. Select **Annotate** beside the Preview address. On Windows, Orchestra captures the visible area of the running app. If it can't capture the frame, you can choose a PNG or JPEG. Orchestra labels that image **Manual screenshot**.
2. Use **Highlight** to outline the problem, **Redact** to cover private details, or **Crop** to keep just part of the picture. Drag between two corners, or use the arrow keys and press **Enter** at each corner. Hold **Shift** for one-pixel steps. **Undo** reverses the last edit.
3. Select **Attach to chat** and describe the change in Project Chat. Check that the image is included above your message. The picture stays local until you press **Send**. Only the flattened, edited picture goes with your message.

Editing the picture or choosing **Back to live** removes it from the draft. You can also select **Remove from draft** and continue reviewing.

### Compare a design with the running app

In **Annotate**, select **Compare design**. Choose a saved design, the revision you approved and its screen. The latest save may include newer edits. The reference appears beside the captured app, or above it in a narrow pane. Each image shows its own dimensions. Compare the layout, content and interactions you expected at that size. The reference stays out of your message.

## Deliverables and evidence

Open **View → Work**, expand a request and select **View results**. Choose a Task to open its details, or expand **Owner’s report** to read the summary. Open a check to inspect its evidence. Files and screenshots are linked to the submission when available.

The view separates checks reported by the owner from checks Orchestra recorded. Earlier evidence can be outdated when the source changes. A local merge alone leaves push and deployment unconfirmed.

- A report, an image or an exported file appears as a delivery card in Project Chat. Find it later under **Artifacts → Deliverables**.
- Check results and other proof appear under **Artifacts → Evidence**.
- In **View → Work**, a Task's **Result** shows its report, any **Check references** and the risks its owner reported.

When a text file has very long lines or many pages, Orchestra shows its source one page at a time. Use **Previous**, **Next** or the slider to move through the preview. **Only the beginning is shown** means the preview contains part of the saved file. The original stays intact.

## Push to GitHub

Orchestra merges into your local project branch. Nothing goes to a remote unless you ask.

1. In **Settings → Project GitHub**, select **Connect GitHub**. Orchestra uses your GitHub CLI login; run `gh auth login` in a terminal first if you haven't. For an advanced setup, a protected token is also supported.
2. Enter the owner and repository name, not a URL.
3. Ask the Agent, for example: "Push the project branch to GitHub and open a pull request for this change."

Connecting GitHub doesn't let agents push or publish on their own; that still needs a Task that asks for it. The connection's **Enabled operations** lists what it allows: reading the repository, and reading or writing issues and pull requests. **Disconnect GitHub** removes the project's connection; your GitHub CLI login stays.

## Related

- [Settings → Checks](../reference/settings.md#checks)
- [Workspaces and Git](../concepts/workspaces-and-git.md)
- [Troubleshooting](../troubleshooting.md)
