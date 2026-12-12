# Project overview

Select the project name at the top of the workspace or choose **View → Project overview**. Opening the overview leaves paused work paused.

## Health

Start here when a Task seems stuck. **Running** and **Queued** reflect actual worker activity. A Task can remain in progress while a worker waits or a result goes through review. Open the Task to see its last update. The view flags blocked work and shows failed checks or merge problems on the latest visible submission for each Task. **Needs you** opens decisions in their original context.

- **Team setup** takes you to the profiles behind the agent statuses.
- **Usage** opens the usage dashboard. **Manage budget** sets a shared [project budget](../reference/limits.md#project-budget). Limits apply before new turns and depend on provider reports. Running turns can finish after a limit is reached.
- **View storage** opens the measurement controls. Start a measurement to inspect managed files. **Backup & restore** opens [Data & support](../reference/data-and-storage.md#backups). Keep a separate Git copy of the code.

The dashboard uses the current project view. Older submissions can fall outside that view. The decisions and budget refresh while Health is visible. Storage scans run only on request.

## Knowledge and execution planning

Choose **Knowledge & planning**. Knowledge shows architecture, decisions, conventions and known issues alongside their sources. Check the standing of a note before treating it as a requirement. **Refresh** reads current saved records.

Open **Execution plan** to see which Tasks are active, could run together, must wait, or need a closer look. Select a Task for details. The advice accounts for dependencies, declared files and available capacity. The Agent receives a compact version to help it plan. Suggestions neither assign an owner nor start work. See [how the Agent uses knowledge](../architecture/agent-runtime.md#knowledge-and-execution-planning).

## Save a workflow

1. Type instructions in Project Chat. Leave out credentials and details unique to this run.
2. Select **Saved workflows** beside the attachment button, then **Save current draft as workflow**. You can also start from **New workflow** or customize an example in **Workflows**.
3. Give it a name, review the instructions and select **Save workflow**.
4. For the next run, select **Use in Chat** or **Append to draft**. Add the target files or other details, review the message and select **Send**.

Saving keeps only the text. Attachments, selected recipients and approvals do not become part of a reusable workflow. Inserting text preserves existing draft text and mentions. A direct Task reply stays separate.

## Track a release

Use **Releases** to search by Task, branch, commit or deployment. Select **Review changes** to inspect the candidate. The first three stages use the submitted revision, recorded project checks and local Git integration. A reversal is visible on the original result.

For external steps, select **Record evidence**. Confirm the full release commit, which can differ from the submitted commit after a merge. Enter a push receipt, a deployment ID or both. Add a production check only after identifying its deployment. Changing the release commit clears the previous fields in the editor. Select **Save evidence** when ready.

**Recorded by you** identifies a manual report. Orchestra does not contact the host, publish changes or infer production success from a merge. If a deployment changes, update the evidence for the new revision.

Workflows and release notes are versioned in project history and travel with a project backup. Removing an entry removes it from the current list. Keep secrets out of both.
