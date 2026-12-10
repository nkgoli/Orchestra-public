# Install Orchestra

Orchestra runs on **x64 Windows 11**, or **x64 Windows 10 version 2004** or later. It needs the Microsoft Edge WebView2 Runtime, which Windows 11 includes.

There are two ways to get it:

- [Install a signed release](#install-a-signed-release), if you have one.
- [Build from source](#build-from-source) from this repository.

Either way, you then need [at least one agent](#install-an-agent) for the team to use.

## Install a signed release

A release includes `Install-Windows.md`; follow it. If you already have `Orchestra.appinstaller`, open Windows PowerShell in its folder and run:

```powershell
Add-AppxPackage -AppInstallerFile -Path .\Orchestra.appinstaller
```

Open **Orchestra** from Start. Windows checks the release feed for updates.

## Build from source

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

With Orchestra running, from the repository folder:

```powershell
npm.cmd run orchestra -- status
```

It prints the current project's state. Exit code `3` means Orchestra isn't running. See [Command line](../reference/cli.md).

## Update and uninstall

- **Signed release.** Windows checks the release feed for updates. To uninstall, remove **Orchestra** in Windows **Settings → Apps → Installed apps**.
- **Source build.** Run `git pull`, then `npm.cmd run dev:refresh`.

Uninstalling leaves your data folder, `%USERPROFILE%\.orchestra`, in place. To remove it as well, see [Removing Orchestra's data](../reference/data-and-storage.md#removing-orchestras-data).

## Next

[Your first project](first-project.md): connect the Agent and ask for one change.
