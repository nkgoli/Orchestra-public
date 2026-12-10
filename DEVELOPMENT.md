# Development setup

## Windows prerequisites

Use x64 Windows 11 or x64 Windows 10 version 2004 or later. Install the following before running the desktop build.

| Component | What to install |
| --- | --- |
| Git | Git for Windows, with `git` on your PATH |
| Node.js and npm | The [.nvmrc](.nvmrc) version, 22.19.0, with its bundled npm |
| Rust | Rustup with the `x86_64-pc-windows-msvc` host. Rustup selects Rust 1.88 and the listed components from [rust-toolchain.toml](rust-toolchain.toml). |
| C++ tools | Visual Studio Build Tools with **Desktop development with C++**, MSVC x64/x86 build tools and a Windows SDK |
| WebView | Microsoft Edge WebView2 Evergreen Runtime |

Use a new PowerShell window after installing the tools. Run the following from the repository root:

```powershell
git --version
node --version
npm.cmd --version
cargo --version
npm.cmd run dev:refresh
```

The refresh command installs the locked JavaScript dependencies, prepares the agent tools, builds the Windows executable and starts the local service. The first build needs internet access to fetch dependencies. If another Orchestra Development instance has active work, let the work finish or pause it in the app before rebuilding.

## Develop and test

For JavaScript or TypeScript development without opening the native app:

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run build --workspace @orchestra/app
npm.cmd test --workspace @orchestra/app
```

Build and test the service and runner separately:

```powershell
npm.cmd test --workspace @orchestra/service
cargo test -p orchestra-runner
```

Before you open a pull request, run the local gates. `verify` reports every gate instead of stopping at the first failure:

```powershell
npm.cmd run verify -- --quick   # checks and focused tests
npm.cmd run verify              # also builds and tests every workspace and the Rust crates
```

See [Contributing](CONTRIBUTING.md) for the repository layout and the rules of the codebase, and the [architecture overview](docs/architecture/overview.md) for how the parts fit together.

Settings that use the Windows credential store and integrations that control native windows need the desktop build for an end-to-end check. Use generated test data in fixtures. Enter provider secrets through the app’s secure prompt.

## Rebuild and reopen

From a PowerShell window outside Orchestra, run `npm.cmd run dev:refresh` again. The command closes the development app, refreshes changed inputs and verifies that the rebuilt service is ready. Closing the window with **X** hides the app in the tray. Use **Quit Orchestra** to exit it.

The default local data folder is `%USERPROFILE%\.orchestra`. It contains settings, project records, logs and managed checkouts. The build output is under this checkout’s `target` folder.

With the app running, you can also inspect the current project from this checkout:

```powershell
npm.cmd run orchestra -- status
npm.cmd run orchestra -- tasks
```

See [Command line](docs/reference/cli.md) for every command, and [Troubleshooting](docs/troubleshooting.md#building-from-source) if a rebuild refuses to start.
