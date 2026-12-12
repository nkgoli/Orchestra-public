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
├── project-output\           Output revisions delivered by Tasks, per project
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
- **Line notes.** Notes you haven't sent stay in the open project window. Send or copy them before you switch projects or close Orchestra.
- **Annotate pictures.** A captured Preview picture stays in the app until you send it, when it's kept like any other attachment. Closing the review discards it.

## Credentials

Provider keys, MCP credentials and other secrets are stored in **Windows Credential Manager**, never in the data folder or in project files. You enter them in a native Windows prompt, and the app window never sees them. Manage each one in the Settings tab where you added it, for example **Replace key** or **Remove** under **Agents**, or **Remove key** under **Phone access**.

## Logs and diagnostics

Logs in `logs\` are **content-free**: they record identifiers, outcomes and timings, never prompts, code, credentials, paths, URLs or model output. When something goes wrong, **Settings → Data & support** can save a support bundle of these records around one diagnostic ID. It's saved on your computer and leaves it only if you share it. See [Settings](settings.md#data--support) and [Troubleshooting](../troubleshooting.md#collect-diagnostics). A Task's **Timing and helpers** reads these records, so it shows only what the logs still hold.

## Backups

Orchestra saves a copy of its database before an update changes it, and puts the copy back if the update fails. You can't yet make or restore backups in **Settings → Data & support**.

To keep your own copy, quit Orchestra with **Quit Orchestra** from the tray, then copy the whole data folder. Project history lives in `orchestra.db` and the files beside it, so copy the folder rather than the single file. Back up your project folders as you normally would; Git holds their source.

## What leaves your computer

Orchestra sends data only to the services you connect. See [Security model](../architecture/security-model.md#what-leaves-your-computer) for the full table.

## Removing Orchestra's data

1. Quit Orchestra with **Quit Orchestra** from the tray. Closing the window only hides it.
2. Delete `%USERPROFILE%\.orchestra` to remove every project's history, logs and settings.
3. Delete the `.orchestra` folder inside a project to remove its Task checkouts.
4. Remove Orchestra's entries from Windows Credential Manager. Their names start with `Orchestra/`.
