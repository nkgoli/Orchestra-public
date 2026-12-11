# Workspaces and Git

Orchestra works on your project folder without getting in the way of your own work in it. Git holds the committed source. Orchestra never discards uncommitted or untracked files. Each subagent works in a checkout of its own, and finished work comes back to your branch as a merge.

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
| **Evidence only** (findings, reviews, research) | Reads the project folder in place. No checkout. |
| **Workspace changes** | A checkout under `<project>/.orchestra/workspaces`. The writing Tasks of one request share one checkout and one branch. Each Task commits only the paths it was given, so parallel Tasks never collide. |
| **Project output** | Delivers files, such as a report or an image, as a new **Output** revision. See [Output](#output). |

A Task that depends on another Task starts from that Task's committed result, so the next step sees the previous step's work.

An open Task keeps its checkout, so a retry picks up where the last attempt stopped. After a Task closes, Orchestra archives its unused checkout after 24 hours. Saved changes are preserved locally and restored if the checkout is needed again, and active work and pending reviews are never archived. **Settings → Limits → Keep unused Task checkouts** changes the delay; `0` turns automatic cleanup off.

## How changes come back

When a subagent submits a file-changing result:

1. **Orchestra checks the submission** against the Task: the same owner, the same attempt and an unchanged Task definition.
2. **Your project checks run**, if you set any in **Settings → Checks**, such as tests, lint or a build. You choose whether a failing check holds up the merge.
3. **The change is merged into the project's branch.** If Git reports a conflict, the merge stops and the conflict is reported, so the owner can repair it.
4. **The Task closes**, unless it asked for review.

Pushing to a remote is a separate step that happens only when you ask for it. **Settings → Project GitHub** shows the local Git source and connects the project to GitHub.

## Output

Some work isn't source code: a report, an image or an exported file. A Task with **Project output** delivers those files as a revision of the project's **Output**, kept in the Orchestra data folder. Choosing which revision is the project's current Output is a separate decision. Find deliverables under **Artifacts → Deliverables**.

## Move a project to another computer

A **project file** (`.orchestra-project`) carries a whole project: its conversation, Tasks, plan, designs and history. It doesn't carry the code, which moves through Git.

1. **Export.** In **Recents**, select **Export** on the project's card. A project leaves only when nothing in it is running or open and its folder has no uncommitted changes; the panel says what to finish first. The receipt names the branch and commit to push to your Git remote.
2. **Import.** On the other computer, clone or pull the repository. Choose **File → Import… → Project file…**, or **Import a project file** in **Recents**, and pick the file. Read what changes when it arrives, select **Choose the code folder**, then **Import**. The project arrives paused, on its guided start's first step without work; resume it when you're ready.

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
