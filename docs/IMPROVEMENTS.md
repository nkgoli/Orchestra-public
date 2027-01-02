# Orchestra improvement tracker

Start here when reviewing an improvement. The numbers stay fixed across development rounds. A checked box means its stated behavior has supporting evidence. A checked subtask does not close the entire priority. Keep unresolved work visible until its acceptance checks pass. A local verification describes this checkout. To confirm release, check the merged revision and the installed build separately.

Run `npm run improvements` to list the open checks and validate evidence links. Standard verification prints the same status. Open work is informational. Reopen a box when its supporting behavior regresses.

## Pending improvements

Implementation, live verification and measured targets are separate. Run the tracker command above for the current counts. Check marks below apply only to the stated behavior.

| Priority | What remains |
| --- | --- |
| [4. Execution planning](#4-intelligent-execution-planning) | Reduce time to the first real Task and repeat the delivery measurement under matched permissions. |
| [7. Living project knowledge](#7-living-project-knowledge) | Compare token and repeat-read coverage for verified deliveries. |
| [12. Automated regression laboratory](#12-automated-regression-laboratory) | Repeat independent runs across providers to establish comparable cohorts. |

## 1. Runtime lifecycle management

- [x] Retire owned idle runtimes after shutdown or verified controller loss. Preserve active work and honor live leases. [Retirement](../service/src/infrastructure/runtime/retire-stale-acp-runtime-hosts.ts) and [recovery tests](../service/src/infrastructure/runtime/tests/current-task-recovery.checks.mjs)
- [x] Detect unacknowledged prompts, distinguish finished tool errors from active work and stop repeating unchanged polls. [Liveness tests](../scripts/test/acp-liveness.test.mjs) and [polling tests](../scripts/test/acp-loop-fences.test.mjs)
- [x] Check receipts before resuming an idle Manager. Leave authentication, quota and uncertain operations with their existing recovery rules. [Manager](../service/src/application/manager-turn-owner.ts) and [continuation tests](../service/src/composition/sidecar/tests/runtime.checks.mjs)
- [x] After a controller exits on Windows, verify the idle adapter releases its file lock, the saved edits survive and another active project remains available. The test uses two real child adapters with accelerated lease expiry. [Windows process and lock test](../scripts/test/acp-runtime-retirement.test.mjs)

## 2. Execution bottleneck analysis

- [x] Reuse the managed browser discovery connection only for its authenticated runtime and revision. [Connection and teardown tests](../service/src/infrastructure/runtime/tests/http-mcp.checks.mjs)
- [x] Separate time before the first Task slot from time queued for it. Count early inventory calls and rejected plan edits. [Aggregate measurements](../scripts/harness-efficiency.mjs) and [fixtures](../scripts/test/harness-evaluation.test.mjs)
- [x] Separate estimated foreground waiting, background processes and missing tool finishes. Show the longest unfinished call and report overlapping tools, agent wall time and cumulative time. Compare matched tool groups and request latencies. [Timing rules](../DEVELOPMENT.md#read-tool-and-agent-timing), [runtime and replay tests](../scripts/test/tool-activity.test.mjs), [Work and Reliability](../app/src/ui/ExecutionTiming.tsx) and [offline comparisons](../scripts/test/harness-regression.test.mjs)
- [x] Break down observed model, provider, permission and tool time. Show unclassified gaps and explicit watchdog timeouts. [Timing](../integrations/acp/runtime-host/turn-timing.js) and [projection tests](../service/src/application/tests/task-token-budget.checks.mjs)
- [x] Record direct CLI first activity separately from upstream proxy latency. Preserve zero measurements, missing coverage and unclassified time. Count overlapping tools, approvals and elapsed time once. [Recorded loopback and direct adapter turns](../scripts/test/acp-provider-retry.test.mjs) and [mixed history](../service/src/application/tests/task-token-budget.checks.mjs)
- [x] Explain recorded timeouts, provider delays and permission waits in Reliability and Work. Keep unexplained gaps separate from confirmed stalls. [Guidance](../app/src/ui/timing-insights.ts) and [dashboard tests](../app/src/ui/tests/project-journey.test.tsx)

## 3. One shot permission optimization

- [x] Match existing project grants to exact eligible calls, including Codex commands with missing correlation information. [Command bridge](../integrations/acp/runtime-host/public-commentary.js) and [permission tests](../scripts/test/native-tool-permissions.test.mjs)
- [x] Process a saved grant even if a different host is slow. Recheck authority before dispatch and never repeat an uncertain dispatch. [Permission handling](../service/src/infrastructure/runtime/native-tool-permissions.ts) and [route tests](../service/src/transport/tests/tool-permission-routes.checks.mjs)
- [x] Retain the configured first-use wait for a new request. Keep unrelated projects, changed requests and explicit approvals outside the saved grant. [Settings](reference/settings.md) and [scope tests](../service/src/transport/tests/tool-permission-routes.checks.mjs)

## 4. Intelligent execution planning

- [x] Share a feature checkout across compatible requests. Check file ownership, offer direct peer messages and allow one active owner per board card. [Manager contracts](../service/src/application/tests/manager-plan-tools.checks.mjs), [peer tests](../service/src/transport/tests/task-collaboration-routes.checks.mjs) and [Git reuse](../service/src/infrastructure/runtime/tests/local-project-git-workspace.checks.mjs)
- [x] Reuse matching build tools and static previews, run checks on submitted changes and combine eligible results in one verified local merge. Keep independent undo and archive only after the last owner settles. [Git pool](../service/src/infrastructure/runtime/tests/local-coding-agent-project-git-pool.mjs), [preview tests](../service/src/infrastructure/runtime/tests/delivery-preview-supervisor.checks.mjs), [settlement](../service/src/application/tests/project-checks.checks.mjs) and [cleanup](../service/src/application/tests/task-checkout-eligibility.checks.mjs)
- [ ] Reach the first real Task in under 15 seconds and reduce end-to-end delivery time by at least 25% across comparable runs. Do not trade away requested design, planning or verification.
- [x] Let One shot start one clearly specified independent asset while the Manager prepares the map and screens. Require a confirmed new draft, recheck the mode and plan version, and keep implementation behind the existing checks. [Command tests](../scripts/test/manager-command-deadline.test.mjs) and [phase tests](../service/src/application/tests/manager-plan-tools.checks.mjs)
- [x] Let an agent start a private Task Preview and wait for the matching browser target in one command. A failed lookup never repeats the publication. [Preview tests](../service/src/infrastructure/runtime/tests/local-coding-agent-work-executor.checks.mjs)
- [x] Expose a verified empty inventory for a new One shot project. Return malformed plan operations together without applying a partial batch. [Context tests](../service/src/infrastructure/runtime/tests/manager-mcp-runtime.checks.mjs) and [plan tests](../service/src/application/tests/manager-plan-tools.checks.mjs)
- [x] Prefer the longest remaining dependency chain among equally prioritized ready Tasks. Respect recovery, capacity and independent work. [Scheduling](../service/src/application/task-scheduling.ts) and [slot tests](../service/src/application/tests/subagent-turn-slots.checks.mjs)
- [x] Combine verified files from multiple eligible direct Output dependencies. Preserve explicit choices and retries. Stop on conflicting paths or changed authority. [Eligibility](../service/src/application/dependency-output.ts) and [file tests](../service/src/infrastructure/runtime/tests/project-output-submission.checks.mjs)
- [x] Estimate remaining chains from comparable completed Tasks, show sample coverage and refresh after settlement or failure. [Execution plan](../service/src/application/project-execution-plan.ts) and [lifecycle tests](../service/src/application/tests/manager-mcp-lifecycle.checks.mjs)
- [x] Compare scheduling with and without historical estimates. Eight simulated Tasks on two slots finished in 21 vs 24 virtual minutes, with 10 vs 16 idle slot-minutes. Every prerequisite and approval held. [Workload comparison](../service/src/application/tests/subagent-turn-slots.checks.mjs)

## 5. Self-healing verification

- [x] Return missing deliverables to the original Task owner even if the missing paths were not cited by a check. [Submission tests](../service/src/transport/tests/creative-completion.checks.mjs)
- [x] Return missing evidence, failed checks and incomplete submissions to the same owner with a bounded correction and no false completion. [Repair guidance](../service/src/application/verification-repair.ts) and [completion tests](../service/src/transport/tests/creative-completion.checks.mjs)
- [x] Preserve the report repair budget across restarts and keep valid prior evidence. [Runtime](../service/src/infrastructure/runtime/local-coding-agent-work-executor.ts) and [recovery tests](../service/src/infrastructure/runtime/tests/current-task-recovery.checks.mjs)
- [x] Exercise incomplete submissions, missing evidence and failed checks through the agent route with one scripted owner. The same Task and attempt close once on correction, with no second user brief or duplicate output. [Same-Task repair scenario](../service/src/transport/tests/creative-completion.checks.mjs)

## 6. Visual quality verification

- [x] Compare responses against untouched playback and isolate visible subjects in moving scenes. Ignore background flashes and unrelated animation. [Software-rendered browser tests](../scripts/check-visual-probe.mjs)
- [x] Check the relevant region of before and after frames. Reject identical captures, stale screenshots and unrelated movement. [Verification](../service/src/application/visual-verification.ts) and [browser fixtures](../scripts/check-visual-probe.mjs)
- [x] Inspect layout, hierarchy, contrast and scene detail. Ask for another look at measured Blender framing, lighting, materials and proportion problems, with room for intentional styling. [Scene checks](../service/src/transport/scene-receipts.ts) and [repair tests](../service/src/transport/tests/creative-completion.checks.mjs)
- [x] Replay eligible submitted pages privately. Verify a response to a click or tap at the requested widths. Treat inconclusive or unsupported cases separately. [Browser worker](../integrations/acp/browser-runtime/launchers/playtest.mjs) and [evidence tests](../service/src/infrastructure/runtime/tests/browser-check-evidence.checks.mjs)
- [x] Check three outcomes each for the quiz, collection game, aquarium and pond. Detect incorrect scores, stationary subjects, misleading motion, failed lighting and broken replay. [Interactive controls](../scripts/check-flow-probe.mjs) and [animated scenes](../scripts/check-scene-probe.mjs) cover both display sizes. [Local data tests](../service/src/infrastructure/runtime/tests/browser-check-evidence.checks.mjs) cover read-only snapshots of supported isolated Task Previews.

## 7. Living project knowledge

- [ ] Measure a 50% reduction in repeated investigations and 30% fewer tokens for equivalent verified outcomes. Count identical reads as a proxy. Where prior read coverage is absent, establish a new baseline.
- [x] Reuse unchanged module details only when the same live attempt received the complete prior map. Replace changed rows and drop missing paths. [Context tests](../service/src/infrastructure/runtime/tests/coding-agent-profile.checks.mjs) and [session tests](../service/src/infrastructure/runtime/tests/local-coding-agent-work-executor.checks.mjs)
- [x] Share repeated HTML across screens in implementation reads. Keep literal markup available for edits and expanded reads. [MCP tests](../service/src/infrastructure/runtime/tests/managed-acp-runtime-mcp-server.checks.mjs)
- [x] Keep a private index of supported prepared source files across Tasks. Search dependencies, declarations and limitation markers, then recheck selected files before using them. [Inventory](../service/src/infrastructure/runtime/project-source-inventory.ts) and [workspace tests](../service/src/infrastructure/runtime/tests/local-coding-agent-project-git-pool.mjs)
- [x] Carry relevant architecture notes, decisions, constraints, failures and file-backed evidence across Tasks. [Project memory](../service/src/application/relevant-project-memory.ts) and [memory tests](../service/src/application/tests/project-memory-context.checks.mjs)
- [x] Refresh a bounded map of file dependencies, named features, controls and limitation markers in local Task context. Cite source locations and digests, discard stale entries and replace superseded decisions. This is a sample of supported sources. [Source map](../service/src/infrastructure/runtime/task-source-knowledge.ts), [checkout changes](../service/src/infrastructure/runtime/tests/local-coding-agent-project-git-pool.mjs), [managed Output](../service/src/infrastructure/runtime/tests/project-output-submission.checks.mjs) and [decision changes](../service/src/infrastructure/runtime/tests/manager-continuity-context.checks.mjs)

## 8. Provider capability center

- [x] Probe the selected provider and model for tools, edits, session recovery and image input with explicit opt-in for live use. [Probe](../service/src/infrastructure/runtime/provider-capability-probe.ts) and [probe tests](../scripts/test/provider-capability-probe.test.mjs)
- [x] Show tool use, edits, session recovery and image input for a selected model under Settings. Show version, check time, failures and untested or stale results. Require confirmation before testing. [Capability panel](../app/src/ui/ProviderCapabilities.tsx), [desktop tests](../app/src/ui/tests/settings-provider-accounts.test.tsx) and [confirmation, runtime and persistence tests](../service/src/transport/tests/provider-capabilities.checks.mjs)

## 9. Project-wide reliability dashboard

- [x] Show timings, evidence, failed changes and recovered merges for loaded history. [Dashboard](../app/src/ui/ReliabilityDashboard.tsx) and [UI tests](../app/src/ui/tests/project-journey.test.tsx)
- [x] Include archived work on demand. Show recurring causes, merge recovery with denominators and four weeks of deliveries. Page through completed features with elapsed time across restarts. Exclude undone deliveries. [History](../app/src/ui/ReliabilityHistory.tsx), [aggregation](../service/src/composition/sidecar/project-reliability.ts) and [restart, recovery and undo tests](../service/src/composition/sidecar/tests/project-dashboard-projection.checks.mjs)

## 10. Safe incremental development

- [x] Rerun all checks for shared settings and build inputs including `appsettings.json` and `setup.py`, even with a narrower feature declaration. [Change selection tests](../service/src/infrastructure/runtime/tests/parallel-checks.checks.mjs)
- [x] Reuse declared file-only checks when all inputs match and bind integration checks to combined revisions. [Reuse rules](concepts/agents-and-tasks.md) and [integration tests](../service/src/application/tests/project-checks.checks.mjs)
- [x] For deterministic checks with human-declared file inputs, compare changes by feature and rerun dependent checks. Run the full suite on missing coverage, uncertain provenance, or shared, configuration and dependency changes. [Impact mapping](../service/src/infrastructure/runtime/project-check-impact.ts), [full-suite comparison](../service/src/infrastructure/runtime/tests/parallel-checks.checks.mjs) and [Git integration](../service/src/infrastructure/runtime/tests/local-project-git-workspace.checks.mjs)

## 11. Hardware-aware execution

- [x] Limit concurrent heavy work and take available CPU and memory into account at admission. Use software rendering in supported private benchmark paths. [Limits](reference/limits.md) and [admission tests](../service/src/application/tests/subagent-turn-slots.checks.mjs)
- [x] Monitor free RAM, disk space and GPU load while Tasks run. Slow additional heavy work under sustained pressure and resume it after recovery. Use software rendering on supported Chromium paths when GPU readings are high or unavailable. [Native counters](../app/src-tauri/src/gpu_pressure.rs), [simulated pressure and release tests](../service/src/composition/sidecar/tests/work-pressure.checks.mjs), [renderer tests](../service/src/infrastructure/design-render/tests/design-render.checks.mjs) and [limits](reference/limits.md#capacity-file). Physical GPU stress testing remains outside this check.

## 12. Automated regression laboratory

- [ ] Collect repeated live samples for each project on multiple providers. Keep provider, brief and approval setting fixed within each comparison. Report missing or unsupported evidence. The [series runner](../scripts/harness-series.mjs) and [offline tests](../scripts/test/harness-series.test.mjs) enforce serial execution. The default stops on any failure. Explicit collection mode can record a graded miss and move on after confirmed cleanup. Provider holds prevent further launches for that provider.
- [x] Compare permission-adjusted time, reported tokens, repeated reads and owner repairs across matched runs. [Comparison tests](../scripts/test/harness-regression.test.mjs) and [read accounting](../scripts/test/acp-loop-fences.test.mjs)
- [x] Run isolated projects serially from one brief each and grade saved submissions independently. [Harness](../app/src-tauri/scripts/benchmark-harness.mjs) and [grader tests](../scripts/test/harness-evaluation.test.mjs)
- [x] Record separate grades for control responses and individual behaviors at desktop and phone widths. Distinguish passes, failures, unsupported cases and inconclusive evidence. [Grading](../scripts/harness-features.mjs) and [fixtures](../scripts/test/harness-features.test.mjs)
- [x] Measure how often live owners follow repair guidance without intervention. [Service receipts](../service/src/transport/tests/creative-completion.checks.mjs) and [repair grader tests](../scripts/test/harness-repairs.test.mjs) cover scripted corrections. The [live runner](../app/src-tauri/scripts/benchmark-harness.mjs) saves a batch summary including missing runs. The four verified deliveries included one guided attempt. Its owner corrected the submission on the same attempt in 11 seconds. An earlier interrupted run had a separate unknown outcome. This is evidence of a live repair, with too little data to estimate a general success rate.
- [x] Compare matching runs for completion, wait time, delivery time and interaction quality. Exercise the [regression controls](../scripts/test/harness-regression.test.mjs) in [standard verification](../scripts/verify.mjs) and [continuous verification](../.github/workflows/harness-regressions.yml). [Live benchmarks and offline comparisons](../DEVELOPMENT.md#check-one-shot-delivery) remain separate.

## Current local measurements

### January 2, 2027 · Shared feature checkouts

**Live delivery was effectively flat.** One matched round compared `0435b50` with the local changes. The [series runner](../scripts/harness-series.mjs) created isolated projects, one at a time, with Codex and the same approval setting. All four scenario fingerprints matched. Each of the eight projects received one brief and no follow-up messages. All eight delivered and shut down cleanly.

| Project | Delivery before → after | Change | First Task before → after | Reported tokens before → after |
| --- | ---: | ---: | ---: | ---: |
| EZTest | 555.2 → 519.0 s | −6.5% | 90.5 → 96.6 s | 2.64 → 2.47 M |
| Dog Walk | 772.7 → 735.7 s | −4.8% | 102.5 → 138.7 s | 3.61 → 3.86 M |
| Koi Pond | 1,110.9 → 1,382.0 s | +24.4% | 162.8 → 186.9 s | 6.13 → 9.29 M |
| Aquarium | 1,165.2 → 952.7 s | −18.2% | 120.7 → 192.9 s | 7.12 → 6.50 M |

- **Timing.** Total delivery fell from 3,604.0 to 3,589.4 seconds, a 0.4% change. Average first Task time rose from 119.1 to 153.8 seconds. Average time to the last design save rose from 99.0 to 129.0 seconds. Slot queues were 7–9 ms. First Git allocations took 290–414 ms. Startup and delivery targets remain open.
- **Work.** Recorded tool time rose 2.6% overall. Koi Pond alone rose from 387.5 to 587.0 seconds, including a rise from 234.6 to 410.8 seconds in background activity that can overlap other work. Reads fell from 103 to 97 and repeated reads from one to zero. Total reported tokens rose 13.4% from 19.50 to 22.12 million, including 18.77 and 21.34 million cache reads respectively. These counts do not determine cost.
- **Coverage.** The standard replay passed EZTest in both builds and Dog Walk in the updated build. It could not score the original Dog Walk, either Koi Pond or the original Aquarium. It confirmed the updated Aquarium light only. Separate software-rendered browser checks of the submitted revisions on desktop and an emulated phone verified Dog Walk movement, three pickups and replay, fish movement and feeding in both ponds, and swimming, visible turtles and lighting in both aquariums. These supplemental checks leave the automatic grades unchanged.
- **Limits.** Each project used one Output writer and one checkout. The original Dog Walk also used a non-writing Task. No live run needed peer messages, claims or a combined source merge. One pair per project cannot establish a consistent gain or attribute a timing change to sharing.

**Controlled Git comparison.** Three matched local pairs used a 128-file source tree, two independent source writers in separate requests within one phase, then a correction after integration. The order alternated. All six runs produced the same final Git tree. The measurements include real allocation, commits, submission and local integration, without model time.

| Median or count per run | Before | After |
| --- | ---: | ---: |
| Physical checkouts | 3 | 1 |
| Project branch updates including the correction | 3 | 2 |
| Second writer preparation | 368 ms | 168 ms |
| Correction preparation | 383 ms | 529 ms |
| Two writers through integration | 7.540 s | 6.248 s |
| Full workflow including the correction | 11.257 s | 10.213 s |

The two writers landed in one merge. The correction paid an extra 146 ms to check retained state. The three-Task median fell 9.3%. Separately, the [Git pool test](../service/src/infrastructure/runtime/tests/local-coding-agent-project-git-pool.mjs) ran two scoped checks on the first submission, repeated only the changed check on the second and verified independent undo. [Board tests](../service/src/transport/tests/task-collaboration-routes.checks.mjs) exercise messages, claims, ownership conflicts and departures.

### January 1, 2027 · Offline planning and context checks

- **Planning.** With an independent asset in a new One shot brief, one Manager call can save the goal and delegate the design. One agent command can also start a Task Preview and wait for the browser target. Each shortcut still requires two separate service operations. The [benchmark](../scripts/harness-efficiency.mjs) tracks the first Task, the last Manager design save before implementation and the start of implementation separately. [Comparison tests](../scripts/test/harness-regression.test.mjs) exclude legacy runs that lack this design timing.
- **Design reads.** Replaying one latest design from each of 20 saved benchmark projects reduced the combined HTML design responses from 355,531 to 253,754 bytes (28.6%). Fourteen responses shrank. All 20 reconstructed the original content exactly.
- **Source changes.** In the 32-module fixture, two rows changed, one disappeared and the remaining rows changed order. The map went from 5,027 to 1,840 bytes (63.4%). The entire reply prompt went from 6,110 to 2,923 bytes (52.2%). These measurements cover specific messages. The live delivery, repeated investigation and provider token targets remain open.

### January 1, 2027 · Codex only

The [serial runner](../scripts/harness-series.mjs) started 12 baseline projects from `fb45ae2` and 12 from the local changes. All received the same four briefs, one message per project, software rendering and matching project permissions. The app update interrupted the third updated EZTest run before grading. The other three projects in that round ran separately with the original settings. All 23 finished projects verified delivery. The comparison uses 11 matched pairs and excludes the unpaired baseline EZTest result. No retries or additional messages were used.

| Project | Pairs | Mean implementation start before → after | Total delivery before → after | Reported tokens before → after |
| --- | ---: | ---: | ---: | ---: |
| EZTest | 2 | 136.7 → 83.6 s | 28m 09s → 20m 19s | 8.83M → 7.53M |
| Dog Walk | 3 | 117.0 → 105.6 s | 38m 07s → 38m 03s | 11.49M → 12.31M |
| Koi Pond | 3 | 118.6 → 141.4 s | 60m 12s → 60m 31s | 23.17M → 24.88M |
| Aquarium | 3 | 132.1 → 114.7 s | 45m 11s → 58m 57s | 15.98M → 22.99M |
| All matched pairs | 11 | 125.1 → 113.9 s | 171m 39s → 177m 49s | 59.47M → 67.71M |

- **Startup and delivery.** The mean time to the last design save fell from 106.4 to 95.9 seconds. The first Task was implementation in all 22 matched runs. It started 9.0% sooner on average. Total elapsed delivery increased 3.6%. The [regression check](../scripts/harness-regression.mjs) flagged Aquarium. Its median delivery increased from 749 to 1,113 seconds. Two updated projects used three Tasks each. The third Dog Walk run requested additional interaction verification. The third Aquarium run requested both a separate verification and a private Preview launch. These timings include work on individual generated builds. They cannot isolate a single cause.
- **Browser time.** Playwright requests took 341.8 seconds before and 449.0 seconds after, summed across runs. Of that increase, 94.1 seconds came from executing scripts. Scripts over five seconds increased from 14 to 21. Their category's aggregate queue time was 620 ms before and 665 ms after. DevTools time fell from 440.6 to 413.7 seconds. Across all tools the recorded open time fell 30.0%, while foreground time increased 2.3%. Overlapping background work makes open time a poor estimate of foreground delay.
- **Knowledge reuse.** Requests increased from 805 to 951 and reported tokens increased 13.9%. Cache reads accounted for 8.12M of the 8.24M additional tokens. Counted repeated file reads fell from 1 of 19 to 0 of 25. One delivery on each side had no observable file reads. This does not establish a 50% reduction in repeated investigations.
- **Fixed-build comparison.** Replaying all 12 original baseline builds with the updated checker verified 22 of 36 behaviors, up from 17, and 6 complete interaction suites, up from 4. It recognized a [passive link back to the quiz](../scripts/test/harness-replay-static.test.mjs) and distinguished [decorative victory badges](../scripts/check-flow-probe.mjs) from uncollected items. The original grades remain unchanged.
- **Interaction evidence.** The automatic checks confirmed 14 of 33 behaviors before and 15 of 33 after. Three of 11 matched projects passed all interactions on each side. The other updated results were five unsupported and three inconclusive. All new Koi Pond runs used scene structures the checker could not independently verify. Keep priorities 4, 7 and 12 open. Tests across providers remain deferred.

After measurement, [focused tests](../service/src/application/tests/manager-plan-tools.checks.mjs) covered planned dependencies in the opening batch and unfinished numbered placeholders in [design writes](../service/src/application/tests/manager-design-tools.checks.mjs). The [owner instructions](../service/src/application/creative-task.ts) now identify the replay widths. The [Manager tool](../integrations/acp/managed-runtime/manager-commands.mjs) distinguishes a running Preview from a check on submitted files. The timing report adds [cumulative script time](../scripts/continuity-metrics.mjs) and slow call counts. The table predates these follow-up changes.

### One shot handoff and browser checks

- **Planning and design.** A private One shot build can [hand off independent deliverables together](../scripts/test/manager-command-deadline.test.mjs) after automatic Phase 0 advancement. A single owner can use the saved phase criteria when the phase has no separate planned tasks. A hold, changed version or missing receipt prevents dispatch. [Numbered rows](../service/src/application/tests/manager-design-tools.checks.mjs) let a design describe a repeating SVG shape or HTML control once, with individual values for each copy. The 48-shape test produces the same editable document with less than half the write bytes.
- **Task context.** Replaying the four saved startup prompts for Codex reduced their combined size from 107,675 to 102,687 bytes (4.6%). Task data stayed identical. A separate 48-asset fixture saved 22,183 bytes by sharing instructions across installed revisions. [Output-only guidance](../service/src/infrastructure/runtime/tests/coding-agent-profile.checks.mjs) preserves source instructions for mixed work. [Reply checks](../service/src/infrastructure/runtime/tests/local-coding-agent-work-executor.checks.mjs) reuse only unchanged source knowledge delivered to a retained session. Prompt sizes do not measure provider token savings.
- **Browser checks.** On the four archived verified builds, automated replay confirmed 12 of 12 behaviors at both viewport widths, up from 3 of 12. [Quiz](../scripts/check-flow-probe.mjs) and [scene](../scripts/check-scene-probe.mjs) checks include negative controls. The [paired browser test](../scripts/test/browser-trial-timing.mjs) measured the delayed control at 5,031 ms serial and 3,604 ms paired (28.4% less), and the captured quiz at 3,716 ms and 2,704 ms (27.2% less). All 32 viewport observations matched. Two earlier attempts with a different inline quiz fixture returned no worker result. Both the diagnostic run and final fixture completed. These are software-rendered measurements with an emulated phone.
- **Live targets.** [Matched comparisons](../DEVELOPMENT.md#compare-saved-benchmark-results) score the four targets separately. A stable regression result alone cannot close a target. Provider comparisons remain open.

### Design preparation and browser action timing

The Manager can request up to two images with a design save. In ten paired replays of the four recorded save requests with original screenshots and a simulated bridge, the model-facing calls fell from 11 to 4 per round. The same 11 service operations ran in each version. All 70 image comparisons matched. The gap between the original writes and the first screenshot requests averaged 4.03 s. Only a live agent run can show how much of that interval the new call saves. [Revision and deadline tests](../scripts/test/manager-command-deadline.test.mjs)

The real [browser worker](../integrations/acp/browser-runtime/launchers/design-render.mjs) drew the saved HTML designs locally with software rendering, one project at a time. After an untimed serial reference render, each case alternated four serial and four paired runs in balanced order. The times below are medians for drawing all screens of one revision, including worker startup.

| Saved design | Screens | Serial | Paired | Time change |
| --- | ---: | ---: | ---: | ---: |
| EZTest | 4 | 2,304 ms | 2,177 ms | −5.5% |
| Dog Walk | 2 | 1,482 ms | 1,291 ms | −12.9% |
| Koi Pond | 2 | 2,229 ms | 2,232 ms | +0.1% |
| Aquarium | 2 | 2,280 ms | 1,416 ms | −37.9% |
| Sum of medians | 10 | 8,295 ms | 7,116 ms | −14.2% |

An earlier Koi Pond run returned no images. The cause was inconclusive. The service now allows [one serial retry](../service/src/infrastructure/design-render/tests/design-render.checks.mjs) if a script-free worker exits without a reply and time remains. The final set of 36 workers needed no retries. All 80 measured images matched the serial reference bytes. The [generated design test](../scripts/test/design-render-timing.mjs) also checks output order, an odd batch and a missing screen.

Two runs of the [authenticated Playwright benchmark](../scripts/test/managed-playwright-timing.mjs) each started six fresh software-rendered sessions. Each configuration exercised eight delayed state changes per run. All 48 interactions passed. A separate network check in each session exercised a 420 ms response. The first benchmark measured 1,062 ms for the median action, wait and read. With a 150 ms headless settle delay it took 579 ms, or 542 ms with the combined readiness and layout probe. The second run measured 1,069 ms, 569 ms and 548 ms respectively. Visible browser sessions retain their default timing.

These offline tests isolate rendering and browser actions. They exclude model generation and complete project delivery. Keep the overall performance targets open until [matched live comparisons](../DEVELOPMENT.md#compare-saved-benchmark-results) have at least three verified runs per side, including runs with slow browser calls.

### Codex recovery after the planning changes

Four fresh, isolated projects ran sequentially with Codex and one original brief each. All four brief hashes, project permission settings and the order matched the [previous round](#planning-design-edits-and-verification-reuse). No follow-up messages went to the agents. All four deliveries verified. Times measure the interval from the brief to the first implementation slot or the end of the run.

| Project | Implementation before | Implementation now | Delivery before | Delivery now | Delivery time change |
| --- | ---: | ---: | ---: | ---: | ---: |
| EZTest | 76.8 s | 90.6 s | 9m 15s | 9m 46s | +5.4% |
| Dog Walk | 150.2 s | 94.1 s | 11m 52s | 9m 45s | −17.8% |
| Koi Pond | 100.2 s | 169.9 s | 20m 44s | 21m 08s | +1.9% |
| Aquarium | 76.4 s | 109.3 s | 19m 07s | 16m 00s | −16.3% |
| Mean start and combined delivery | 100.9 s | 116.0 s | 60m 58s | 56m 39s | −7.1% |

- **Planning.** Saving the plan and mind map independently of drawing moved the mean first plan save from 74.2 s to 17.9 s. The final design before assignment arrived at 93.9 s on average, up from 79.1 s. Mean queue time was 7 ms. All four Managers used the combined planning submission and assignment. The mean interval from completed submission to the implementation slot was 42 ms.
- **Design reuse.** Three Managers used [reusable markup](../service/src/application/manager-design-markup.ts). In a separate check on the previous Dog Walk design, the write arguments shrank from 11,175 to 5,799 bytes and the design read from 21,989 to 12,265 bytes. Both reconstructed the original. [Write checks](../service/src/application/tests/manager-design-tools.checks.mjs) and [read checks](../service/src/infrastructure/runtime/tests/managed-acp-runtime-mcp-server.checks.mjs) cover the contracts.
- **Execution.** Combined delivery time after implementation started fell 9.8%. Model requests fell from 297 to 285. Reported tokens including cache reads fell from 21.63 M to 20.48 M (5.3%). Input plus output excluding cache reads fell from 708,983 to 690,752. Observed reads went from 108 to 82, including one repeat before and none now. Image views fell from 70 to 50.
- **Verification.** Passed checks increased from 32 to 36. Estimated foreground tool wait rose from 398.0 s to 448.7 s (12.8%). Browser activity rose from 332.7 s to 360.3 s across 229 and 231 calls respectively. These intervals can overlap. Koi Pond had a 30 s failed browser script. The [offline probe check](../scripts/check-visual-probe.mjs) verifies concurrent observations separately. Live call counts alone cannot show how often agents used this shortcut.

The built-in interaction replay passed Dog Walk, was inconclusive for EZTest and did not support the pond or aquarium builds. The series exited with code 2. Independent offline checks of those three exact saved builds passed all 18 combinations of behavior and viewport. They covered quiz feedback, scoring and retry, pond motion, feeding and approach, and aquarium motion, turtle visibility and lighting. Playback used software rendering at 1040 × 760 and emulated touch at 390 × 844. The original interaction grades stand.

Against the [baseline before both rounds](#startup-and-repeated-file-reads), delivery still took 5.4% longer and reported tokens were 21.7% higher. One run per project per version cannot establish causality. Keep startup, wait time, delivery and token targets open.

### Planning, design edits and verification reuse

Four isolated One shot projects used Codex in sequence with one original brief each, no follow-ups and the same project approval settings as the [previous round](#startup-and-repeated-file-reads). All four brief digests matched. All four deliveries verified in both rounds. Times start at the brief and stop at the first implementation slot or the end of the run.

| Project | Implementation before | Implementation now | Delivery before | Delivery now | Delivery time change |
| --- | ---: | ---: | ---: | ---: | ---: |
| EZTest | 74.8 s | 76.8 s | 9m 09s | 9m 15s | +1.1% |
| Dog Walk | 101.5 s | 150.2 s | 10m 34s | 11m 52s | +12.4% |
| Koi Pond | 95.0 s | 100.2 s | 18m 07s | 20m 44s | +14.5% |
| Aquarium | 100.6 s | 76.4 s | 15m 54s | 19m 07s | +20.3% |
| Mean start and combined delivery | 93.0 s | 100.9 s | 53m 43s | 60m 58s | +13.5% |

- **Parallel saves.** All four Managers grouped the initial plan, map and design. Mean time between the first and last of those three receipts fell from 44.6 s to 0.12 s. This measures when saves finished. Codex can spend longer preparing a batch before returning any calls. Mean time to the last design before implementation rose from 68.3 s to 79.1 s, with Dog Walk accounting for the largest delay. [Ordering and replay tests](../service/src/application/tests/manager-mcp-lifecycle.checks.mjs)
- **Implementation handoff.** All four Managers used the combined call. Time from the completed Phase 0 submission to the first implementation slot averaged 46 ms, previously 12.1 s. Measured from the final planning save, including preparation of the assignment, the mean fell from 24.7 s to 21.7 s (12.1%). [Bridge tests](../scripts/test/manager-command-deadline.test.mjs) and [mode checks](../service/src/application/tests/manager-plan-tools.checks.mjs)
- **Tool context.** The [catalog contract](../service/src/infrastructure/runtime/tests/live-mcp.checks.mjs) reconstructs the original schemas from compact references. The full 3D catalog fixture took 45,385 bytes inline and 24,806 bytes compacted. Reported tokens rose from 16.84 M to 21.63 M (+28.5%). Cache reads accounted for 4.76 M of the 4.80 M increase. Input plus output excluding cache reads rose from 674,340 to 708,983 (+5.1%). Requests rose from 252 to 297. These counts do not establish a price change.
- **Incremental design.** The pond correction used 180 bytes after a 5,397-byte design write. Total serialized design write and edit arguments fell from 52,381 to 27,091 bytes (48.3%). Screens and the number of corrections differed. [Atomic edit checks](../service/src/application/tests/manager-design-tools.checks.mjs)
- **Verification.** The runs presented no reported repair opportunities. In a separate local test of the saved EZTest page, three pairs of checks at widths 1040 and 390 launched Chromium three times. The median first check took 3.73 s. Rechecking identical inputs with matching results took a median 4.25 ms. [Evidence tests](../service/src/infrastructure/runtime/tests/browser-check-evidence.checks.mjs)

Observed browser calls rose from 122 to 229, including 28 to 94 on Aquarium. Estimated foreground tool waits rose from 317.0 s to 398.0 s. Recorded reads went from 0 repeats in 98 to 1 in 108. Both rounds used four implementation Tasks. Verified check counts varied from 36 to 32. Automated interaction replay passed EZTest, was inconclusive for Dog Walk and Aquarium, and did not support the pond build. The series exited with code 2. Independent offline software-rendered checks on those three saved submissions passed all 18 feature and viewport combinations at 1040 and 390 CSS pixels. They verified movement, collection and replay in Dog Walk, group swimming, feeding and approach in Koi Pond, and fish movement, turtle visibility and lighting in Aquarium. The smaller viewport used emulated touch. The independent checks leave the automated grades unchanged.

This single paired round shows a faster handoff and slower overall delivery. The baseline preceded the final design preflight reminder. Keep startup, delivery and token targets open. Compare repeated runs before attributing a timing change to any one optimization.

### Startup and repeated file reads

One new serial Codex round used the same four opening briefs, software rendering and project permissions. Each project received one message. All four Managers used the [compact mind map form](../service/src/application/tests/manager-diagram-tools.checks.mjs). Two used [shared HTML](../service/src/application/tests/manager-design-tools.checks.mjs) to describe multiple states. Saved screens and maps remain independently editable.

| Measure | Previous round | New round |
| --- | ---: | ---: |
| Verified deliveries | 4/4 | 4/4 |
| Mean time to first plan save | 13.6 s | 18.8 s |
| Mean time to first map | 62.3 s | 18.9 s |
| Mean time to first design | 62.4 s | 63.4 s |
| Mean time to last design save before the first Task | 62.4 s | 68.3 s |
| Mean time to first Task and implementation | 88.1 s | 93.0 s |
| Combined delivery time | 52 min 49 s | 53 min 43 s |
| Estimated foreground tool waits | 411.8 s | 317.0 s |
| Reported tokens including cache reads | 16.52 M | 16.84 M |
| Repeated / observed tool reads | 19/88 | 0/98 |

The map arrived 69.6% sooner. Implementation started 5.5% later and delivery took 1.7% longer. The plan and map arrived together. The walking game needed a second design save to hide collected objects. The pond needed a text contrast correction. A [follow-up reminder](../service/src/infrastructure/runtime/manager-mcp-prompt.ts) asks the Manager to check these details before the first save. The live round predates that reminder.

The [read measurements](../DEVELOPMENT.md#check-one-shot-delivery) separated 7 comparable file reads, 18 status polls and 53 image views in the new round. None repeated. Older reports lack this breakdown, and a new image can overwrite an old path. The change in the historical total cannot establish a reduction in repeated source reads. In a separate 32-file fixture, sharing the [current source observation with the handoff](../service/src/infrastructure/runtime/tests/manager-continuity-context.checks.mjs) reduced file opens from 64 to 32. Median combined preparation took 22.3 ms instead of 43.0 ms over ten alternating samples per path after two warm-ups. All 32 checks matched in both paths.

The automated player passed the quiz and walking game. The pond controls were unsupported and the aquarium result was inconclusive. Independent software-rendered checks of the saved builds passed at desktop and emulated phone widths. The minnows moved, approached and fed. The aquarium fish swam, the turtle stayed visible, and toggling the light changed and restored the brightness. The original grades are unchanged.

### Manager startup and delivery

One additional serial Codex round used the preceding four briefs, project grants and 40-minute budget. Each isolated project received one opening message and no coaching. The [opening inventory](../service/src/infrastructure/runtime/tests/manager-mcp-runtime.checks.mjs) and [plan receipt](../service/src/application/tests/manager-plan-tools.checks.mjs) let the Manager start from saved facts. A confirmed One shot decision returns to [the submitting turn](../service/src/composition/sidecar/tests/phase-spend.checks.mjs). [Recovery tests](../service/src/composition/sidecar/tests/human-wait-defaults.checks.mjs) cover a missing reply, an unrelated review and a human decision arriving first.

| Measure | Preceding round | Current round |
| --- | ---: | ---: |
| Verified deliveries | 3/4 | 4/4 |
| Elapsed for all attempts | 91 min 56 s | 52 min 49 s |
| Elapsed for the three projects verified in both rounds | 58 min 17 s | 36 min 01 s |
| Mean time to first plan edit | 43.7 s | 13.6 s |
| Mean time to first saved design | 109.6 s | 62.4 s |
| Mean time to first Task slot | 89.4 s | 88.1 s |
| Mean time to implementation | 462.7 s | 88.1 s |
| Manager dispatches | 36 | 8 |
| Inventory reads before the first Task | 7 | 0 |
| Reported tokens including cache reads | 36.65 M | 16.52 M |
| Repeated reads / observed reads | 12/158 | 19/88 |

[Milestones](../scripts/harness-efficiency.mjs) use the service clock. Manager dispatch counts come from the original project traces in both rounds. The first version of the new timing report omitted dispatch events. Polling first observed a Task at 92.0 seconds on average in both rounds. Both 3D projects previously started a separate model Task early. Each now had one owner for the models, implementation and tests, so the first Task started later and implementation started earlier.

The three matched successful deliveries took 38.2% less time. One run per case does not establish a sustained gain. Startup remains above 15 seconds and the repeated-read share rose. The automated interaction checks passed for the quiz and walking game. They were unsupported for the pond and inconclusive for the aquarium. Separate software-rendered checks of the saved builds at desktop and emulated phone widths confirmed schooling, feeding and approach in the pond, and swimming, turtle visibility and light switching in the aquarium. These observations leave the live grades unchanged.

### Earlier harness changes

| Area | Behavior and evidence |
| --- | --- |
| Manager startup | A [typed opening One shot brief](../service/src/domain/agent-sessions.ts) goes straight to coordination. A [staffed project test](../service/src/composition/sidecar/tests/simple-team.checks.mjs) checks that the next message can use chat while the first turn is active. |
| Background work | [Command polling](../scripts/test/acp-command-sessions.test.mjs) can return state and new output together. Local browser checks can reuse the Task Preview. |
| Asset integration | [One shot eligibility](../service/src/application/tests/manager-mcp-lifecycle.checks.mjs) distinguishes a private review from a required one. [Output registration](../service/src/transport/tests/artifact-review-routes.checks.mjs) avoids a second custody read for unchanged model covers. |
| Project knowledge | [Retrieval](../service/src/application/tests/project-memory-context.checks.mjs) matches words inside code identifiers. [Source selection](../service/src/infrastructure/runtime/task-source-brief.ts) keeps relevant, observed files within small context budgets. |
| Interactive scenes | [Browser checks](../scripts/check-scene-probe.mjs) cover moving subjects, light controls and pond interactions at desktop and phone widths. Unobservable behavior stays unverified. |
| Provider trials | [Series checks](../scripts/test/harness-series.test.mjs) keep failures and missing trials visible and prevent a second launch without cleanup. |
| Pre-merge performance | [Offline limits](../scripts/check-harness-performance.mjs) run on pull requests, merge queues and standard verification. [Saved live comparisons](../DEVELOPMENT.md#compare-saved-benchmark-results) also check implementation start and the tool time breakdown when measured. |

### Four-project One shot trials

Four serial Codex rounds used the same four brief digests, one message per fresh project, project approval enabled and a 40-minute budget per attempt. No follow-ups were sent. The previous column uses the most recent retained four-project batch. New runs used a fresh service for each case. The last round includes the updated permission classifier, browser checks and shorter Task guidance. Earlier grades are unchanged. The average describes development runs across revisions. It is not a controlled estimate of the final build alone.

| Measure | Previous batch | Four-round mean | Last round |
| --- | ---: | ---: | ---: |
| Verified deliveries | 2/4 | 11/16 overall | 3/4 |
| Elapsed per four attempts | 104 min 19 s | 89 min 10 s | 91 min 56 s |
| Mean time to first Task | 116.3 s | 91.6 s | 92.0 s |
| Mean time to implementation | 470.7 s | 440.6 s | 462.7 s |
| Estimated foreground tool time | 723.9 s | 537.4 s | 571.3 s |
| Background only | 1,746.1 s | 1,361.4 s | 1,069.5 s |
| Unresolved | 51.1 s | 46.3 s | 48.8 s |
| Time with tools open | 2,521.2 s | 1,945.1 s | 1,689.5 s |
| Reported tokens including cache reads | 38.66 M | 34.10 M | 36.65 M |
| Repeated reads / observed reads | 14/198 | 50/713 overall | 12/158 |

All 173 turns in the new Codex rounds had tool coverage. The per-attempt measurements include incomplete work. With tools open, other work can continue. First Task queue time was 7 to 10 ms. Most of the startup time preceded assignment. The earlier implementation measurement comes from its separate timing report.

| Project | Earlier verified across builds | New verified | Live runs with every interaction confirmed | Last round |
| --- | ---: | ---: | ---: | --- |
| EZTest | 3/4 | 4/4 | 2/4 | Delivery verified, quiz interactions inconclusive |
| Dog Walk | 2/4 | 4/4 | 3/4 | Movement, collection and replay passed |
| Koi Pond | 2/5 | 1/4 | 0/4 | Both models attached privately, independent playtest missing |
| Aquarium | 1/3 | 2/4 | 0/4 | Delivery verified, interaction replay unsupported |

The [saved-grade comparison](../scripts/harness-regression.mjs) flagged a 15 percentage point drop in verified Koi deliveries. The other three overall verdicts were inconclusive. Only EZTest had three or more verified deliveries on each side. Its median elapsed time fell from 689.2 s to 658.1 s. Repeat reads remained near 7% of reads. Delivery time, memory and provider coverage targets remain open.

The second Koi and Aquarium submissions were independently replayed before and after correcting the probes. The same files passed 4 of 12 interaction checks before and 12 of 12 afterward at desktop and phone widths combined. This did not replace missing live receipts. A third Koi attempt stopped on a false asset hold. The new rule distinguishes asking before a tool substitution or permission change from asking before using a model. The fourth attempt automatically attached both v1 models. Its shared fish meshes remained unconfirmed in the live run. A [batched mesh check](../scripts/test/scene-model-parts.test.mjs) subsequently confirmed all six interactions on that sealed build, up from zero. It requires each model part to match loaded geometry and the same instance transforms. This additional replay leaves the live regression open.

Claude stopped at provider quota on two attempts. Three Muse attempts stopped at tool authorization. No provider timing comparison is possible from those attempts. Current [collection rules](../scripts/harness-series.mjs) skip further trials for a blocked provider once the fixture has closed.

### Regression follow-up

Four isolated One shot attempts repeated the previous sample with matching provider, scenario digests and project grants. Each received one brief with no coaching. Both cohorts include unfinished attempts. The budget was 40 minutes each.

| Measure | Previous attempts | After the first fixes |
| --- | ---: | ---: |
| Verified deliveries | 1 of 4 | 2 of 4 |
| Total elapsed | 120 min 27 s | 104 min 19 s |
| Mean time to first Task, polled | 60.4 s | 116.3 s |
| Mean time to first implementation slot | 554.7 s | 470.7 s |
| Estimated foreground wait | 737.3 s | 723.9 s |
| Background only | 961.7 s | 1,746.1 s |
| Unresolved | 25.7 s | 51.1 s |
| Time with tools open | 1,724.7 s | 2,521.2 s |
| Tool starts | 1,017 | 947 |
| Repeated reads | 4 | 14 |

The first Task took longer. On the two smaller projects the Manager created the design before delegating implementation. Both started implementation sooner. The two 3D projects started it later. Initial slot queueing totaled 29 ms in each batch. Long-running background commands account for most of the extra open time. [Timing definitions](../DEVELOPMENT.md#read-tool-and-agent-timing) separate these from estimated foreground waiting.

The quiz and pond passed delivery verification. The collection game stopped on invalid phase citations. The aquarium finished its plan without an independent interaction receipt. Separate desktop and phone replays confirmed the quiz and pond behaviors. They leave the original grades unchanged.

After [citation](../service/src/application/project-plan-evidence.ts) and [dependency handoff](../service/src/application/dependency-output.ts) changes, a separate two-project run verified the collection game in 9 min 58 s. The [interaction checker](../scripts/check-flow-probe.mjs) subsequently verified movement, collection and restart on that same delivery at both widths. The pond stopped before integration because a privacy instruction was interpreted as a review gate. Replaying the saved decision with the [corrected policy](../service/src/application/manager-reviewed-assets.ts) pinned the original model and image by digest, with no approval recorded. [Policy tests](../service/src/application/tests/project-quick-status.checks.mjs) preserve Guided and explicit holds. The live result remains incomplete.

Across the two repeated scenarios, estimated foreground time fell from 466.9 s to 293.0 s. Both pairs verified one delivery apiece, on different projects. These results do not establish a repeatable speedup. Keep the startup, token and matched-delivery goals open.

### Tool activity follow-up

Four private One shot attempts used the same provider, brief digests and project grants as the preceding four verified deliveries. Each project received one initial message. The runner stopped at its 40-minute budget on two projects. The fourth project ran in a fresh fixture after the first fixture stopped. The table counts every attempt. A stopped run time is not a delivery time.

| Measure | Preceding verified sample | New attempts |
| --- | ---: | ---: |
| Mean time to first Task | 135.8 s | 60.4 s |
| Total elapsed across attempts | 81 min 32 s | 120 min 27 s |
| Time with tools open | 37 min 32 s | 28 min 45 s |
| Estimated foreground wait, same replay rules | 8 min 49 s | 12 min 18 s |
| Background only, same replay rules | 28 min 16 s | 16 min 02 s |
| Tool starts | 753 | 1,017 |
| Agent overlap | 6 min 50 s | 1 min 59 s |
| Repeated reads within turns | 24 | 4 |
| Verified by the original delivery grader | 4 of 4 | 1 of 4 |

The new runtime covered all 48 turns. It observed 11 calls without a finish event, six background calls and about 26 seconds of unresolved time. Historical estimates replay public tool starts and finishes, grouping by session and input. The replay cannot recover private hints and includes short approval intervals. It reproduces the recorded open time within half a second per batch. Estimates describe observed progress, with no claim that every foreground interval blocked the model. See [timing rules](../DEVELOPMENT.md#read-tool-and-agent-timing).

All four started faster. The average reduction was 55.5%. First Task queueing after assignment totaled 29 ms. The work expanded from six Tasks to ten. Two implementation Tasks ran out of time after separate design and modeling Tasks. One failed browser script spent 115 seconds executing. Individual browser and 3D request durations can overlap agent work. The time and token targets remain open.

One delivery had an intact, separately sealed nested build and no independent playtest receipt. The [grader](../scripts/harness-evaluation.mjs) now distinguishes missing receipts from changed files and supports tested nested entries. Independent mouse and touch checks confirmed all twelve requested behaviors at 1040 and 390 pixels. The quiz and walking game used verified files. The pond and aquarium used unfinished drafts. Separate playback does not change the original grades. A single attempt per scenario cannot establish a repeatable delivery improvement.

### Earlier delivery comparison

Four matched One shot scenarios received one opening brief each, with project approval enabled. Two attempts required fresh runs after fixes. Retain those incomplete attempts as failures and compare delivery times only for the four verified deliveries. These results describe successive development builds. There is one verified sample per scenario in each comparison. The [benchmark instructions](../DEVELOPMENT.md#measure-an-unassisted-run) describe how to collect repeated samples.

| Measure | Previous | Current |
| --- | ---: | ---: |
| Mean time to first Task | 146.3 s | 135.8 s |
| Combined delivery time | 79 min 00 s | 81 min 32 s |
| Combined time with tools open | 27 min 55 s | 37 min 32 s |
| Reported tokens including cache reads | 28.48 million | 35.98 million |
| Reported tokens excluding cache reads | 1.26 million | 1.17 million |
| Repeated identical reads within turns | Unavailable | 24 of 179 observed |
| Verified deliveries / attempts | 4 verified reference runs | 4 of 6 |

The table covers Codex. Both 3D projects required independent checks of the submitted files because the automated replay could not identify every subject. Desktop and emulated phone checks confirmed all twelve behaviors across the four deliveries.

Startup improved on two scenarios and regressed on two. The queue took 7–9 ms after assignment. The larger delay came before assignment while the Manager planned and prepared designs. Time with tools open includes background processes. It can overlap other agent work. The [efficiency counters](../scripts/harness-efficiency.mjs) distinguish plan argument refusals, admitted commands and completed MCP requests. The [One shot tests](../service/src/application/tests/manager-plan-tools.checks.mjs) cover the default planning criterion that had stalled an initial run. The [visual tests](../scripts/check-visual-probe.mjs) distinguish blocked controls from transient timeouts. [Flow tests](../scripts/check-flow-probe.mjs) cover SVG controls and persistent instructions.

Claude returned a weekly quota error despite successful sign-in. [Failure classification](../scripts/test/phase8-acp-turn-result.test.mjs) and [reset-time tests](../service/src/domain/tests/agent-billing.checks.mjs) cover this refusal. The [runner](../app/src-tauri/scripts/benchmark-harness.mjs) stops subsequent cases on known account holds and on an initial permission refusal with no handoff or Task. Muse could not forward the brief under the unattended permission policy. Copilot reported an authorization failure. The series runner confirmed shutdown and left three cases unstarted. No comparable cross-provider timing is available.

## Latest merged improvements

| Change | Priority | Evidence |
| --- | --- | --- |
| Check interactive behavior in delivered work | 6, 12 | [Independent browser grading](../scripts/harness-features.mjs) and [offline comparisons](../scripts/test/harness-regression.test.mjs) |
| Count same-attempt repairs | 5, 12 | [Repair receipts and grader tests](../scripts/test/harness-repairs.test.mjs) distinguish assistance, replacement owners and missing evidence. |
| Separate first activity and provider delays | 2 | Recorded direct and proxy calls, overlapping tools, permission waits and timeouts |
| Prioritize longer chains by estimated duration | 4 | Two-slot simulation and live queue tests with historical and cold starts |
| Refresh knowledge from current files | 7 | Prepared checkout, saved Output and decision supersession tests |
| Select checks by verified inputs | 10 | Local, dependent and global edits compared against full runs |
| Enable eligible approvals by default in fresh benchmark projects | 3 | [Grant and opt-out tests](../scripts/test/harness-evaluation.test.mjs) cover fresh projects and existing decisions. Desktop defaults are unchanged. |
| Verify deliveries split between Git and saved Output | 12 | [Mixed delivery tests](../scripts/test/harness-evaluation.test.mjs) require the exact Task attempt and matching files. |

## Previous development round

| Change | Priority | Evidence |
| --- | --- | --- |
| Reuse matching permissions | 3 | Scoped command, slow host and first-use fixtures |
| Combine verified dependency files | 4 | Multi-source merge, conflict, hold and retry cases |
| Detect stalls and recover safely | 1, 2 | Native startup, model silence, polling and receipt checks |
| Flag weak visuals | 6 | Browser layout and Blender review fixtures |
| Playtest interactive deliveries | 6, 12 | Static browser replay and independent feature checks |

When closing an item, link the passing test or reproducible measurement in its row. Keep private project paths, raw agent logs and generated assets out of this file.
