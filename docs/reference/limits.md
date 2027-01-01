# Limits

Orchestra's retries, timeouts, sizes and capacities are adjustable. The defaults suit most projects. Change one when a project needs it: a very large repository, a slow local model or a long-running build.

You can set limits in three places.

| Where | Which limits | When changes apply |
| --- | --- | --- |
| **Settings → Token budget** | Project costs and tokens, Task tokens and request limits | At the next turn or execution |
| **Settings → Limits** | The 28 you're most likely to change | As each row says, usually from the limit's next use |
| `limits.json` in the Orchestra data folder | The other 108 | When Orchestra starts |

Only you can change limits. Limits that protect a contract, a stored record or security are fixed in code and aren't listed here.

## Model request size

Orchestra's OpenCode bridge accepts up to **64 MiB** per model request for projects saved as Game, Video or 3D model. Other projects, including projects without a saved type, get **16 MiB**. The bridge checks the encoded request, including images, message history and tool definitions. The same limits apply in Guided and One shot.

These limits apply to Ollama, OpenRouter, NVIDIA and custom model routes. The provider can set a lower limit. Task Output capacity, token budgets and the number of requests allowed per execution are separate.

See [Recovering from large requests](../concepts/recovery.md#when-a-model-request-is-too-large).

## Project budget

Open a project and choose **Settings → Token budget**. The shared budget is off by default. Enter a weighted token limit, a USD cost limit, or both. A blank field turns that limit off. Saving the first limit starts a new accounting period on this device. **Refresh usage** reads the latest totals.

The Manager, Task owners, helpers and retries draw from the same allowance. Retrying renews an individual Task allowance only. Once measured usage reaches either shared limit, Orchestra refuses new model turns in that project. Running turns, including concurrent helpers, can finish and exceed the limit. A reconnect can still read a previously accepted turn. Other projects keep running.

Cache reads count at 10%, rounded up per report. Recorded USD amounts include estimates where supplied. Usage reports without a price count toward the token limit. A provider that omits usage entirely contributes nothing to these counters. Native helpers running inside another model’s turn count only when their provider includes them in usage. This is a limit on starting new turns, so use the provider’s own billing controls for a hard spending cap.

To continue, increase the relevant limit or choose **Reset period** and confirm **Start new period**, then retry the work. Editing limits preserves usage. Resetting affects both counters and keeps the original usage history. Only a local human session can change these limits. Project archives do not transfer spending permissions.

## Task limits and provider quota

A Task that spends its token allowance pauses with its saved work. Open it in **Work → Token usage** and choose **Continue with … more** if you want to grant the current owner another allowance. Earlier usage stays in the project totals.

When the provider account runs out of quota, **Work → Recovery options** shows your choices. The provider sets any reset time. That time alone cannot restart the failed Task. With [Automatic Manager takeover](../concepts/recovery.md#automatic-manager-takeover) enabled for the project, an eligible Task can move to the Manager on a different account at the next recovery check. This uses the Manager’s quota and leaves the Task and project budgets in effect.

## Using `limits.json`

Create `%USERPROFILE%\.orchestra\limits.json` with only the keys you want to change, then restart Orchestra:

```json
{
  "// why": "Our monorepo is large and its build is slow.",
  "shellCommandSeconds": 300,
  "projectViewMegabytes": 16
}
```

- Values are whole numbers in the unit the limit names, such as seconds or MiB.
- A key that starts with `$` or `//` is a note and is ignored.
- Each entry is used or skipped on its own, so one typo never discards the rest. Orchestra skips:
  - an unknown key;
  - a key that belongs in **Settings → Limits**;
  - a value outside the allowed range;
  - a value equal to an earlier default, which keeps today's default.
- A file that isn't a JSON object is ignored as a whole.

## Limits in Settings

Change these in **Settings → Limits**. The **Takes effect** column says when a change applies.

### Retries and recovery

| Limit | Default | Range | Takes effect | What it controls |
| --- | --- | --- | --- | --- |
| **Retries of a Task without a result** | 2 retries | 0–10 | Applies from its next use | How many times the Agent may retry one Task with the same subagent before the Task delivers a result. |
| **Fresh-subagent takeovers of a Task** | 2 takeovers | 0–10 | Applies from its next use | How many times the Agent can hand a stalled Task to a fresh subagent before it delivers a result. |
| **Restarts of a Task by the Agent** | 1 restarts | 0–5 | Applies from its next use | How many times the Agent may restart one stuck Task as a fresh copy, whose retries and takeovers start over, before you decide how to go on. |
| **Task start attempts** | 3 attempts | 1–6 | Applies from its next use | How many times a Task's start is tried when the runtime or Git is briefly unavailable, waiting longer before each try. |
| **Corrections of an invalid Agent decision** | 3 corrections | 0–6 | Applies from its next use | How many times the Agent is asked to correct a decision Orchestra cannot accept before the turn is reported as failed. |
| **Automatic Agent wake-ups per failure** | 2 wake-ups | 0–6 | Applies from its next use | How many times the Agent is woken for the same unresolved failure before later notices wait for you. |
| **Automatic retries of a stopped Agent turn** | 3 retries | 0–6 | Applies from its next use | How many times the Agent's turn continues on its own after a rate limit, a model that stopped responding, a lost connection or an invalid decision, waiting 30 seconds, then 2 and 8 minutes. Then it waits for your Retry. |

### Time limits

| Limit | Default | Range | Takes effect | What it controls |
| --- | --- | --- | --- | --- |
| **Longest agent turn** | 24 hours | 1–72 | Applies from the next agent turn | The longest one Agent or subagent turn may run before it is stopped. |
| **Shell command timeout** | 120 seconds | 10–600 | Applies when an agent runtime next starts | How long a shell command of an OpenCode agent (OpenRouter, Ollama, NVIDIA or custom API) may run when it sets no timeout of its own. |
| **Agent runtime start timeout** | 90 seconds | 15–900 | Applies from its next use | How long Orchestra waits for a runtime to start or a native agent to acknowledge an active prompt. Queued prompts do not count. |
| **Git operation timeout** | 60 seconds | 10–1,800 | Applies from its next use | How long one Git command on the project may run. |
| **Longest Preview session** | 8 hours | 1–72 | Applies from its next use | How long one Preview may keep running. |
| **Decide by default after** | 10 minutes | 1–10,080 | Applies from its next use | How long a timed request waits for your answer. Eligible tool prompts default to **Allow this turn**. Manager takeover requests proceed on timeout only with **Automatic Manager takeover** enabled in the project. See [Timed decisions](../concepts/recovery.md#when-you-dont-answer). |

### What the agents see

| Limit | Default | Range | Takes effect | What it controls |
| --- | --- | --- | --- | --- |
| **Model requests per minute** | 60 requests | 1–10,000 | Applies from the next agent turn | The most model requests an OpenRouter, Ollama, NVIDIA or custom API execution sends in any rolling 60 seconds. A faster run waits for room; it is not stopped. |
| **Agent overview size** | 8 KiB | 4–64 | Applies from its next use | How much project state the Agent receives at the start of each turn. |
| **Agent detail read size** | 12 KiB | 8–128 | Applies from its next use | How much one detail read returns to the Agent, such as a Task or a section of project context. |
| **Your messages the Agent sees** | 4 messages | 1–20 | Applies from its next use | How many of your recent messages each Agent turn includes, besides the message that woke it. |
| **Subagent starting brief** | 64 KiB | 16–512 | Applies from the next agent turn | How much of a Task appears in the starting brief. Larger Tasks use the saved packet and paged context reads. |
| **Project memory records** | 128 records | 16–1,024 | Applies from its next use | How many project memory records the agents can draw on. |

### Files and attachments

| Limit | Default | Range | Takes effect | What it controls |
| --- | --- | --- | --- | --- |
| **Attachments per message** | 10 files | 1–50 | Applies from its next use | How many files one message can carry. |
| **Attachment size** | 30 MiB | 1–200 | Applies from its next use | The largest file a message can carry. |
| **Output media size** | 30 MiB | 1–128 | Applies from its next use | The largest image or PDF from Output or Inputs that Orchestra shows. |
| **Preview file size** | 32 MiB | 1–512 | Applies from its next use | The largest single file a Preview serves. |
| **Keep unused Task checkouts** | 24 hours (0 disables) | 0–8,760 | Applies from its next use | Archive unused closed Task checkouts after this many hours. Saved changes are preserved locally and restored before reuse. Active work and pending reviews are kept. Zero turns automatic cleanup off. |
| **Artifact text the agents read** | 64 KiB | 16–1,024 | Applies from its next use | How much text an agent reads from one artifact at a time. |

### Capacity

| Limit | Default | Range | Takes effect | What it controls |
| --- | --- | --- | --- | --- |
| **Subagents at once** | 6 subagents | 1–16 | Applies from its next use | How many subagent turns run at the same time in one project, including helpers that Orchestra starts. Later Tasks wait for a free slot, and helpers use only spare ones. |
| **Repository files indexed** | 10,000 files | 1,000–200,000 | Applies from its next use | How many files of the project repository are indexed for search. |
| **Repository size indexed** | 64 MiB | 16–2,048 | Applies from its next use | How much of the project repository is indexed for search. |

## Limits in `limits.json`

Set these in `limits.json`, using the key in the first column.

### Retries and recovery (file)

| Key | Default | Range | What it controls |
| --- | --- | --- | --- |
| `reportRepairAttempts` | 2 repairs | 0–6 | **Final report repairs.** Times a subagent is asked to repair a missing or malformed final report. |
| `repeatedReadsBeforeWarning` | 6 reads | 2–50 | **Repeated reads before a stop.** Changing results restart the count. For two or three alternating status checks, Orchestra counts complete rounds and requires matching results for every check. If a provider omits results, only consecutive identical calls count. |
| `overflowCompactionAttempts` | 1 attempts | 0–3 | **Context overflow compactions.** Compaction and continuation attempts within one OpenCode turn after its context overflows; zero disables recovery. |
| `customRequestRetries` | 2 retries | 0–6 | **Unidentified custom API request retries.** Extra tries of a custom API model request rejected with an unidentified HTTP 400 before any response is delivered. Uses the same model and conversation; zero disables recovery. |

### Time limits (file)

| Key | Default | Range | What it controls |
| --- | --- | --- | --- |
| `mcpOAuthLoginSeconds` | 600 seconds | 60–1,800 | **MCP browser sign-in.** How long an MCP OAuth browser sign-in may wait for consent. |
| `mcpOAuthHttpSeconds` | 30 seconds | 5–120 | **MCP OAuth network request.** Deadline for one OAuth metadata, registration or token request. |
| `runtimeStopSeconds` | 30 seconds | 5–120 | **Agent runtime stop confirmation.** How long Orchestra waits for verified native stop proof before replacing an agent runtime. Default 30 seconds. |
| `toolCallSeconds` | 120 seconds | 30–3,600 | **Tool call timeout.** How long one MCP tool call may run in OpenCode, Claude and Codex agents and the service transport. |
| `ollamaStartupWaitSeconds` | 600 seconds | 10–3,600 | **Wait for Ollama at startup.** How long to recheck a selected Ollama server that was unavailable at app startup, without blocking the app or starting model work. |
| `ollamaStartupPollSeconds` | 5 seconds | 1–60 | **Ollama startup check interval.** The delay between passive local-server checks while waiting for Ollama to start. |
| `modelIdleSeconds` | 600 seconds | 10–900 | **Model inactivity timeout.** How long model work, including quiet reasoning, may wait without a meaningful update, in every agent (ADR-373). Default 10 minutes. Tool execution has its own deadline. |
| `toolOpenMinutes` | 60 minutes | 5–1,440 | **Longest open tool call.** How long one tool call or shell command in Claude, Codex, Copilot or Muse may stay open before its turn stops for recovery. |
| `compactionSeconds` | 600 seconds | 15–900 | **Context compaction deadline.** How long context compaction may take in OpenCode, Claude or Codex. Default 10 minutes; progress never extends this deadline. |
| `backgroundCommandSeconds` | 1,800 seconds | 10–7,200 | **Background command deadline.** How long an owned pollable command may run; polling never extends it. |
| `commandYieldSeconds` | 10 seconds | 0–30 | **Command wait.** How long command execution or polling waits before returning its current state. |
| `checkoutGitCommandSeconds` | 30 seconds | 10–1,800 | **Task checkout Git command timeout.** How long one Git command saving a Task's work may run. |
| `mcpServerStartSeconds` | 55 seconds | 10–600 | **MCP server start timeout.** How long a bundled MCP server may take to start. |
| `playwrightSettleMs` | 150 ms | 100–500 | **Headless Playwright settle delay.** How long bundled Playwright waits after a hidden browser action for work to start. Visible windows, explicit waits and action and navigation deadlines keep their existing behavior. |
| `designRenderSeconds` | 60 seconds | 10–600 | **Design drawing time.** How long drawing one design's screens may take before it stops. |
| `designTargetMinutes` | 15 minutes | 1–120 | **Design view link lifetime.** How long a design view link an agent opens in its own browser stays valid. |
| `previewStartSeconds` | 20 seconds | 5–600 | **Preview start timeout.** How long a Preview server may take to start. |
| `previewReadinessSeconds` | 15 seconds | 5–600 | **Preview readiness timeout.** How long a started Preview may take to answer. |
| `imageGenerationSeconds` | 125 seconds | 30–900 | **Image generation timeout.** How long one generated image may take; the agent's tool waits fifteen seconds longer. |
| `desktopControlWaitSeconds` | 45 seconds | 5–600 | **Desktop control wait.** How long an agent waits for desktop control; kept under the tool call timeout. |
| `desktopHoldMinutes` | 10 minutes | 1–240 | **Desktop hold.** How long an agent keeps the desktop it took with take_desktop before Orchestra passes it to the next agent. |
| `consultationHours` | 24 hours | 1–72 | **Longest consultation.** How long one consultation may run. |
| `chatroomDeadlineMinutes` | 60 minutes | 5–1,440 | **Chatroom deadline horizon.** How far ahead a chatroom round's deadline may be set. |
| `approvalLifetimeDays` | 365 days | 1–3,650 | **Phase approval lifetime.** How long a phase approval request stays open. |
| `remoteQualificationMinutes` | 15 minutes | 1–120 | **Remote worker qualification timeout.** How long qualifying a remote worker may take. |
| `checkpointIntervalMinutes` | 30 minutes | 5–240 | **Longest stretch without a checkpoint.** How long a subagent may work before it is asked to save a checkpoint. |
| `researchRunMinutes` | 60 minutes | 5–1,440 | **Research run time limit.** The running time a new research run proposes before it pauses. |

### What the agents see (file)

| Key | Default | Range | What it controls |
| --- | --- | --- | --- |
| `executionRequestLimit` | 500 requests | 1–10,000 | **Model requests per execution.** Default model request ceiling for new executions. It counts requests only while the provider reports no token use, or every request when the token budget is off. Saved token-budget Settings take priority; choose Use limits.json or default there to use this value. |
| `modelOutputTokens` | 32,000 tokens | 1,024–200,000 | **Model output per response.** The most tokens one OpenCode model response may produce when the model reports no limit. |
| `assumedContextWindowTokens` | 250,000 tokens | 8,000–2,000,000 | **Context window when a model reports none.** The context window OpenCode assumes for a model that does not report one. |
| `commandOutputKib` | 64 KiB | 1–1,024 | **Command output retained.** How much output an owned pollable command retains as a readable tail. |
| `checkpointReserveTokens` | 4,096 tokens | 1,024–65,536 | **Tokens kept for a checkpoint.** Tokens a subagent keeps free to save a checkpoint. |
| `checkpointSteps` | 24 steps | 4–500 | **Steps between checkpoints.** Steps a subagent may take before it is asked to save a checkpoint. |
| `agentPlanOverviewKib` | 2 KiB | 1–16 | **Plan in the Agent overview.** How much of the plan the Agent's overview carries. |
| `planReadKib` | 12 KiB | 4–128 | **Plan read size.** How much one plan_read returns. |
| `agentOverviewOpenTasks` | 6 Tasks | 1–50 | **Open Tasks named in the overview.** Open Tasks the Agent's overview names; the rest are counted. |
| `agentOverviewProfiles` | 8 profiles | 1–50 | **Profiles named in the overview.** Subagent profiles the Agent's overview names. |
| `agentOverviewEndedRequests` | 4 requests | 1–20 | **Ended requests in the overview.** Ended requests one review turn shows. |
| `agentOverviewReviewResults` | 16 results | 1–100 | **Results listed for review.** Results awaiting batched review that the overview lists. |
| `agentOverviewDiagrams` | 8 diagrams | 1–50 | **Diagrams named in the overview.** Diagrams the Agent's overview names. |
| `agentOverviewDesigns` | 8 designs | 1–50 | **Designs named in the overview.** Designs the Agent's overview names. |
| `agentOverviewTitleCharacters` | 160 characters | 40–1,000 | **Titles in the overview.** How much of each Task title the overview shows. |
| `agentOverviewWaitCharacters` | 240 characters | 40–2,000 | **Wait reasons in the overview.** How much of each wait reason the overview shows. |
| `agentOverviewArtifacts` | 6 artifacts | 1–50 | **Artifacts named in the overview.** Newest artifacts the overview names. |
| `agentOverviewArtifactTitleCharacters` | 48 characters | 16–400 | **Artifact titles in the overview.** How much of each artifact title the overview shows. |
| `agentOverviewArtifactKib` | 1 KiB | 1–16 | **Artifact block in the overview.** How much the overview's artifact block may take. |
| `replyExcerptCharacters` | 240 characters | 40–4,000 | **Quoted text excerpt.** Maximum length of a quoted message or Task result excerpt in an overview or handoff. |
| `taskDiagramCount` | 4 diagrams | 1–20 | **Diagrams sent with a Task.** Cited diagrams sent with one Task. |
| `taskDiagramKib` | 12 KiB | 2–128 | **Diagram outlines sent with a Task.** How much of the cited diagrams' outlines one Task carries. |
| `taskDesignCount` | 2 designs | 1–10 | **Designs sent with a Task.** Cited designs sent with one Task. |
| `taskDesignKib` | 12 KiB | 2–128 | **Design outlines sent with a Task.** How much of the cited designs' outlines one Task carries. |
| `taskInputCount` | 10 files | 1–50 | **Inputs sent with a Task.** Cited files you gave the project that one Task receives. |
| `projectMemoryCharacters` | 131,072 characters | 16,384–2,097,152 | **Project memory size.** How much project memory text the agents can draw on. |
| `observedFactItems` | 64 facts | 8–1,024 | **Orchestra-observed facts.** Facts Orchestra observed that the agents can draw on. |
| `observedFactCharacters` | 65,536 characters | 8,192–1,048,576 | **Orchestra-observed facts size.** How much text those observed facts may take. |
| `memoryBriefKib` | 4 KiB | 1–64 | **Relevant-memory brief.** Maximum size of each memory brief or linked Task handoff. |
| `memoryBriefRecords` | 4 records | 1–32 | **Relevant-memory records.** Records in a memory brief, or entries per category in each linked Task result. |
| `subagentRelatedDetailKib` | 24 KiB | 8–256 | **Related work detail.** How much detail about one related Task a subagent reads. |
| `subagentRelatedTasks` | 40 Tasks | 5–500 | **Related Tasks listed.** Related Tasks listed to a subagent. |
| `continuityOlderPlans` | 4 plans | 1–32 | **Older plans the agents keep in view.** Older plans carried in a subagent's project context. |
| `continuityRecentConsultations` | 4 consultations | 1–32 | **Recent consultations kept in view.** Recently completed consultations carried in a subagent's project context. |
| `continuityConsultations` | 32 consultations | 32–256 | **Open consultations kept in view.** Open or dissenting consultations a subagent's project context may carry. |
| `continuityVersionHistory` | 24 entries | 4–256 | **Version history kept in view.** Requirement and plan history entries carried in a subagent's project context. |
| `repositoryCandidates` | 32 results | 4–256 | **Repository results listed.** Recent repository results listed in a subagent's project context. |
| `repositoryIndexKib` | 16 KiB | 4–256 | **Repository index size.** How large the repository index in a subagent's project context may be. |

### Files and attachments (file)

| Key | Default | Range | What it controls |
| --- | --- | --- | --- |
| `mcpResponseMegabytes` | 8 MiB | 1–32 | **Live MCP response.** Largest response returned through live MCP discovery and calls. |
| `mcpSkillFileKib` | 512 KiB | 16–4,096 | **MCP skill file.** Largest individual companion skill file read into the local cache. |
| `promptAttachmentMegabytes` | 100 MiB | 10–2,000 | **All attachments in one prompt.** How much all attachments in one agent prompt may add up to. |
| `attachmentPreviewMegabytes` | 4 MiB | 1–64 | **Attachment preview size.** The largest image attachment previewed in the conversation. |
| `outputPreviewMegabytes` | 1 MiB | 1–16 | **Text preview size.** How much of a text file from Output or Attachments a preview shows. |
| `outputVerificationMegabytes` | 256 MiB | 64–4,096 | **Saved Output verification.** How much data Orchestra can stream to verify one saved Task Output revision. This does not change the size limits for new workspace captures or individual media previews. |
| `generatedImageMegabytes` | 6 MiB | 1–64 | **Generated image size.** The largest generated image Orchestra accepts. |
| `browserScreenshotMegabytes` | 4 MiB | 1–64 | **Browser test screenshot size.** The largest screenshot from an agent's browser test that Orchestra keeps for review. |
| `designImageMegabytes` | 8 MiB | 1–64 | **Design screen image size.** The largest image of one design screen that Orchestra draws and keeps. |
| `artifactsPerPage` | 50 artifacts | 10–500 | **Artifacts per list page.** Artifacts one artifact_list page returns. |
| `filesPerArtifact` | 200 files | 10–5,000 | **Files listed per artifact.** Files listed for one delivered artifact. |

### Capacity (file)

When several Tasks are ready, resumed work goes first. New starts with the same priority favor the dependency chain expected to take the longest. Without comparable history, Orchestra counts remaining steps. Ties favor more direct dependents, then arrival order. Independent work can use free slots while another Task waits for a resource.

Orchestra estimates heavy work from the assignment, including descriptions such as `CPU-intensive`, `GPU-intensive` and `memory-intensive`. The scheduling limits below apply across projects to local Task turns and Orchestra-managed helpers. They govern scheduling and do not cap what a process can use. A human-directed turn starts immediately and counts toward capacity.

After two consecutive readings below either reserve or at or above the GPU threshold, Orchestra schedules heavy local work one turn at a time. Running Tasks keep their slots. Ordinary Tasks can still start. For each affected resource, two readings with enough headroom lift its restriction. RAM and disk need 25% above the reserve. GPU activity needs to fall at least 10 percentage points below the threshold.

If a sensor stops reporting, two missed readings release its hold. When GPU activity is high or unavailable, supported Chromium design previews use software rendering. This setting does not change the graphics driver or force third-party tools such as Blender to run on the CPU.

| Key | Default | Range | What it controls |
| --- | --- | --- | --- |
| `mcpSkillCatalogEntries` | 128 skills | 1–1,024 | **MCP skill catalog.** Most skills indexed for one MCP connection. |
| `backgroundCommandCount` | 8 commands | 1–32 | **Concurrent background commands.** How many owned pollable commands one Task runtime may run at once. |
| `commandSessionCount` | 128 commands | 8–512 | **Command sessions retained.** How many command receipts one Task runtime retains before refusing new commands. |
| `taskCheckoutCleanupMinutes` | 15 minutes | 1–1,440 | **Task checkout cleanup interval.** How often the single background worker considers old closed Task checkouts. Cleanup never delays app startup. |
| `taskCheckoutCleanupBatch` | 4 checkouts | 1–100 | **Task checkouts per cleanup pass.** The most old checkout groups considered in one background pass across all projects. |
| `taskCheckoutProbeSeconds` | 45 seconds | 1–60 | **Checkout use observation deadline.** How long cleanup waits for the read-only native directory and process checks. An uncertain observation keeps the checkout. |
| `hostSampleSeconds` | 10 seconds | 3–60 | How often Orchestra checks free RAM, free disk space and GPU activity while it has work to schedule. |
| `hostMemoryReserveMiB` | 2,048 MiB | 128–65,536 | Free RAM to keep available when scheduling additional heavy work. |
| `hostDiskReserveMiB` | 4,096 MiB | 128–1,048,576 | Free space to keep available on the volume containing Orchestra’s data. |
| `hostGpuBusyPercent` | 90% | 50–100 | Utilization of the busiest GPU engine that triggers a slowdown. |
| `cpuHeavyTurns` | 2 turns | 1–32 | **CPU-intensive work.** Heavy builds and video encoding can use up to one turn per two available logical processors, with at least one turn. |
| `gpuHeavyTurns` | 1 turn | 1–8 | **GPU-intensive work.** Blender renders and local image-to-3D jobs share this limit. |
| `memoryHeavyTurns` | 2 turns | 1–16 | **Memory-intensive work.** The first turn can always run. Each additional turn needs 4 GiB of free RAM at admission. |
| `localModelTurns` | 1 turns | 1–8 | **Turns at once on a local model server.** Subagent turns that can run at the same time on one local or network model server. All projects in the service share that server's limit. Other servers can still run work. |
| `previewTaskSessions` | 16 Previews | 1–64 | **Task Previews at once.** How many Tasks' own Managed Previews run at the same time across projects. A Task's Preview stops when its attempt ends. |
| `checkoutFiles` | 10,000 files | 10,000–200,000 | **Files in a project checkout.** Files read for folder imports, copied materialization and bounded Code views. Native local Git candidate admission and Task completion do not use this snapshot count. It can be raised, never lowered. |
| `checkoutTreeMegabytes` | 64 MiB | 64–4,096 | **Checkout capture size.** Aggregate file bytes read for folder imports, copied-checkout materialization and Code folder views/searches. Native local Git submissions and Task completion do not use this limit. It can be raised, never lowered. |
| `checkoutFileMegabytes` | 30 MiB | 30–512 | **Single file in a checkout.** The largest single file Orchestra reads from a checkout. It can be raised, never lowered. |
| `gitHistoryMegabytes` | 256 MiB | 256–8,192 | **Git history copied.** How much new Git object data Orchestra copies in one transfer. Already retained history and hard-linked local inspection objects do not use this budget. It can be raised, never lowered. |
| `textSearchFiles` | 2,000 files | 100–100,000 | **Files a text search scans.** How many files one text search scans. |
| `textSearchFileMegabytes` | 1 MiB | 1–64 | **Largest file a text search scans.** The largest file a text search reads. |
| `textSearchTotalMegabytes` | 16 MiB | 1–1,024 | **Text a search scans in total.** How much text one text search reads in total. |
| `chatHistoryPage` | 200 messages | 50–1,000 | **Messages the conversation loads first.** Conversation messages loaded when a project opens; earlier ones load as you scroll. |
| `projectViewMegabytes` | 8 MiB | 2–24 | **Project view size.** How much one project view carries. Past it, the oldest messages and Tasks load only when you open them. |
| `researchRunAttempts` | 20 attempts | 1–500 | **Research run attempts.** The experiment attempts a new research run proposes before it pauses. |

### Diagnostic logs (file)

| Key | Default | Range | What it controls |
| --- | --- | --- | --- |
| `logRetentionDays` | 7 days | 1–90 | **Keep diagnostic logs for.** How long Orchestra keeps its diagnostic log records. |
| `logGenerations` | 7 files | 1–30 | **Diagnostic log files kept.** Closed diagnostic log files kept. |
| `logMegabytes` | 16 MiB | 4–1,024 | **Diagnostic log size.** How much diagnostic log the service keeps. |

## Related pages

- [Recovery](../concepts/recovery.md): how the retry limits are used.
- [Settings](settings.md): every Settings tab.
- [Data and storage](data-and-storage.md): where `limits.json` lives.

The tables on this page are generated from [`service/src/domain/adjustable-limits.ts`](../../service/src/domain/adjustable-limits.ts).
