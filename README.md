# Orchestra

Orchestra is a Windows desktop app for building software with a team of AI coding agents. Open a project folder and describe the result you want in chat. The **project lead** is the agent you talk to. It can answer a question directly or assign work to a **subagent** with a model you’ve chosen. Chat, changes and test reports stay together, so you can see what happened after you asked.

[Walk through your first project](docs/FIRST_PROJECT.md) · [Explore the features](docs/FEATURES.md) · [See how Orchestra works](docs/ARCHITECTURE.md)

## From a request to a result

Suppose people can save a task with a blank title in your app. Ask the lead to fix it and add a regression test. In **View → Work**, you can see who owns the Task and open its result. In **Code**, you can inspect the changed files. If the fix rejects empty titles but still accepts spaces, tell the lead what you observed and ask it to correct the behavior before you publish.

For larger projects, use **Mind map** to explore the idea, **Design** to try screen layouts, and **Plan** to agree on the work. Once the team has built a supported web app, open **Preview** to try it. If the deliverable is a report, open it from **Artifacts → Deliverables**.

## Run Orchestra on Windows

This repository distributes source. On x64 Windows, install Git, Node.js and npm, Rust, Visual Studio C++ Build Tools and WebView2. Check the required versions and components in the [development guide](DEVELOPMENT.md).

Then run these commands in PowerShell.

```powershell
git clone https://github.com/nkgoli/Orchestra-public.git
cd Orchestra-public
npm.cmd run dev:refresh
```

The first build downloads dependencies, builds the app and its local service, and opens **Orchestra Development**. Choose **Open folder…** for an existing project or **New project** to start fresh. In **Edit → Team setup**, choose **Connect** under **Project lead** and select a provider and model. You can start with the lead alone. [First project walkthrough](docs/FIRST_PROJECT.md)

### If you have a signed Windows release

Follow the `Install-Windows.md` included with the release. If you already have `Orchestra.appinstaller`, open Windows PowerShell in its folder and run this command.

```powershell
Add-AppxPackage -AppInstallerFile -Path .\Orchestra.appinstaller
```

Open **Orchestra** from Start. Windows checks the release feed for updates.

## Data and connections

Orchestra stores project history and managed checkouts on your computer. When you connect a model provider or an external tool, it can receive the context needed for its work. You choose which provider each agent uses. [Architecture and storage](docs/ARCHITECTURE.md)

- **Connect tools** to give agents browser testing, code navigation or access to an external service. [MCP setup](docs/MCP.md)
- **Use chat from a phone** by pairing a browser with a project on your running Windows computer. [Phone access setup](docs/REMOTE_CHAT.md)

## Licensing

The project owner is still choosing a license for Orchestra’s own code. Third-party tools, themes and design templates retain their licenses. Their notices are included alongside the respective components.
