# Data and storage

Orchestra keeps its records in the **Orchestra data folder** and Task checkouts in a hidden **`.orchestra` folder inside each project**. If you select an external memory provider, notes saved there stay with that provider.

## The Orchestra data folder

The data folder is `%USERPROFILE%\.orchestra`. It sits outside `AppData`, so the installed app and your own tools, such as Explorer, editors and terminals, see the same files.

```text
%USERPROFILE%\.orchestra\
├── orchestra.db              Event store and projections: every project's history
├── limits.json               Your file-based limits (optional; see Limits)
├── logs\                     Content-free diagnostic logs
├── project-inputs\           Files you attached to messages, per project
├── project-reports\          Reports agents delivered, per project
├── project-evidence\         Check results and evidence, per project
├── workspaces\autonomous\    Agent workspaces and project-output revisions
├── project-output\           Output revisions for projects without an execution workspace
├── project-git\              Managed Git records and shared checkout recovery archives
├── generated-chat-images\    Images generated for chat, per project
├── design-images\            Pictures used in designs
├── project-archives\         Archived project data
├── rendezvous.json           How the app and the orchestra command find the running service
└── *.json                    Keys and locks used to sign and fence local records
```

Per-project folders are named by a hash of the project's ID, so a folder name never reveals a project name.

## Inside each project

```text
<your project>\
└── .orchestra\               Excluded from Git automatically
    ├── workspaces\@<key>\repository\   A request's Task checkout
    └── checks\repository\              Where project checks run
```

Orchestra adds `.orchestra` to the repository's `.git/info/exclude` file, a local ignore list that isn't committed, so the folder never shows up as an untracked change. See [Workspaces and Git](../concepts/workspaces-and-git.md).

## What stays in the app

A few things exist only while the app is open. Orchestra doesn't write them to the data folder or to a project file:

- **Unsent drafts.** Each project keeps its own unsent message, its mentions and the Task it replies to while you switch views and projects, for this session.
- **Annotate pictures.** A captured Preview picture stays in the app until you send it, when it's kept like any other attachment. Closing the review discards it.

### Line notes

Notes you add to a review stay with the original project, access scope and file version or Task submission. The app keeps an encrypted recovery copy in its local WebView profile for 30 days after the last edit. The non-exportable encryption key lives in that profile too. Anyone with access to the running profile may be able to read the notes. The cache stores no selected source text and never sends notes automatically.

The app clears the saved notes when you send the review, remove its last note, or lose access while the project is open. Opening the cache removes expired copies. Recovery holds up to 128 reviews of up to 128 KiB each. If recovery is unavailable, the app warns you to copy your notes before closing it. Text still in the **Add note** editor is unsaved.

## Credentials

Provider keys, MCP credentials and other secrets are stored in **Windows Credential Manager**, never in the data folder or in project files. You enter them in a native Windows prompt, and the app window never sees them. Manage each one in the Settings tab where you added it, for example **Replace key** or **Remove** under **Agents**, or **Remove key** under **Phone access**.

## Logs and diagnostics

Logs in `logs\` are **content-free**: they record identifiers, outcomes and timings, never prompts, code, credentials, paths, URLs or model output. When something goes wrong, **Settings → Data & support** can save a support bundle of these records around one diagnostic ID. It's saved on your computer and leaves it only if you share it. See [Settings](settings.md#data--support) and [Troubleshooting](../troubleshooting.md#collect-diagnostics).

**Timing and helpers** can still show a Task's measurements after busy service logs rotate. Orchestra keeps a compact copy of timing events under `logs\task-timing`, using up to 2 MiB of the existing service log budget by default. Both copies expire under the same retention policy. The view combines them on demand and counts each measurement once. If storage is unavailable, work continues and measurements may be incomplete.

When checkout cleanup has to wait, the diagnostic includes the reason and a short fingerprint for the affected workspace. An unreadable directory, a timeout and an active checkout each have a distinct reason. Orchestra keeps the checkout whenever it cannot confirm that removal is safe.

## Project storage

Open **Settings → Data & support** in the project and select **Measure storage**. Measuring runs only when requested. You can stop it or leave Settings while work continues.

- **Task checkouts and checks** counts working copies managed under the project's `.orchestra` folder.
- **Inputs and generated files** counts attachments, generated chat images, design renderings, reports, evidence and Task Output revisions.
- **Managed Git data** counts the project's private repository and its records.

The total estimates file sizes, excluding the project's own source, the shared database and recovery archives. A link, inaccessible folder or file that disappeared during measurement can cause a **Partial** reading. Compression and hard links can reduce actual space used on disk.

**Recovery archives** shows this project's saved checkout sizes before compression. Use **Measure shared archive store** for the compressed files and metadata across all projects. Projects can share the same stored bytes, so those figures do not add to the project total.

Select **Queue safe cleanup** for one background pass over old, unused checkouts in the current project. The worker checks active work, outstanding references and file use before removing a copy. It keeps the checkout when it cannot check, and verifies a restorable archive before removal. A queued pass might find nothing eligible. Measure again later to check the result. See [Limits](limits.md) to change how long closed checkouts stay on disk.

## Backups

**Settings → Data & support → Create project backup…** saves a portable `.orchestra-project` file. Let open Tasks and agent turns finish first. Commit your source changes and keep a separate Git copy with the branch and commit shown after export. The backup contains the project's history, Tasks, plan, designs, saved workflows, release notes, recorded usage, inputs, generated chat images, reports, evidence and delivered files. It excludes source code, live checkouts and credentials. Treat it as private project data.

To recover the project on an installation where it is absent, choose **Restore project backup…** in the same Settings panel, even with no project open. Review the preview and select a clean Git clone containing the recorded branch and commit. Choose **Import** to confirm. The project opens paused. Reconnect providers and review disabled checks before resuming. The import cannot overwrite a registered project or reuse another project's folder. See [Moving a project](../concepts/workspaces-and-git.md).

Orchestra also saves a copy of its database before an update changes it and puts that copy back if the update fails. For an offline copy of all local data, quit Orchestra with **Quit Orchestra** from the tray, then copy the whole data folder. Keep separate backups of your project folders.

## What leaves your computer

Orchestra sends data only to the services you connect. See [Security model](../architecture/security-model.md#what-leaves-your-computer) for the full table.

## Removing Orchestra's data

1. Quit Orchestra with **Quit Orchestra** from the tray. Closing the window only hides it.
2. Delete `%USERPROFILE%\.orchestra` to remove every project's history, logs and settings.
3. Delete the `.orchestra` folder inside a project to remove its Task checkouts.
4. Remove Orchestra's entries from Windows Credential Manager. Their names start with `Orchestra/`.
