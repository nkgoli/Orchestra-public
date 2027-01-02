# Workspaces and Git

Git holds the committed source. When the Manager splits a feature across requests in one plan phase, compatible writers can work on the same branch in one checkout. Each Task keeps its own owner, checks and submission. Finished changes return to your project branch through a local merge.

```mermaid
flowchart TB
    subgraph folder ["Your project folder"]
        branch["Your branch<br/>(committed source)"]
        yours["Your uncommitted and<br/>untracked files: left alone"]
        subgraph dot [".orchestra/  (ignored by Git)"]
            ws1["workspaces/@…/repository<br/>a feature's shared checkout"]
            ws2["workspaces/@…/repository<br/>an isolated checkout"]
            checks["checks/repository<br/>where project checks run"]
        end
    end
    branch -- "Task starts from<br/>the committed source" --> ws1
    ws1 -- "subagents commit<br/>their own paths" --> ws1
    ws1 -- "checks pass,<br/>result merged" --> branch
    data[("Orchestra data folder<br/>Output revisions")]
    ws2 -- "Project output Tasks<br/>deliver files" --> data
```

## Where a Task works

| Kind of Task | Where it works |
| --- | --- |
| **Evidence only** (findings, reviews, research) | Usually reads the project folder in place. For a local investigation with submitted code prerequisites, source search reads those exact commits. No writable checkout. |
| **Workspace changes** | A checkout under `<project>/.orchestra/workspaces`. Parallel writers share a feature checkout when they own separate paths and use the same source revision. Each Task commits only the paths it was given. |
| **Project output** | Delivers files, such as a report or an image, as a new **Output** revision. See [Output](#output). |

A Task that depends on another Task starts from that Task's committed result, so the next step sees the previous step's work.

For example, a writer may have submitted a change that still awaits review. A local findings Task that depends on it can search that commit before it merges. Results identify their revision, even when several prerequisites change the same file. If a selected revision is unavailable, Orchestra reports the missing source. Formal review Tasks keep their own review rules.

## How agents coordinate

For example, one agent might build the game controls in `src/input/` while another builds the score display in `src/hud/`. They can see each other's edits. Through `feature_board`, they can send updates directly and offer, claim and complete smaller pieces of their assigned work. A claim reserves a card for one owner. It cannot expand that agent's file permissions, authorize publishing or replace a Task submission.

The board is temporary. Only active agents in the same project and physical checkout can participate. A departing agent releases unfinished claims. Record decisions and evidence that should survive a restart in the Task result.

The Manager must give parallel source writers in a single request separate paths. Orchestra checks file and folder boundaries, including case aliases. An overlapping request, a separate review or a different phase keeps its own checkout. After a merge, a later correction can reuse a clean checkout at the same file contents. If files diverged or the checkout holds unfinished edits, Orchestra leaves them in place.

## Build tools and previews

Tasks that share a feature checkout can reuse its installed npm tools. Orchestra compares the package manifest and lockfile with the installed package inventory. When they match, it tells the agent which local build and test scripts are available. The agent still checks the tools and runs the relevant checks on the current files.

Tasks in the same feature or request can share one local static server when they preview exactly the same saved build, folder and entry page. Each Task has its own private URL. Closing one leaves the other running. A different build gets its own server. Node apps run separately because they can hold changing state.

Sharing a checkout does not give a new request access to a previous request’s working Output folder. A dependent Task uses its selected saved files.

## Automatic cleanup

An open Task keeps its checkout so a retry can pick up where the last attempt stopped. By default, Orchestra archives an unused feature checkout 24 hours after the last Task closes. A pending review, merge or recovery keeps the checkout available. Saved changes are preserved locally and restored if needed. Change the delay in **Settings → Limits → Keep unused Task checkouts**, or set it to `0` to turn off automatic cleanup.

## How changes come back

When a subagent submits a file-changing result:

1. **Orchestra checks the submission** against the Task: the same owner, the same attempt and an unchanged Task definition.
2. **Your project checks run** as each writer submits. In **Settings → Checks**, choose the commands and whether failures hold up the merge. Checks with unchanged, verified inputs can reuse earlier results. A changed or uncertain input calls for fresh evidence.
3. **Compatible submissions merge together.** When one submitted commit contains all the eligible writers' changes, Orchestra checks the combined result and updates the project branch once. A pending review cannot be included. Separate branches or later corrections can require another merge. Git conflicts go back to the owner.
4. **The Task closes**, unless it asked for review.

Pushing to a remote is a separate step that happens only when you ask for it. **Settings → Project GitHub** shows the local Git source and connects the project to GitHub.

## Check the effect of an undo

Select **Undo Task** or **Go back to this result** on a Changes card. Before you confirm, Orchestra calculates which files the reversal would change on the current project branch. For a shared feature merge, selecting one writer restores only its assigned files. The preview lists other Tasks that depend directly on this work or whose recorded changes overlap those files. The list indicates possible impact, including cases where separate edits touched the same file.

Cancel to keep the branch as it is. If the branch or the selected results change after the preview, reopen the action to review the new effect. Confirming adds one commit and keeps the earlier history.

## Output

Some work isn't source code: a report, an image or an exported file. A Task with **Project output** delivers those files as a revision of the project's **Output**, kept in the Orchestra data folder. Choosing which revision is the project's current Output is a separate decision. Find deliverables under **Artifacts → Deliverables**.

## Move a project to another computer

A **project file** (`.orchestra-project`) carries a whole project: its conversation, Tasks, plan, designs and history. It doesn't carry the code, which moves through Git.

1. **Export.** In **Recents**, select **Export** on the project's card. A project leaves only when nothing in it is running or open and its folder has no uncommitted changes; the panel says what to finish first. The receipt names the branch and commit to push to your Git remote.
2. **Import.** On the other computer, clone or pull the repository. Choose **File → Import… → Project file…**, or **Import a project file** in **Recents**, and pick the file. Read what changes when it arrives, select **Choose the code folder**, then **Import**. The project arrives paused with its previous progress. Resume it when you're ready.

A **definition** is different: it holds a project's name and settings, without history. **File → Import… → Definition…** creates a new project from one, with a copy of your current team, and opens it ready.

![The Import a project dialog. Project file… imports a whole project exported from Orchestra, with its chat, Tasks and plan; its code comes from your Git clone, and it opens paused. Definition… imports a project's name and settings, without history; it opens ready, like a new project.](../images/import-chooser.png)

*File → Import… asks which kind of file you have.*

## What Orchestra does and doesn't touch

| Orchestra does | Orchestra doesn't |
| --- | --- |
| Create Task checkouts under `<project>/.orchestra` and exclude that folder from Git | Scan or validate your source files at startup |
| Commit a Task's own paths in its checkout | Discard or overwrite your uncommitted or untracked files |
| Merge valid results into the project's branch | Push to a remote unless you ask |
| Run the checks you configured | Run commands at startup on your project's files |

## Next steps

- [Review and ship](../guides/review-and-ship.md): inspect changes, run Preview and push.
- [Data and storage](../reference/data-and-storage.md): every file Orchestra keeps.
