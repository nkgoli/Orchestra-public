# Development setup

## Windows prerequisites

Use x64 Windows 11 or x64 Windows 10 version 2004 or later. To install everything below and build in one step, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1` from your clone. It builds the checkout as it is. Add `-PlanOnly` to see what it would install. See [Install with one command](docs/get-started/install.md#install-with-one-command).

To set up by hand, install the following before running the desktop build.

| Component | What to install |
| --- | --- |
| Git | Git for Windows, with `git` on your PATH |
| Node.js and npm | The [.nvmrc](.nvmrc) version, 22.19.0, with its bundled npm |
| Rust | Rustup with the `x86_64-pc-windows-msvc` host. Rustup selects Rust 1.88 and the listed components from [rust-toolchain.toml](rust-toolchain.toml). |
| C++ tools | Visual Studio Build Tools with **Desktop development with C++**, MSVC x64/x86 build tools and a Windows SDK with SignTool |
| WebView | Microsoft Edge WebView2 Evergreen Runtime |

When Node.js is signed, the build uses the Windows SDK’s SignTool to remove the original signature from a temporary copy before embedding the Orchestra service. The installed Node.js executable stays unchanged. If the SDK is in a custom location, set `ORCHESTRA_SIGNTOOL_PATH` to the full path of `signtool.exe`.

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
npm.cmd run verify              # also runs strict Clippy, builds and tests
```

See [Contributing](CONTRIBUTING.md) for the repository layout and the rules of the codebase, and the [architecture overview](docs/architecture/overview.md) for how the parts fit together.

Settings that use the Windows credential store and integrations that control native windows need the desktop build for an end-to-end check. Use generated test data in fixtures. Enter provider secrets through the app’s secure prompt.

## Check One shot delivery

The quick gates exercise the evidence grader with local fixtures. To test real handoffs, use a Windows Development installation with the current runtime pack and a signed-in provider. Build the service first. Live runs consume provider credits, can download tools and do real work in fresh local projects. A separate service uses a temporary data directory under `service/.live-evidence`. The benchmark leaves those projects there for investigation. It does not send the contents of existing projects to the provider.

```powershell
npm.cmd run build --workspace @orchestra/service
$env:LIVE_PROVIDER_TESTS = "1"
try {
  npm.cmd run benchmark:harness -- --live --provider codex --cases quiz,dog,aquarium,koi
} finally {
  Remove-Item Env:LIVE_PROVIDER_TESTS
}
```

Each case starts with one brief. The runner waits for the current project to settle before sending another brief. It never answers questions or changes approval settings. It requests software rendering where supported. A case has a 40-minute observation budget plus up to 20 minutes for recorded permission waits. Overlapping waits count once. The runner also stops above 48 dispatches. If work is still active when the budget expires, the runner stops the test service and exits. Run the remaining cases separately.

Inspect the per-case JSON for time to first Task, first delivery, elapsed time and missing evidence. The timing breakdown sums provider turns, including waits for permission. Concurrent turns can overlap. Quiet time means no observed activity. `delivery-verified` requires a settled plan, passing checks and a tested page whose bytes match the saved delivery. A Blender case also needs a service-recorded 3D receipt and verified editable source. These checks cannot establish that the experience works as intended. Play through the quiz, collect all three treats and restart, toggle the tank light and feed the koi. Record interaction results separately.

To check a sample from an existing project without starting a provider turn, leave the desktop service running and use its local CLI through the replay script.

```powershell
node app/src-tauri/scripts/replay-harness-history.mjs --read-only --project "Example project"
```

Replay builds a synthetic phase claim from each sampled Task and checks that removing evidence invalidates it. It never submits a phase or changes the project.

## Measure Task and Manager performance

Use the same saved project for both builds. To keep a baseline before making changes, compile the service into a separate, ignored directory. Use only trusted local builds.

```powershell
.\node_modules\.bin\tsc.cmd --project service/tsconfig.json --outDir service/.live-evidence/continuity-before --declaration false --declarationMap false --sourceMap false
```

After changing the code, build the service and supply a local project ID. Replace the placeholder before running.

```powershell
npm.cmd run build -w @orchestra/service
$project = '<project-id>'
npm.cmd run benchmark:continuity -- --database "$HOME\.orchestra\orchestra.db" --project $project --baseline service/.live-evidence/continuity-before
npm.cmd run benchmark:continuity -- --logs "$HOME\.orchestra\logs" --project $project
```

The database replay opens SQLite read-only and pins both builds to the same project position. It runs two warmups, then alternates build order for 20 measured rounds. Use `--position` to repeat a particular snapshot and `--rounds` for 1 to 100 samples. Omit `--baseline` for one build. The comparison stops if the Task list pages, Task memory, selected search records or linked handoff IDs differ.

The replay measures the warm active Task list, observed Task memory and a Manager overview compiled from prepared state. It uses a fixed team and status question with saved Tasks, commands, plan and design data. Brief sizes count serialized bytes for linked Tasks and refreshed follow-ups. They exclude provider framing. The replay never invokes a model, scans a checkout or starts work.

Use the separate log summary to check actual assignment and first activity times. Filter a build window with `--since` and an ISO timestamp. Only matching project, Task and attempt IDs contribute to the combined measurement. The report reads regular logs and compact timing history, counting the same diagnostic once. In older logs, repeated first-activity events on one attempt share a delivery clock. Only the earliest one counts toward startup, and `repeatedActivitySignals` shows how many were excluded. New builds measure resumed turns separately in `resumeToActivityMs`, from execution dispatch to the first runtime activity. A missing pair may mean that the logs rotated. Workspace steps may be nested, so avoid adding them together. Both modes print aggregate measurements and omit project content.

### Compare project activation

Use the saved service build and project ID above to replay the startup reads for a project with a configured Manager.

```powershell
npm.cmd run benchmark:activation -- --database "$HOME\.orchestra\orchestra.db" --project $project --baseline service/.live-evidence/continuity-before --rounds 3
```

Each round creates fresh readers for both builds and alternates which runs first. The benchmark pins one project position, opens the database read-only and stops on a difference in the compared results. Pass `--position` to repeat that snapshot. The settlement step covers only groups whose work items are all closed. The report counts excluded groups and measures subsequent history loading separately.

`totalMs` sums the measured reads, projections and closed-group settlement. It excludes application launch, rendering, agent execution and model requests. The operating system may cache disk reads between rounds.

For a live start, inspect the stage counters on `PROJECT_STARTUP_RECONCILIATION_COMPLETED` and `PROJECT_ACTIVATION_ATTENTION_RELEASED`. The latter includes time spent waiting for recovery, so the durations can overlap. Follow a Task attempt through `TASK_WORKSPACE_PREPARATION_STAGE` and `PERSISTENT_BACKEND_START_FINISHED` to distinguish receipt checks, context preparation, bridge setup and provider session startup. A reused session may have no new preparation timings.

### Measure chat while updates arrive

With the local browser pack prepared, run `npm.cmd run benchmark:chat`. This builds the chat interface in memory and runs it in an offline Chromium session with 200 generated messages. It never opens the desktop or connects to a project. The benchmark alternates typing alone and typing with a transcript refresh. After two warmups it reports 60 samples of each, then checks a 40-key burst for lost input.

Compare medians and 95th percentiles on the same machine. The commit time measures input through the updated transcript reaching the page. The frame estimate includes the wait for the browser’s next animation frame and timer. It cannot measure when pixels reach the display.

### Measure parallel checks and turn waits

Use the saved build above as the serial baseline. Set `$repo` to a local repository. The benchmark pins its current commit, runs three fixed read-only Git inspections in both builds, alternates the order for ten pairs and checks the full output hashes. It measures the check runner and Git processes. It excludes checkout creation, the native command wrapper, project builds and model calls.

```powershell
npm.cmd run benchmark:checks -- --baseline service/.live-evidence/continuity-before --repo $repo
npm.cmd run timing:turns -- "$HOME\.orchestra\logs" $project
```

The turn report reads new `ACP_TURN_TIMING` records. An optional final ISO timestamp filters older samples. Permission windows take precedence over open tools. Streaming time is an estimate from consecutive observations of the same stream at most two seconds apart. Quiet time includes unreported model work and gaps without observations. Concurrent turns add agent time, which can exceed wall time. A missing sample from an earlier build gives no timing information.

The continuity replay also measures how many settled Task versions and submission IDs reach the Manager directly. It resolves missing IDs against the captured records to estimate follow-up reads. This measures local work for that query, independent of which calls an actual Manager might choose.

### Compare a Task with a direct CLI run

Build the service first. Each run creates its own disposable local Git repository. These commands leave saved projects and provider accounts alone.

```powershell
npm.cmd run build -w @orchestra/service
npm.cmd run benchmark:outcomes -- --rounds 3
npm.cmd run benchmark:outcomes -- --checkouts --files 512 --rounds 3
npm.cmd run benchmark:outcomes -- --checkouts --files 512 --rounds 3 --build service/.live-evidence/continuity-before
```

The first command after the build alternates the order of a direct Node CLI and a delegated Task. Each starts from the same commit, repairs one value, verifies the edit and commits it. Orchestra uses a temporary service, a scripted Manager and a fixed worker. The benchmark waits for a submission receipt, Task closure and integration. Both runs must produce the same Git tree and leave the working files clean. The JSON summary counts failures separately and reports median time for successful runs. Any failed run gives a nonzero exit code.

For real OpenCode process and tool overhead, use the executable from the prepared Windows development bundle. Both paths use the same local scripted model and one native edit. The direct path uses OpenCode CLI and the Task uses OpenCode through ACPX. This excludes live model latency, Manager reasoning and network variability.

```powershell
$cli = 'app/src-tauri/resources/agent-runtime/node_modules/@opencode/cli-windows-x64/bin/opencode.exe'
npm.cmd run benchmark:outcomes -- --opencode $cli --rounds 3
```

Compare `elapsedMs` from direct execution or delegation through final verification. Milestones on this clock include `firstResultMs` for the first verified edit, `committedMs`, and for Orchestra, `receiptMs` and `closedMs`. The latter is when the benchmark observes a closed Task. Subtract milestones to estimate intervals. Checkout and worker durations overlap those milestones. Fixture setup, project activation and shutdown are outside the comparison and included in `includingSetupAndCloseMs`.

The `--checkouts` runs measure a fresh checkout, a second writer joining the request, and resuming a saved attempt. They verify that the uncommitted edit survives and stays out of the original folder. Use the same `--files` count for each build. Each extra file has its own directory under a shared prefix.

## Rebuild and reopen

From a PowerShell window outside Orchestra, run `npm.cmd run dev:refresh` again. The command closes the development app, refreshes changed inputs and verifies that the rebuilt service is ready. Closing the window with **X** hides the app in the tray. Use **Quit Orchestra** to exit it.

The default local data folder is `%USERPROFILE%\.orchestra`. It contains settings, project records, logs and managed checkouts. The build output is under this checkout’s `target` folder.

With the app running, you can also inspect the current project from this checkout:

```powershell
npm.cmd run orchestra -- status
npm.cmd run orchestra -- tasks
```

See [Command line](docs/reference/cli.md) for every command, and [Troubleshooting](docs/troubleshooting.md#building-from-source) if a rebuild refuses to start.
