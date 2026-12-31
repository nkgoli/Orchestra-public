# Install Orchestra

Orchestra runs on **x64 Windows 11**, or **x64 Windows 10 version 2004** or later. It needs the Microsoft Edge WebView2 Runtime, which Windows 11 includes.

- **[Install the Windows portable ZIP](#install-the-windows-portable-zip)** for the precompiled app.
- [Build from source with one command](#install-with-one-command), or [build by hand](#build-from-source-by-hand).
- [Install a signed release](#install-a-signed-release) if you have an Orchestra App Installer feed.

You then need [at least one agent](#install-an-agent) for the team to use.

## Install the Windows portable ZIP

Open 64-bit PowerShell as your usual Windows user and run:

```powershell
irm https://raw.githubusercontent.com/nkgoli/Orchestra-public/main/scripts/install-portable.ps1 | iex
```

Setup checks the latest release, verifies its SHA-256 and extracts it to a version folder under `%LOCALAPPDATA%\OrchestraPortable`. It uses WinGet to install Git, WebView2 or the Visual C++ x64 Redistributable if missing. Windows may ask for permission. The unsigned preview includes the desktop, local service and agent packs.

If you prefer to download the file yourself, save the [portable ZIP](https://github.com/nkgoli/Orchestra-public/releases/latest/download/Orchestra-windows-x64.zip), then run the same command from your downloads folder. Setup reuses a matching ZIP. Open **Orchestra Portable** from Start. The app identifies itself as **Orchestra Development**.

## Install with one command

To compile the app locally, open PowerShell from Start and run:

```powershell
irm https://raw.githubusercontent.com/nkgoli/Orchestra-public/main/install.ps1 | iex
```

The command:

1. Installs only the build tools you're missing: Git, Rust, the Visual Studio C++ build tools and WebView2. They come from WinGet, and running the command accepts their license terms. Windows may ask for permission.
2. Downloads Orchestra to `%USERPROFILE%\Orchestra-public`.
3. Builds the app and its local service, and downloads the agent tools, including OpenCode.
4. Starts the service, opens **Orchestra Development** and adds it to Start.

The C++ build tools are a large download and the first build takes a while. If a step fails, fix what the message says and run the same command again. It continues with whatever is left.

If you don't have a suitable Node.js 22, the build uses its own copy and leaves yours alone. Orchestra doesn't install agents such as Claude Code or Codex. See [Install an agent](#install-an-agent).

To see what would be installed without changing anything, or to choose another folder:

```powershell
$installer = irm https://raw.githubusercontent.com/nkgoli/Orchestra-public/main/install.ps1
& ([scriptblock]::Create($installer)) -PlanOnly
& ([scriptblock]::Create($installer)) -SourceDirectory C:\Code\Orchestra
```

## Install a signed release

A release includes `Install-Windows.md`; follow it. If you already have `Orchestra.appinstaller`, open Windows PowerShell in its folder and run:

```powershell
Add-AppxPackage -AppInstallerFile -Path .\Orchestra.appinstaller
```

Open **Orchestra** from Start. Windows checks the release feed for updates.

## Build from source by hand

1. Install the prerequisites:

   | Component | What to install |
   | --- | --- |
   | Git | Git for Windows, with `git` on your PATH |
   | Node.js and npm | Node.js 22.19.0, the version in [`.nvmrc`](../../.nvmrc), with its bundled npm |
   | Rust | Rustup with the `x86_64-pc-windows-msvc` host. Rustup picks Rust 1.88 from [`rust-toolchain.toml`](../../rust-toolchain.toml). |
   | C++ tools | Visual Studio Build Tools with **Desktop development with C++**, the MSVC x64/x86 build tools and a Windows SDK |
   | WebView | Microsoft Edge WebView2 Evergreen Runtime |

2. Open a **new** PowerShell window, so it sees the tools you installed, and run:

   ```powershell
   git clone https://github.com/nkgoli/Orchestra-public.git
   cd Orchestra-public
   npm.cmd run dev:refresh
   ```

   The command installs the locked JavaScript dependencies, prepares the agent tools, builds the Windows app and starts the local service. The first build needs an internet connection and takes a while.

3. **Orchestra Development** opens. That's the development build of Orchestra; it works the same way.

To rebuild after pulling changes, run `npm.cmd run dev:refresh` again from a PowerShell window outside Orchestra. It closes the app, rebuilds what changed and checks that the new service is ready. It won't rebuild while Orchestra has active work, so let the Tasks finish or pause the project first.

> [!NOTE]
> Closing the window with **X** hides Orchestra in the tray; agents keep working. Use **Quit Orchestra** from the tray icon to exit.

See [Development setup](../../DEVELOPMENT.md) for tests and other build commands.

## Get the agent tools ready

The agent tools are the agent adapters, OpenCode, the bundled tool servers and their browser. They come as packs. A source build prepares them for you. If **Settings → General** says the agent tools aren't installed yet, select **Install agent tools**, or **Use downloaded packs…** to install packs you've already downloaded.

## Install an agent

The Agent needs a model, and so does each subagent profile. Use any of these:

| To use | You need |
| --- | --- |
| Claude Code | Claude Code installed on this computer and signed in |
| Codex | Codex installed on this computer and signed in |
| GitHub Copilot | The GitHub Copilot CLI installed and signed in with `copilot login` |
| Muse Code | Muse installed and signed in |
| A local model | [Ollama](https://ollama.com) running on this computer or your network, with a model pulled |
| A hosted model | An API key for OpenRouter, NVIDIA or any OpenAI-compatible API |

Orchestra uses the Claude Code and Codex installations it finds on this computer. It doesn't install agents for you, and it never substitutes one for another. To connect them, see [Team and models](../guides/team-and-models.md#connect-a-provider).

## Check that it works

For the portable build, open **Settings → General** to see the agent tools status. For a source build, you can also check from the repository folder while Orchestra is running:

```powershell
npm.cmd run orchestra -- status
```

It prints the current project's state. Exit code `3` means Orchestra isn't running. See [Command line](../reference/cli.md).

## Update and uninstall

- **Portable update.** Choose **Update Orchestra Portable** from Start or rerun PowerShell setup. Setup checks GitHub each time and skips downloading an installed version. If another Orchestra instance is running, finish your work and restart Windows before opening the updated app.
- **Portable uninstall.** Quit the portable app from the tray, then choose **Uninstall Orchestra Portable** from Start. This works offline, stops the portable service once its work is finished, and removes the portable versions and shortcuts. Shared agent tools, settings and projects stay in `%USERPROFILE%\.orchestra`.
- **Signed release.** Windows checks the release feed for updates. To uninstall, remove **Orchestra** in Windows **Settings → Apps → Installed apps**.
- **One command.** Run the install command again. It updates a clean `main` checkout. If you've edited the source or switched branch, it builds what's there.
- **Source build.** Run `git pull`, then `npm.cmd run dev:refresh`.

To remove a source build, quit Orchestra from the tray, then delete the source folder and the **Orchestra Development** entry in Start. The build tools stay installed. Remove any you don't need in Windows **Settings → Apps → Installed apps**.

Uninstalling leaves your data folder, `%USERPROFILE%\.orchestra`, in place. To remove it as well, see [Removing Orchestra's data](../reference/data-and-storage.md#removing-orchestras-data).

## Next

[Your first project](first-project.md): connect the Agent and ask for one change.
