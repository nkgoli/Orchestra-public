# Workspaces and Git

Git holds the committed source. Subagents writing for one request normally share a checkout and a branch. Independent requests work in separate checkouts so unfinished edits stay isolated. Finished changes return to your project branch through a merge.

```mermaid
flowchart TB
    subgraph folder ["Your project folder"]
        branch["Your branch<br/>(committed source)"]
        yours["Your uncommitted and<br/>untracked files: left alone"]
        subgraph dot [".orchestra/  (ignored by Git)"]
            ws1["workspaces/@…/repository<br/>a request's shared checkout"]
            ws2["workspaces/@…/repository<br/>another request's checkout"]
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
| **Workspace changes** | A checkout under `<project>/.orchestra/workspaces`. Parallel writers in one request own separate paths and can see each other's edits. Each Task commits only the paths it was given. |
| **Project output** | Delivers files, such as a report or an image, as a new **Output** revision. See [Output](#output). |

A Task that depends on another Task starts from that Task's committed result, so the next step sees the previous step's work.

For example, a writer may have submitted a change that still awaits review. A local findings Task that depends on it can search that commit before it merges. Results identify their revision, even when several prerequisites change the same file. If a selected revision is unavailable, Orchestra reports the missing source. Formal review Tasks keep their own review rules.

An open Task keeps its checkout, so a retry picks up where the last attempt stopped. After a Task closes, Orchestra archives its unused checkout after 24 hours. Saved changes are preserved locally and restored if the checkout is needed again, and active work and pending reviews are never archived. **Settings → Limits → Keep unused Task checkouts** changes the delay; `0` turns automatic cleanup off.

## How changes come back

When a subagent submits a file-changing result:

1. **Orchestra checks the submission** against the Task: the same owner, the same attempt and an unchanged Task definition.
2. **Your project checks run**, if you set any in **Settings → Checks**, such as tests, lint or a build. You choose whether a failing check holds up the merge.
3. **The change is merged into the project's branch.** If Git reports a conflict, the merge stops and the conflict is reported, so the owner can repair it.
4. **The Task closes**, unless it asked for review.

Pushing to a remote is a separate step that happens only when you ask for it. **Settings → Project GitHub** shows the local Git source and connects the project to GitHub.

## Check the effect of an undo

Select **Undo Task** or **Go back to this result** on a Changes card. Before you confirm, Orchestra calculates which files the reversal would change on the current project branch. A merge can bring in another Task’s changes from the shared checkout. The preview lists other Tasks that depend directly on this work or whose recorded changes overlap those files. The list indicates possible impact, including cases where separate edits touched the same file.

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
