# Development setup

See the [improvement tracker](docs/IMPROVEMENTS.md) for the remaining acceptance checks. Run `npm run improvements` to print them and check the evidence links.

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

## Publish a Windows portable preview

Open [Publish Windows preview](https://github.com/nkgoli/Orchestra-public/actions/workflows/publish-windows-preview.yml), select **Run workflow**, choose **main**, and click **Run workflow**. Each run reserves a draft and increments the fourth component of the portable version. For example, `portable-v0.0.1.2` becomes `portable-v0.0.1.3`.

GitHub builds the unsigned x64 ZIP and tests a clean install, an upgrade using the previous release’s installed updater, desktop startup, and offline uninstall on a fresh Windows runner. After the tests pass, the workflow uploads those same files, verifies their SHA-256 digests on GitHub, and marks the release **Latest**. A failed run leaves the previous download live. Use **Re-run failed jobs** to retry its reserved version. If another release has since become Latest, start a new run to test that upgrade.

For a local build, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\build-portable.ps1 -Tag portable-v0.0.1.3` from a clean checkout with the Windows build prerequisites. The ZIP and PowerShell installer are written to `dist/portable/<tag>`.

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

## Inspect a run and reuse its verification steps

Open **Project overview → Reliability** and choose a Task. The project counts reflect loaded history. A recovered merge means that an earlier submission was blocked or failed checks and a newer integrated change for the same Task passed project checks. Reverted changes do not count as recoveries. The Task view loads timing, tokens and evidence on demand. Timings can overlap. A dash means the measurement is unavailable.

Reliability identifies the largest measured wait among tools, permissions and observable provider requests. Output and reasoning are estimates from consecutive stream events. For requests that pass through Orchestra’s inference proxy, provider time runs from sending the request until the first response bytes, excluding local pacing and overlapping tool or permission time. Unclassified time includes gaps in observation, especially when a CLI contacts a provider directly. Only explicit watchdog failures count as model, tool or compaction timeouts.

For equal-priority Tasks already authorized to start, Orchestra favors the longest remaining chain of dependent Tasks, then the most direct dependents. Each step counts equally. An estimate in steps is not a time forecast. Resumed turns retain precedence and human-directed work keeps its own admission rules.

Expand **Completion evidence** to distinguish a report by the owner from recorded evidence. Closed, successfully resolved Tasks with passing, version-matched evidence or successful integrated project checks can offer **Reuse these checks**. Inspect the proposed steps before choosing **Save verification skill**. Missing or failed required checks, quarantined evidence and reversed revisions prevent reuse.

The device stores only versioned identifiers for built-in instructions. It retains no project names, paths, screenshots, generated text or executable commands in the skill. Open **Project overview → Workflows** to add a skill to a draft, make a project-specific copy or forget the device entry. You can also add one to a new project's written brief. Inserting a skill never sends a message, approves work or changes project permissions. Forgetting the device entry leaves existing drafts and project copies intact.

## Check the execution tools

- [Check a provider and model](docs/reference/provider-checks.md) explains how to verify tool use, editing, session recovery and image input. The default check is offline. Live tests require an explicit provider and model and may use credits.
- After building the service and preparing the browser runtime, run `npm.cmd run check:visual-probe`. This uses offline fixtures with hardware acceleration disabled. It tests missing images, clipping, covered controls, motion and differences between comparable layouts. Browser Tasks that need these checks receive screenshot requirements. The assigned agent still inspects the actual design, exercises the interaction and repairs failures. For 3D reference work, use matching camera views and inspect the review sheet alongside the reported reference metrics.
- [Resource limits](docs/reference/limits.md) govern explicitly heavy local work across projects. A ready start with more direct dependents gets preference among starts of equal priority. Resumes retain their place ahead of new starts. The assignments and dependencies remain in force.
- `get_current_task_context` accepts a `recordId` with `section: "project"` for a selected memory record or `section: "handoff"` for one predecessor's work item ID. Large results still use `part` and `sectionHash`. Only records in the active Task packet are readable this way.

### Compare isolated implementations

For a local Git Task, use native helpers first where they can provide the required isolation. When they cannot, the owner can start a single `task_helpers` batch with `compare` set to a shared verification criterion. Use two or three independent `implement` jobs with the same exact writable files and read-only context, separate instructions, and no prerequisites between them. Standard permissions, provider selection and resource limits apply.

Collect by the same key. Each helper gets separate files. The comparison is ready only when every job returned an edit from matching inputs and the patches could be written to scratch. If a helper failed or the starting files differed, the result is inconclusive. Compare observations and inspect the patches. Verify the selected digest, check that the patch still applies, apply at most one candidate and run the required checks in the owner workspace. Orchestra never selects a winner or applies an alternative automatically.

Identical investigation jobs with the same profile, instructions, paths, context and prerequisites in one batch share one observation. The duplicate result identifies its source with `reusedFrom`. It provides no independent confirmation.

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

The live runner enables **Approve for me** in each new isolated benchmark project before sending its single brief. Eligible Task tool calls can proceed immediately. To measure first-use waits, append `--no-auto-approve`. Each report records the initial setting in `projectApproval`. The runner refuses an existing decision, never changes your desktop projects and never answers questions or grants separate approvals.

The runner waits for the current project to settle before sending another brief. On timeout it preserves the incomplete grade and collects timing and read counts emitted when the last turn exits. This does not extend the delivery deadline. It records the pre-shutdown usage snapshot and requests a stop for the isolated project’s active attempts before shutting down its test service. It requests software rendering where supported. A case has a 40-minute observation budget plus up to 20 minutes for recorded permission waits. Overlapping waits count once. The runner also stops above 48 dispatches. If work is still active when the budget expires, the runner stops the test service and exits. The batch also stops if the settled project reports an account limit, required sign-in or an initial tool refusal with no completed Manager call and no Task. Remaining cases are marked missing. Run the remaining cases separately once the cause is resolved.

On normal shutdown the service asks its idle runtimes to exit. After a crash, a runtime can shut itself down when its controller process is gone, the lease has expired and all work has drained. A slow controller or a missed heartbeat alone cannot end a turn. The benchmark checks the stopped records for its own runtimes before grading.

Each project writes a JSON report in its benchmark directory. `outcome` covers the delivery, `playtestProofs` counts pages with a service-observed response and `featureResults` records each behavior at 1040 and 390 CSS pixels. The offline grader uses the exact submitted revision after shutdown. When Git omits `output/`, it checks the same Task attempt's sealed Output and file digests. Ambiguous builds or unreadable files leave the interaction result inconclusive. A failed interaction fails the live command even when delivery verification passed. An unsupported or incomplete playthrough counts as pending.

The runner prints a repair result for each project when observation ends. At shutdown, `repair-summary.json` gives the totals across all requested projects. Its coverage list distinguishes acknowledged briefs, unconfirmed sends and projects that never started. Only acknowledged briefs count toward `started`. Missing observations stay separate from repair attempts. Use the individual project reports for `benchmark:compare`.

The `repairs` field counts unique Task attempts that received correction guidance. Multiple rejections of the same attempt count once. A correction requires the same owner and attempt, a matching accepted report, passing required checks and successful resolution. The rate divides confirmed corrections by all guided attempts. Reports show failures, interventions and unknown results separately. No recorded opportunity or no known outcome leaves the rate null. Older reports cannot establish the rate. If log rotation leaves a gap between observations, `coverageLost` is true and the rate stays null.

### Measure an unassisted run

The optional `--quiz-name` and `--fish-name` flags preserve short names used in earlier runs. They accept one alphanumeric name each. Reuse the same flags in both cohorts. An altered brief gets a different digest. Send no follow-up messages or answers.

The `efficiency` section separates the elapsed time before a Task entered the slot queue from time spent in the queue. The older `firstTaskMs` milestone includes polling delay. Compare `efficiency.start.toSlotMs` (any Task) with `efficiency.start.toImplementationMs` (the first implementation Task). Both start at the original brief. A design Task can start early, while a Manager who draws the design directly may start implementation sooner. Missing starts are null. Inventory and plan rejection counts cover the period before the first slot. Plan argument rejections occur before the Manager receives the call. The MCP summary counts completed tool calls at the transport once, with their cumulative duration, longest duration and number taking at least ten seconds. Durations can overlap. Compare them separately from total tool wait. The provider's token total includes reported cached reads. Missing usage stays null. Read counts cover successful reads with both input and output recorded by supported adapters. A repeat means the same operation, arguments and result within the recent history of a single turn. No arguments, results or fingerprints enter the report. A repeated read can be useful, and a fresh investigation can involve different calls.

Repeat serially with another signed-in provider by changing `--provider` to `claude`, `muse` or `copilot`. Allow the current runner to confirm shutdown before starting the next. Check provider availability, costs and disk headroom before a multi-run series. A cross-provider difference alone does not measure the effect of a code change.

Preview a series first. This example plans 24 independent projects without contacting any provider.

```powershell
npm.cmd run benchmark:series -- --provider codex --provider claude --rounds 3 --quiz-name EZTest --fish-name Kaede
```

To run the series, set `LIVE_PROVIDER_TESTS=1` and add `--live`. Each project has a separate service and one opening brief. Rounds alternate providers after each set of cases. By default, a failed case, interrupted runner or unconfirmed shutdown stops the series. Add `--collect` to retain a graded miss and attempt the next scheduled project after confirmed cleanup. A provider hold removes that provider from the rest of this series. The run still exits unsuccessfully. Missing shutdown receipts, an interrupted run or an unexpected fixture error always stop the series. Each result includes available milestone, tool, token and read measurements. The summary reports missing grades separately from inconclusive and unsupported interactions. Collect the individual JSON reports under `service/.live-evidence/benchmark-*` for the comparison below. Each live run can use model credits. To stop after the current project, create `service/.live-evidence/stop-after-current`. The next fixture checks for this file before loading a provider. Remove it before resuming.

To isolate startup delays, inspect `efficiency.manager` in each grade. The times are milliseconds from the opening brief to Manager dispatch and the first successful tool calls for the plan, map, design and delegation. These milestones can overlap or occur in different orders. A missing observation stays null. The turn count includes later Manager dispatches through settlement. Compare `efficiency.start.toSlotMs` for the first Task with `toImplementationMs` for the first implementation Task. A separate design Task can start much earlier than implementation. The older `firstTaskMs` measures when polling first saw a Task. `efficiency.start.designSaves` counts successful design writes and edits before the first Task slot. Compare `lastDesignMs` in the same section with the first design milestone to spot time spent on additional screens or corrections.

Read `efficiency.reads` as a count of comparable tool events. The historical total includes searches, status checks and image links. Use `files` for recognized file requests with returned text, `statusPolls` for repeated status checks and `imageViews` for repeated image paths. A new render can overwrite a path. A repeated file read requires the same request and returned result as the previous observation of that request within the turn. The runtime keeps only a bounded history of digests in memory. Complex shell commands and missing tool results can leave reads unobserved. Some shell file reads fall outside the historical total, so the categories cannot be summed. Old or mixed traces show missing detail as null. The offline comparison requires measured activity in each category to report savings.

### How to interpret the opening calls

For a fresh, independent One shot build, the Manager can save a new plan, map and design in parallel. Subsequent mutations wait for all three saves. The [Manager bridge](integrations/acp/managed-runtime/manager-commands.mjs) accepts `submitPlanning` on `delegate_work` for one private `projectOutput` implementation. It submits the Manager's own evidence first, then dispatches the authored assignment only after automatic advancement to its active target. Both commands retain separate receipts under a single deadline. Reconcile an unknown result by its request ID. A changed plan, Guided mode, an unresolved decision or a missing receipt prevents the handoff.

Compare the interval from the latest planning write to the first implementation slot as well as the shorter interval from the Phase 0 submission receipt. The latter excludes the time the model spends composing the assignment. Keep the original brief-to-slot measure for the user-visible wait.

Small design corrections can use `design_screen_edit` with the exact saved `expectedRevision`, changed `tokens` or per-screen replacements in `screens`. For bundled creative catalogs, `mcp_tools` may use local JSON Pointers within one response. Request `expanded: true` for inline fields. Measure transport bytes separately from provider token reports.

A corrected submission may reuse the last successful static playtest or image comparison only after rechecking the current binding and file bytes. An altered page, different attempt, changed comparison region, failed or incomplete observation, or server-backed playtest requires a new check. Compare browser launches only on equivalent corrections.

### Check design reuse and browser observations

The Manager can send literal HTML or SVG fragments in `design_write.htmlParts`. Reference each fragment by `{{part:id}}` in a screen or the shared scene. For repeated elements, put one `{{value}}` in the fragment and supply an ordered list of plain values. The service checks the expanded screens and stores normal independent revisions. Nested parts and unfilled slots fail validation. Implementation Tasks reading a complete design may receive a repeated span once as `sharedHtml`. Substitute it literally for `{{shared}}` or pass `expanded: true` to read the original markup.

A Manager can request one or two distinct screen IDs with `design_write` by including `screenshots: ["home", "detail"]` alongside `design`. Inspect the returned PNGs before handing off work. Each image belongs to the revision in the save receipt. A missing or oversized image leaves the confirmed write intact. Use `design_screenshot` for missing screens or `design_target` for a smaller capture. Repeating the write just to see an image can conflict with later edits.

The renderer can draw up to two static HTML screens at a time from one revision. Resource pressure, project images and interactive page checks keep rendering sequential. If a static worker exits without a response, the service can make one sequential attempt within the original deadline. An explicit refusal, a timeout or a size error ends that attempt.

After the service build and browser runtime preparation, run `npm.cmd run check:visual-probe` for offline browser checks. An authorized page-level `browser_evaluate` on bundled Playwright can use `() => orchestraCheck({"expected":["main","button.active"],"motions":[{"motion":"canvas","motionRegion":[0,0,100,50]}]})`. Supply JSON literals. One call checks up to 20 expected targets and 8 motion regions. Each motion result carries its own index and issues. Compare against the same viewport and verify actual interactions separately.

For asynchronous updates, set `expected` to selectors that identify the result and include `waitForMs` from 0 to 5000. The probe waits for all selectors to be visible together before measuring the page. It reports any missing targets when the shared budget expires. For text changes, navigation and network activity, wait on the corresponding observable result. The [headless delay](docs/reference/limits.md) allows work to start after a browser action. It cannot establish that the action finished.

Run `node scripts/test/design-render-timing.mjs` and `node scripts/test/managed-playwright-timing.mjs` separately after building the service, the design renderer and the agent runtime. These local checks use software rendering and generated pages without contacting a provider. The first compares ordered PNGs with sequential renders. The second compares delayed UI interactions in fresh authenticated sessions, with a separate network check. Use the reported distributions to compare runs on the same machine.

For offline replay, a passive root index can identify its immediate local destination when the two pages belong to the same verified submission. The destination needs its own checked bytes. The harness rejects ambiguous redirects and never transfers a playback result between pages.

### Compare saved benchmark results

Use matching projects, providers, brief digests and approval settings. Supply at least three distinct run IDs per group on each side. Each file can hold one report or an array. Repeat either flag for more files.

```powershell
npm.cmd run benchmark:compare -- --baseline earlier.json --candidate current.json
```

Each matching group has a separate `targets` result for the [improvement tracker](docs/IMPROVEMENTS.md). It checks medians for the first Task slot (under 15 seconds), elapsed delivery time (25% reduction), repeated file reads (50% reduction) and reported tokens (30% reduction). Each result requires the same number of runs on both sides, at least three per side, with every delivery and expected interaction verified. Missing measurements and zero denominators remain inconclusive. The regression exit code is independent of those targets. Use `efficiency.usage` to compare reported request counts, inputs, outputs and cache traffic separately. These counts do not measure charges.

The live harness records each browser operation category in `browserTimings`. Compare `queueMs.cumulative` with `executionMs.cumulative` and the count in `executionMs.over5s`. They include successful and failed calls. A call lasting exactly five seconds stays out of that count. Calls can overlap, so cumulative time can exceed wall time. Older reports may lack these fields.

For matched deliveries, `efficiency.design` reports the last design save before implementation, time after both initial plan and map saves, and the interval from design to implementation. The split requires implementation to occupy the first Task slot. Other activity can overlap those intervals. `efficiency.playwright` and `efficiency.devtools` separate request count, cumulative time, per-run median, p95, longest request and failures. Missing observations stay unknown. Only compare savings when both groups have at least three measured deliveries with complete coverage. Browser diagnostics include fixed operation categories without page content or arguments.

The comparison pools repair counts by guided attempt and shows how many runs lack repair observations. When both sides have repair opportunities, a verdict requires at least three observed runs and three guided attempts on each side with no unknown outcomes or missing runs. A drop of at least 10 percentage points in the repair rate then flags a regression. The report also compares median token counts, repeated reads and elapsed time after subtracting recorded permission waits, using only verified deliveries. The offline comparison flags a drop of at least 10 percentage points in completion or a feature's pass rate. It compares median times on verified deliveries. A slowdown must reach 20% and at least one second for permission or tool waits, or 12 seconds for first Task, first implementation or total elapsed time. When instrumented, the comparison gates foreground, background and unresolved time separately. This catches a background slowdown even if faster foreground work masks it. Partial or unreconciled profiles cannot count as zero waits. Missing observations stay visible. The command exits with 0 for stable results, 1 for a regression and 2 for invalid or insufficient evidence. Quick and full verification and the pull request workflow run `npm run check:harness-performance` without a provider account. Two warm-ups precede seven timed samples. The median ceilings are 8 ms for 96 tools, 65 ms for 1,152 tools and 60 ms for 32 requests sharing one retained command. The checks use production timing and command admission, with a fake child process. Missing operations fail even if the run finishes quickly. These limits cover local processing only.

For a pre-merge check with saved live measurements, set `ORCHESTRA_HARNESS_BASELINE` and `ORCHESTRA_HARNESS_CANDIDATE` to local paths containing the two arrays of grades. Either variable enables the check in both verification modes. Both reports must be present and the comparison must return stable. Keep private benchmark files outside source control. Neither mode launches a provider.

The `bottlenecks` field breaks down quiet time. A proxy can measure upstream provider waits. For a direct CLI, `firstActivityMs` measures the wait until the first observed activity. It can include work outside the provider. The two measurements cover separate turns and are already included in quiet time. `measuredProviderTurns` and `firstActivityTurns` show coverage. The remainder is unclassified. Timeout counts come from explicit failure records.

A local One shot implementation Task with projectOutput can inherit files from multiple completed Output Tasks linked as hard dependencies. Every contributing Task must be eligible. Orchestra verifies the seals and owner-cited file digests, preserves relative paths and checks asset eligibility again before execution and sealing. Identical files share a path. Conflicting bytes, casing or file and directory collisions require a decision. For inherited Blender exports the receiving Task can retain exact verified files. The service checks their original delivery, required 3D check and receipt, sealed revision, current permissions and the receiving workspace’s file digests. Integration checks still run, and an authoring assignment still needs its own reviewed export. Explicitly selected Output, existing work and retained retries take precedence. Project selection and asset approvals remain unchanged.

Saved project permissions apply only to matching calls. New requests still follow the configured approval wait. The runtime start timer also bounds native prompt acknowledgment once a prompt reaches the front of its queue. A finished tool error returns to the model silence timer. Repeated unchanged cycles of two or three status reads count toward the same stop as consecutive identical reads. Recovery checks outstanding work and receipts before allowing a continuation.

A local One shot Preview test with no checkout can use one direct dependency when no Output is selected. The test gets a read-only view only when every file in the sealed directory matches the authorized delivery. A changed selection or revoked grant stops verification. Browser checks may cite models, sound and video alongside screenshots. To register those media files, cite them in the relevant required creative check as well. For an unchanged 3D handoff, both owners must cite the original export paths and recipes in the submission and the `creative-3d` check.

For interactive browser deliveries, owner guidance includes the private replay widths. The default is 1040 CSS pixels, 390 for phone-only work and both for responsive work. User-requested sizes and devices still apply. A Task that checks a running Preview requires a ready generation. To test submitted files independently, bind the exact Task dependency to a read-only check.

The bundled browser can replay up to 24 MiB of digest-verified files in a disposable offline session. The generic check compares idle frames with a click or tap. For supported assignments, Orchestra tests the requested sequence before issuing a `playtest:v1:` receipt. Clear failures go back to the owner for correction on the same Task. The owner remains responsible for the full brief.

- The three-question arithmetic quiz checks answer feedback, scores from two different answer sequences and a clean retry.
- The puppy game checks movement toward tapped treats, finishing at three and resetting on replay.
- The aquarium checks swimming, a visible turtle with a loaded model and a measurable change in tank brightness in both directions.
- The pond checks the koi and school, food appearing at the tap and movement toward it. It uses numeric locations from `pondSnapshot()` when available. For supported rigged models without that hook, it matches the visible leader and instanced school to the submitted geometry and observes both active swim animations. The adapter checks rendered regions independently in both cases.

Small text-only trials can run desktop and phone checks together in independent browser contexts when recent memory, disk and GPU readings show enough capacity. With stale readings, heavy media or 3D simulations, both checks run serially. Run `node scripts/test/browser-trial-timing.mjs` after browser setup to compare the two schedules offline, including a broken mobile interaction.

For a matching isolated Node Task Preview that is already running, the service can snapshot small JSON responses for supported same-origin GET calls. It verifies the complete revision and session generation. The offline browser receives only the submitted files and captured data. The post-shutdown benchmark cannot retrieve live server data. Missing resources, unsupported scene structures, external browser providers and inconclusive measurements receive no automatic proof.

The visual review flags broken layouts, placeholder text and blank frames. It calls for a second look at sparse or flat scenes, low contrast, weak hierarchy and small controls. Blender reviews use the measured composition, lighting, surface and proportion scores. A reviewer can explain deliberate styling in the relevant visual-layout or creative-3d check. Correct defects and retest the affected views on the same Task.

A fileless native design check can cite the saved design name, revision and screen IDs. This works for Git Tasks and for project Output design Tasks submitted with `reportOnly: true`. The service binds the check to the authenticated writer's attempt and saved screen content. The benchmark reads that exact revision independently. A design receipt cannot replace the playable page or a browser interaction check.

Inspect the per-case JSON for time to first Task, first delivery, elapsed time and missing evidence. The timing breakdown sums provider turns, including waits for permission. Concurrent turns can overlap. Quiet time means no observed activity. `delivery-verified` requires a settled plan, passing checks and a tested page whose bytes match the saved delivery. A Blender case also needs a service-recorded 3D receipt and verified editable source. These checks cannot establish that the experience works as intended. Play through the quiz, collect all three treats and restart, toggle the tank light and feed the koi. Record interaction results separately.

To check a sample from an existing project without starting a provider turn, leave the desktop service running and use its local CLI through the replay script.

```powershell
node app/src-tauri/scripts/replay-harness-history.mjs --read-only --project "Example project"
```

Replay builds a synthetic phase claim from each sampled Task and checks that removing evidence invalidates it. It never submits a phase or changes the project.

### Read tool and agent timing

Run `node scripts/turn-timing.mjs "$HOME\.orchestra\logs" $project` for a local, aggregate report. A third argument can restrict the report to records since an ISO timestamp. The benchmark also saves timings in each private run grade. Work and Reliability use the same validation for Task records.

- **Time with tools open** (`toolWaitMs`) counts an interval once per turn, even with many tools running. Permission waits have priority. Keep this measure for historical comparisons.
- **Estimated foreground wait** counts time with at least one foreground call that reported completion. An explicit background flag identifies a background command. A shell call lasting at least 15 seconds also qualifies if two other calls started and finished in sequence during it. Concurrent starts alone do not qualify. This estimate cannot establish when a model was unable to make progress.
- **Background only** covers periods when only those background calls were open. **Unresolved** covers other periods without a foreground call where a tool lacked a finish event. The three buckets sum to open time for the profiled turns. The count and age of unfinished calls include background jobs. These observations never trigger a timeout or recovery.
- **Overlap** counts the extra time from adding concurrent agent turns. Elapsed agent time uses the union of recorded turn intervals. A delivery also includes gaps, setup and coordination outside those turns. The separate parallel-tool counter is already part of open time.
- **Tool groups** show cumulative lifetimes, longest calls, failures and incomplete calls. Lifetimes can overlap and include permission time. The MCP report measures individual transport requests, including median and 95th percentile latency. Counts can differ when a single agent tool invokes more than one request.

Old records have no foreground estimate. The comparison skips estimates when profiling is incomplete. Provider arguments, paths, raw names and output never appear in these timing summaries.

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

The turn report reads new `ACP_TURN_TIMING` records. An optional final ISO timestamp filters older samples. In `bottlenecks`, `providerWaitMs` measures upstream waits and `firstActivityMs` measures the initial wait on turns with no upstream timings. Both are subsets of `totals.quietMs` on disjoint turns. The remainder is `unclassifiedMs`. Check `measuredProviderTurns` and `firstActivityTurns` before comparing coverage across runs. Permission windows take precedence over open tools. Streaming time is an estimate from consecutive observations of the same stream at most two seconds apart. Quiet time includes unreported model work and gaps without observations. Concurrent turns add agent time, which can exceed wall time. A missing sample from an earlier build gives no timing information.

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
