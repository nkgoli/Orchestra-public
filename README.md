# Orchestra

Orchestra is a Windows desktop workspace for building projects with AI agents. You describe an outcome in chat, choose which agents can work on it, and review their changes, reports and previews in one place. Project history and working files stay on your computer. Models and tools you connect can receive the context they need for a task.

## Run Orchestra on Windows

This repository distributes source. To run the development build, use an x64 Windows machine with Git, Node.js and npm, Rust, Visual Studio C++ Build Tools, and WebView2. The [development guide](DEVELOPMENT.md) lists the versions and Windows components.

From PowerShell:

```powershell
git clone https://github.com/nkgoli/Orchestra-public.git
cd Orchestra-public
npm.cmd run dev:refresh
```

The command downloads dependencies, builds the desktop app and its local service, then opens **Orchestra Development**. Allow time for the first build. Later builds reuse downloaded tools.

## Install a signed Windows release

If you have a release download, its **Install-Windows.md** includes a PowerShell command with the update address. If you already downloaded **Orchestra.appinstaller**, open Windows PowerShell in its folder and run:

~~~powershell
Add-AppxPackage -AppInstallerFile -Path .\Orchestra.appinstaller
~~~

Open **Orchestra** from Start after installation. Windows checks the release feed for updates.

## Start your first project

1. Choose **New project** for a fresh workspace, or **Open folder…** to work with an existing folder.
2. Open **Edit → Team setup**. Under **Project lead**, select **Connect** and choose the provider and model you want to use.
3. Return to the workspace and describe the first outcome in **Chat**. Add subagent profiles in **Team setup** when you want the lead to delegate work.

## Explore

- [Development setup](DEVELOPMENT.md) covers prerequisites, testing and rebuilding.
- [Architecture](docs/ARCHITECTURE.md) explains how a message becomes a task and where work is saved.
- [Connect tools](docs/MCP.md) explains bundled tools, OAuth and API-key connections.
- [Phone access](docs/REMOTE_CHAT.md) explains how to pair a browser with your local project chat.

## Licensing

The project owner is still choosing a license for Orchestra's own code. Third-party tools, themes and design templates retain their licenses. Their notices are included alongside the respective components.
