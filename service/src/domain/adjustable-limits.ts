/**
 * ADR-327: one registry of the limits a person may adjust. The main ones are set in Settings and stored as a
 * versioned settings record; the rest are set in limits.json in the Orchestra data folder. Every other limit
 * stays fixed in code because it protects the service or a contract. Values are whole numbers in the unit
 * each limit names, so the file reads naturally ("shellCommandSeconds": 300); use sites convert with the
 * helpers below.
 */

/** How a value is counted; time and size units convert to milliseconds and bytes at the use site. */
export type AdjustableLimitUnit = "count" | "milliseconds" | "seconds" | "minutes" | "hours" | "days" | "KiB" | "MiB" | "tokens" | "characters";
/** Where a person changes the limit. */
export type AdjustableLimitSource = "settings" | "file";
/** The Settings section a limit belongs to. */
export type AdjustableLimitGroup = "recovery" | "time" | "context" | "files" | "capacity" | "logs";
/** When a change takes effect: the next use, the next agent turn, the next runtime start, or the next Orchestra start. */
export type AdjustableLimitApplies = "nextUse" | "nextTurn" | "nextRuntimeStart" | "nextStart";

export interface AdjustableLimitDefinition {
  readonly label: string;
  readonly description: string;
  readonly group: AdjustableLimitGroup;
  readonly unit: AdjustableLimitUnit;
  /** What the number counts, in the words the Settings field shows after it. */
  readonly unitLabel: string;
  readonly default: number;
  readonly minimum: number;
  readonly maximum: number;
  readonly source: AdjustableLimitSource;
  readonly applies: AdjustableLimitApplies;
  /**
   * ADR-338: defaults this limit had before. A limits.json value equal to one was usually pinned by a pasted template, so
   * today's default applies instead. When a file limit's default changes, add the old one here.
   */
  readonly formerDefaults?: readonly number[];
}

/** Settings limits apply from their next use; file limits are read when Orchestra starts. */
const settings = (group: AdjustableLimitGroup, label: string, description: string, unit: AdjustableLimitUnit, unitLabel: string,
  value: number, minimum: number, maximum: number, applies: AdjustableLimitApplies = "nextUse"): AdjustableLimitDefinition =>
  ({ label, description, group, unit, unitLabel, default: value, minimum, maximum, source: "settings", applies });
const file = (group: AdjustableLimitGroup, label: string, description: string, unit: AdjustableLimitUnit, unitLabel: string,
  value: number, minimum: number, maximum: number, applies: AdjustableLimitApplies = "nextStart"): AdjustableLimitDefinition =>
  ({ label, description, group, unit, unitLabel, default: value, minimum, maximum, source: "file", applies });

/** All configurable limits and their defaults. The registry specifies units and valid ranges for each setting. */
export const ADJUSTABLE_LIMITS = {
  mcpResponseMegabytes: file("files", "Live MCP response", "Largest response returned through live MCP discovery and calls.", "MiB", "MiB", 8, 1, 32),
  mcpOAuthLoginSeconds: file("time", "MCP browser sign-in", "How long an MCP OAuth browser sign-in may wait for consent.", "seconds", "seconds", 600, 60, 1800),
  mcpOAuthHttpSeconds: file("time", "MCP OAuth network request", "Deadline for one OAuth metadata, registration or token request.", "seconds", "seconds", 30, 5, 120),
  mcpSkillFileKib: file("files", "MCP skill file", "Largest individual companion skill file read into the local cache.", "KiB", "KiB", 512, 16, 4096),
  mcpSkillCatalogEntries: file("capacity", "MCP skill catalog", "Most skills indexed for one MCP connection.", "count", "skills", 128, 1, 1024),
  // ---- Settings: recovery
  // ADR-253: each retry replays a full provider turn and every failure wakes the Agent, so retries without a submission are bounded.
  taskRetries: settings("recovery", "Retries of a Task without a result",
    "How many times the Agent may retry one Task with the same subagent before the Task delivers a result.", "count", "retries", 2, 0, 10),
  // ADR-319: a takeover spawns a fresh subagent with its own retries; this bound keeps the executions per Task bounded.
  taskTakeovers: settings("recovery", "Fresh-subagent takeovers of a Task",
    "How many times the Agent can hand a stalled Task to a fresh subagent before it delivers a result.", "count", "takeovers", 2, 0, 10),
  // ADR-374: the copy starts every step over, so the Agent's restarts are bounded and a Task that keeps
  // failing comes to you.
  taskRestarts: settings("recovery", "Restarts of a Task by the Agent",
    "How many times the Agent may restart one stuck Task as a fresh copy, whose retries and takeovers start over, before you decide how to go on.",
    "count", "restarts", 1, 0, 5),
  taskStartAttempts: settings("recovery", "Task start attempts",
    "How many times a Task's start is tried when the runtime or Git is briefly unavailable, waiting longer before each try.", "count", "attempts", 3, 1, 6),
  agentDecisionCorrections: settings("recovery", "Corrections of an invalid Agent decision",
    "How many times the Agent is asked to correct a decision Orchestra cannot accept before the turn is reported as failed.", "count", "corrections", 3, 0, 6),
  agentRecoveryWakeups: settings("recovery", "Automatic Agent wake-ups per failure",
    "How many times the Agent is woken for the same unresolved failure before later notices wait for you.", "count", "wake-ups", 2, 0, 6),
  // ADR-373: a passing rate limit, a silent model or a lost connection no longer leaves the project idle
  // until you retry.
  agentTurnRetries: settings("recovery", "Automatic retries of a stopped Agent turn",
    "How many times the Agent's turn continues on its own after a rate limit, a model that stopped responding, a lost connection or an invalid decision, waiting 30 seconds, then 2 and 8 minutes. Then it waits for your Retry.",
    "count", "retries", 3, 0, 6),
  // ---- Settings: time
  turnHours: settings("time", "Longest agent turn",
    "The longest one Agent or subagent turn may run before it is stopped.", "hours", "hours", 24, 1, 72, "nextTurn"),
  shellCommandSeconds: settings("time", "Shell command timeout",
    "How long a shell command of an OpenCode agent (OpenRouter, Ollama, NVIDIA or custom API) may run when it sets no timeout of its own.",
    "seconds", "seconds", 120, 10, 600, "nextRuntimeStart"),
  runtimeStartSeconds: settings("time", "Agent runtime start timeout",
    "How long Orchestra waits for a runtime to start or a native agent to acknowledge an active prompt. Queued prompts do not count.", "seconds", "seconds", 90, 15, 900),
  gitOperationSeconds: settings("time", "Git operation timeout",
    "How long one Git command on the project may run.", "seconds", "seconds", 60, 10, 1800),
  previewSessionHours: settings("time", "Longest Preview session",
    "How long one Preview may keep running.", "hours", "hours", 8, 1, 72),
  // Only requests eligible for a timed decision use this limit.
  humanWaitMinutes: settings("time", "Decide by default after",
    "Wait before applying a timed decision. Eligible tool prompts allow the current turn. A Manager takeover request needs Automatic Manager takeover on in that project to proceed on timeout.",
    "minutes", "minutes", 10, 1, 10_080),
  // ---- Settings: what the agents see
  executionRequestsPerMinute: settings("context", "Model requests per minute",
    "The most model requests an OpenRouter, Ollama, NVIDIA or custom API execution sends in any rolling 60 seconds. A faster run waits for room; it is not stopped.",
    "count", "requests", 60, 1, 10_000, "nextTurn"),
  agentOverviewKib: settings("context", "Agent overview size",
    "How much project state the Agent receives at the start of each turn.", "KiB", "KiB", 8, 4, 64),
  agentDetailKib: settings("context", "Agent detail read size",
    "How much one detail read returns to the Agent, such as a Task or a section of project context.", "KiB", "KiB", 12, 8, 128),
  agentConversationMessages: settings("context", "Your messages the Agent sees",
    "How many of your recent messages each Agent turn includes, besides the message that woke it.", "count", "messages", 4, 1, 20),
  subagentContextKib: settings("context", "Subagent starting brief",
    "How much of a Task appears in the starting brief. Larger Tasks use the saved packet and paged context reads.", "KiB", "KiB", 64, 16, 512, "nextTurn"),
  projectMemoryItems: settings("context", "Project memory records",
    "How many project memory records the agents can draw on.", "count", "records", 128, 16, 1024),
  // ---- Settings: files and attachments
  attachmentsPerMessage: settings("files", "Attachments per message",
    "How many files one message can carry.", "count", "files", 10, 1, 50),
  attachmentMegabytes: settings("files", "Attachment size",
    "The largest file a message can carry.", "MiB", "MiB", 30, 1, 200),
  outputMediaMegabytes: settings("files", "Output media size",
    "The largest image, PDF, recording, video or 3D model Orchestra can preview.", "MiB", "MiB", 30, 1, 128),
  previewAssetMegabytes: settings("files", "Preview file size",
    "The largest single file a Preview serves.", "MiB", "MiB", 32, 1, 512),
  taskCheckoutRetentionHours: settings("files", "Keep unused Task checkouts",
    "Archive unused closed Task checkouts after this many hours. Saved changes are preserved locally and restored before reuse. Active work and pending reviews are kept. Zero turns automatic cleanup off.",
    "hours", "hours (0 disables)", 24, 0, 8760),
  artifactReadKib: settings("files", "Artifact text the agents read",
    "How much text an agent reads from one artifact at a time.", "KiB", "KiB", 64, 16, 1024),
  // ---- Settings: capacity
  parallelSubagents: settings("capacity", "Subagents at once",
    "How many subagent turns run at the same time in one project. Later Tasks wait for a free slot.", "count", "subagents", 6, 1, 16),
  repositoryFiles: settings("capacity", "Repository files indexed",
    "How many files of the project repository are indexed for search.", "count", "files", 10_000, 1_000, 200_000),
  repositoryMegabytes: settings("capacity", "Repository size indexed",
    "How much of the project repository is indexed for search.", "MiB", "MiB", 64, 16, 2048),

  // ---- limits.json: recovery
  reportRepairAttempts: file("recovery", "Final report repairs", "Times a subagent is asked to repair a missing or malformed final report.", "count", "repairs", 2, 0, 6),
  repeatedReadsBeforeWarning: file("recovery", "Repeated reads before a stop", "Identical reads or complete rounds of two or three status checks that stop a turn. Changing results restart the count.", "count", "reads", 6, 2, 50),
  overflowCompactionAttempts: file("recovery", "Context overflow compactions", "Compaction and continuation attempts within one OpenCode turn after its context overflows; zero disables recovery.", "count", "attempts", 1, 0, 3),
  customRequestRetries: file("recovery", "Unidentified custom API request retries", "Extra tries of a custom API model request rejected with an unidentified HTTP 400 before any response is delivered. Uses the same model and conversation; zero disables recovery.", "count", "retries", 2, 0, 6),
  // ---- limits.json: time
  runtimeStopSeconds: file("time", "Agent runtime stop confirmation", "How long Orchestra waits for verified native stop proof before replacing an agent runtime. Default 30 seconds.", "seconds", "seconds", 30, 5, 120),
  // ADR-261/262: an MCP tool call may first wait for a starting bundled server (ADR-254) or for desktop control (ADR-255).
  toolCallSeconds: file("time", "Tool call timeout", "How long one MCP tool call may run in OpenCode, Claude and Codex agents and the service transport.", "seconds", "seconds", 120, 30, 3600),
  ollamaStartupWaitSeconds: file("time", "Wait for Ollama at startup", "How long to recheck a selected Ollama server that was unavailable at app startup, without blocking the app or starting model work.", "seconds", "seconds", 600, 10, 3600),
  ollamaStartupPollSeconds: file("time", "Ollama startup check interval", "The delay between passive local-server checks while waiting for Ollama to start.", "seconds", "seconds", 5, 1, 60),
  modelIdleSeconds: { ...file("time", "Model inactivity timeout", "How long model work, including quiet reasoning, may wait without a meaningful update, in every agent (ADR-373). Default 10 minutes. Tool execution has its own deadline.", "seconds", "seconds", 600, 10, 900), formerDefaults: [120] },
  // ADR-373: a stuck tool call ends its turn at this ceiling instead of the longest-turn limit.
  toolOpenMinutes: file("time", "Longest open tool call", "How long one tool call or shell command in Claude, Codex, Copilot or Muse may stay open before its turn stops for recovery.", "minutes", "minutes", 60, 5, 1440),
  compactionSeconds: { ...file("time", "Context compaction deadline", "How long context compaction may take in OpenCode, Claude or Codex. Default 10 minutes; progress never extends this deadline.", "seconds", "seconds", 600, 15, 900), formerDefaults: [180] },
  backgroundCommandSeconds: file("time", "Background command deadline", "How long an owned pollable command may run; polling never extends it.", "seconds", "seconds", 1800, 10, 7200),
  commandYieldSeconds: file("time", "Command wait", "How long command execution or polling waits before returning its current state.", "seconds", "seconds", 10, 0, 30),
  checkoutGitCommandSeconds: file("time", "Task checkout Git command timeout", "How long one Git command saving a Task's work may run.", "seconds", "seconds", 30, 10, 1800),
  mcpServerStartSeconds: file("time", "MCP server start timeout", "How long a bundled MCP server may take to start.", "seconds", "seconds", 55, 10, 600),
  playwrightSettleMs: file("time", "Headless Playwright settle delay",
    "How long bundled Playwright waits after each headless browser action for triggered work to start. Explicit waits and action and navigation deadlines are unchanged.",
    "milliseconds", "ms", 150, 100, 500),
  // ADR-366: drawing a design's screens, and the design view links agents open in their own browser.
  designRenderSeconds: file("time", "Design drawing time", "How long drawing one design's screens may take before it stops.", "seconds", "seconds", 60, 10, 600),
  designTargetMinutes: file("time", "Design view link lifetime", "How long a design view link an agent opens in its own browser stays valid.", "minutes", "minutes", 15, 1, 120),
  previewStartSeconds: file("time", "Preview start timeout", "How long a Preview server may take to start.", "seconds", "seconds", 20, 5, 600),
  previewReadinessSeconds: file("time", "Preview readiness timeout", "How long a started Preview may take to answer.", "seconds", "seconds", 15, 5, 600),
  imageGenerationSeconds: file("time", "Image generation timeout", "How long one generated image may take; the agent's tool waits fifteen seconds longer.", "seconds", "seconds", 125, 30, 900),
  desktopControlWaitSeconds: file("time", "Desktop control wait", "How long an agent waits for desktop control; kept under the tool call timeout.", "seconds", "seconds", 45, 5, 600),
  // ADR-410: a desktop an agent took for its own tools passes to the next agent after this long.
  desktopHoldMinutes: file("time", "Desktop hold", "How long an agent keeps the desktop it took with take_desktop before Orchestra passes it to the next agent.", "minutes", "minutes", 10, 1, 240),
  consultationHours: file("time", "Longest consultation", "How long one consultation may run.", "hours", "hours", 24, 1, 72),
  chatroomDeadlineMinutes: file("time", "Chatroom deadline horizon", "How far ahead a chatroom round's deadline may be set.", "minutes", "minutes", 60, 5, 1440),
  approvalLifetimeDays: file("time", "Phase approval lifetime", "How long a phase approval request stays open.", "days", "days", 365, 1, 3650),
  remoteQualificationMinutes: file("time", "Remote worker qualification timeout", "How long qualifying a remote worker may take.", "minutes", "minutes", 15, 1, 120),
  checkpointIntervalMinutes: file("time", "Longest stretch without a checkpoint", "How long a subagent may work before it is asked to save a checkpoint.", "minutes", "minutes", 30, 5, 240),
  // ---- limits.json: tokens
  executionRequestLimit: file("context", "Model requests per execution", "Default model request ceiling for new executions. It counts requests only while the provider reports no token use, or every request when the token budget is off. Saved token-budget Settings take priority; choose Use limits.json or default there to use this value.", "count", "requests", 500, 1, 10_000),
  modelOutputTokens: file("context", "Model output per response", "The most tokens one OpenCode model response may produce when the model reports no limit.", "tokens", "tokens", 32_000, 1_024, 200_000),
  // ADR-261: OpenCode compacts only against a known context limit, so a model that reports none still compacts instead of growing until the provider refuses it.
  assumedContextWindowTokens: file("context", "Context window when a model reports none", "The context window OpenCode assumes for a model that does not report one.", "tokens", "tokens", 250_000, 8_000, 2_000_000),
  commandOutputKib: file("context", "Command output retained", "How much output an owned pollable command retains as a readable tail.", "KiB", "KiB", 64, 1, 1024),
  backgroundCommandCount: file("capacity", "Concurrent background commands", "How many owned pollable commands one Task runtime may run at once.", "count", "commands", 8, 1, 32),
  commandSessionCount: file("capacity", "Command sessions retained", "How many command receipts one Task runtime retains before refusing new commands.", "count", "commands", 128, 8, 512),
  checkpointReserveTokens: file("context", "Tokens kept for a checkpoint", "Tokens a subagent keeps free to save a checkpoint.", "tokens", "tokens", 4_096, 1_024, 65_536),
  checkpointSteps: file("context", "Steps between checkpoints", "Steps a subagent may take before it is asked to save a checkpoint.", "count", "steps", 24, 4, 500),
  // ---- limits.json: what the agents see
  agentPlanOverviewKib: file("context", "Plan in the Agent overview", "How much of the plan the Agent's overview carries.", "KiB", "KiB", 2, 1, 16),
  planReadKib: file("context", "Plan read size", "How much one plan_read returns.", "KiB", "KiB", 12, 4, 128),
  agentOverviewOpenTasks: file("context", "Open Tasks named in the overview", "Open Tasks the Agent's overview names; the rest are counted.", "count", "Tasks", 6, 1, 50),
  agentOverviewProfiles: file("context", "Profiles named in the overview", "Subagent profiles the Agent's overview names.", "count", "profiles", 8, 1, 50),
  agentOverviewEndedRequests: file("context", "Ended requests in the overview", "Ended requests one review turn shows.", "count", "requests", 4, 1, 20),
  agentOverviewReviewResults: file("context", "Results listed for review", "Results awaiting batched review that the overview lists.", "count", "results", 16, 1, 100),
  agentOverviewDiagrams: file("context", "Diagrams named in the overview", "Diagrams the Agent's overview names.", "count", "diagrams", 8, 1, 50),
  agentOverviewDesigns: file("context", "Designs named in the overview", "Designs the Agent's overview names.", "count", "designs", 8, 1, 50),
  agentOverviewTitleCharacters: file("context", "Titles in the overview", "How much of each Task title the overview shows.", "characters", "characters", 160, 40, 1_000),
  agentOverviewWaitCharacters: file("context", "Wait reasons in the overview", "How much of each wait reason the overview shows.", "characters", "characters", 240, 40, 2_000),
  agentOverviewArtifacts: file("context", "Artifacts named in the overview", "Newest artifacts the overview names.", "count", "artifacts", 6, 1, 50),
  agentOverviewArtifactTitleCharacters: file("context", "Artifact titles in the overview", "How much of each artifact title the overview shows.", "characters", "characters", 48, 16, 400),
  agentOverviewArtifactKib: file("context", "Artifact block in the overview", "How much the overview's artifact block may take.", "KiB", "KiB", 1, 1, 16),
  replyExcerptCharacters: file("context", "Quoted text excerpt", "Maximum length of a quoted message or Task result excerpt in an overview or handoff.", "characters", "characters", 240, 40, 4_000),
  // ADR-315: a Task carries only a few cited diagrams' outlines, so its starting context stays within budget.
  taskDiagramCount: file("context", "Diagrams sent with a Task", "Cited diagrams sent with one Task.", "count", "diagrams", 4, 1, 20),
  taskDiagramKib: file("context", "Diagram outlines sent with a Task", "How much of the cited diagrams' outlines one Task carries.", "KiB", "KiB", 12, 2, 128),
  // ADR-360 step 3: likewise for the designs a Task cites.
  taskDesignCount: file("context", "Designs sent with a Task", "Cited designs sent with one Task.", "count", "designs", 2, 1, 10),
  taskDesignKib: file("context", "Design outlines sent with a Task", "How much of the cited designs' outlines one Task carries.", "KiB", "KiB", 12, 2, 128),
  // ADR-420: and for the files you gave the project that a Task cites by artifact path.
  taskInputCount: file("context", "Inputs sent with a Task", "Cited files you gave the project that one Task receives.", "count", "files", 10, 1, 50),
  projectMemoryCharacters: file("context", "Project memory size", "How much project memory text the agents can draw on.", "characters", "characters", 131_072, 16_384, 2_097_152),
  observedFactItems: file("context", "Orchestra-observed facts", "Facts Orchestra observed that the agents can draw on.", "count", "facts", 64, 8, 1_024),
  observedFactCharacters: file("context", "Orchestra-observed facts size", "How much text those observed facts may take.", "characters", "characters", 65_536, 8_192, 1_048_576),
  memoryBriefKib: file("context", "Relevant-memory brief", "Maximum size of each memory brief or linked Task handoff.", "KiB", "KiB", 4, 1, 64),
  memoryBriefRecords: file("context", "Relevant-memory records", "Records in a memory brief, or entries per category in each linked Task result.", "count", "records", 4, 1, 32),
  subagentRelatedDetailKib: file("context", "Related work detail", "How much detail about one related Task a subagent reads.", "KiB", "KiB", 24, 8, 256),
  subagentRelatedTasks: file("context", "Related Tasks listed", "Related Tasks listed to a subagent.", "count", "Tasks", 40, 5, 500),
  continuityOlderPlans: file("context", "Older plans the agents keep in view", "Older plans carried in a subagent's project context.", "count", "plans", 4, 1, 32),
  continuityRecentConsultations: file("context", "Recent consultations kept in view", "Recently completed consultations carried in a subagent's project context.", "count", "consultations", 4, 1, 32),
  continuityConsultations: file("context", "Open consultations kept in view", "Open or dissenting consultations a subagent's project context may carry.", "count", "consultations", 32, 32, 256),
  continuityVersionHistory: file("context", "Version history kept in view", "Requirement and plan history entries carried in a subagent's project context.", "count", "entries", 24, 4, 256),
  repositoryCandidates: file("context", "Repository results listed", "Recent repository results listed in a subagent's project context.", "count", "results", 32, 4, 256),
  repositoryIndexKib: file("context", "Repository index size", "How large the repository index in a subagent's project context may be.", "KiB", "KiB", 16, 4, 256),
  // ---- limits.json: files and attachments
  promptAttachmentMegabytes: file("files", "All attachments in one prompt", "How much all attachments in one agent prompt may add up to.", "MiB", "MiB", 100, 10, 2_000),
  attachmentPreviewMegabytes: file("files", "Attachment preview size", "The largest image attachment previewed in the conversation.", "MiB", "MiB", 4, 1, 64),
  outputPreviewMegabytes: file("files", "Text preview size", "How much of a text file from Output or Attachments a preview shows.", "MiB", "MiB", 1, 1, 16),
  outputVerificationMegabytes: file("files", "Saved Output verification", "How much data Orchestra can stream to verify one saved Task Output revision. This does not change the size limits for new workspace captures or individual media previews.", "MiB", "MiB", 256, 64, 4_096),
  generatedImageMegabytes: file("files", "Generated image size", "The largest generated image Orchestra accepts.", "MiB", "MiB", 6, 1, 64),
  // ADR-350: screenshots from the agents' browser tests, kept for the phase review.
  browserScreenshotMegabytes: file("files", "Browser test screenshot size", "The largest screenshot from an agent's browser test that Orchestra keeps for review.", "MiB", "MiB", 4, 1, 64),
  // ADR-366: design screens the service draws with the packaged Chromium, kept per design, revision and screen.
  designImageMegabytes: file("files", "Design screen image size", "The largest image of one design screen that Orchestra draws and keeps.", "MiB", "MiB", 8, 1, 64),
  artifactsPerPage: file("files", "Artifacts per list page", "Artifacts one artifact_list page returns.", "count", "artifacts", 50, 10, 500),
  filesPerArtifact: file("files", "Files listed per artifact", "Files listed for one delivered artifact.", "count", "files", 200, 10, 5_000),
  // ---- limits.json: capacity
  taskCheckoutCleanupMinutes: file("capacity", "Task checkout cleanup interval", "How often the single background worker considers old closed Task checkouts. Cleanup never delays app startup.", "minutes", "minutes", 15, 1, 1440),
  taskCheckoutCleanupBatch: file("capacity", "Task checkouts per cleanup pass", "The most old checkout groups considered in one background pass across all projects.", "count", "checkouts", 4, 1, 100),
  taskCheckoutProbeSeconds: file("capacity", "Checkout use observation deadline", "How long cleanup waits for the read-only native directory and process checks. An uncertain observation keeps the checkout.", "seconds", "seconds", 45, 1, 60),
  hostSampleSeconds: file("time", "Resource sampling interval", "How often to check memory, data volume and GPU load while Tasks are active.", "seconds", "seconds", 10, 3, 60),
  hostMemoryReserveMiB: file("capacity", "Free RAM reserve", "Serialize heavy turns when free RAM stays below this reserve.", "MiB", "MiB", 2048, 128, 65536),
  hostDiskReserveMiB: file("capacity", "Free space reserve", "Serialize heavy turns when the Orchestra data volume stays below this free space reserve.", "MiB", "MiB", 4096, 128, 1048576),
  hostGpuBusyPercent: file("capacity", "GPU busy threshold", "Serialize heavy turns and use software for Chromium renders when the busiest GPU engine stays at or above this utilization.", "count", "percent", 90, 50, 100),
  cpuHeavyTurns: file("capacity", "CPU-intensive turns", "Concurrent heavy local builds or encodes across projects, also constrained by the available processors.", "count", "turns", 2, 1, 32),
  gpuHeavyTurns: file("capacity", "GPU-intensive turns", "Concurrent GPU-intensive work such as Blender rendering and local image-to-3D across projects.", "count", "turns", 1, 1, 8),
  memoryHeavyTurns: file("capacity", "Memory-intensive turns", "Concurrent memory-intensive local work across projects. Additional turns require at least 4 GiB of free memory each.", "count", "turns", 2, 1, 16),
  localModelTurns: file("capacity", "Turns at once on a local model server", "Subagent turns that run at the same time on one model server on this computer or your network.", "count", "turns", 1, 1, 8),
  // ADR-482: each Task may run its own Managed Preview; this bounds how many run at once, across projects.
  previewTaskSessions: file("capacity", "Task Previews at once", "How many Tasks' own Managed Previews run at the same time across projects. A Task's Preview stops when its attempt ends.", "count", "Previews", 16, 1, 64),
  checkoutFiles: file("capacity", "Files in a project checkout", "Files read for folder imports, copied materialization and bounded Code views. Native local Git candidate admission and Task completion do not use this snapshot count. It can be raised, never lowered.", "count", "files", 10_000, 10_000, 200_000),
  checkoutTreeMegabytes: file("capacity", "Checkout capture size", "Aggregate file bytes read for folder imports, copied-checkout materialization and Code folder views/searches. Native local Git submissions and Task completion do not use this limit. It can be raised, never lowered.", "MiB", "MiB", 64, 64, 4_096),
  checkoutFileMegabytes: { ...file("capacity", "Single file in a checkout", "The largest single file Orchestra reads from a checkout. It can be raised, never lowered.", "MiB", "MiB", 30, 30, 512), formerDefaults: [16] },
  gitHistoryMegabytes: file("capacity", "Git history copied", "How much new Git object data Orchestra copies in one transfer. Already retained history and hard-linked local inspection objects do not use this budget. It can be raised, never lowered.", "MiB", "MiB", 256, 256, 8_192),
  textSearchFiles: file("capacity", "Files a text search scans", "How many files one text search scans.", "count", "files", 2_000, 100, 100_000),
  textSearchFileMegabytes: file("capacity", "Largest file a text search scans", "The largest file a text search reads.", "MiB", "MiB", 1, 1, 64),
  textSearchTotalMegabytes: file("capacity", "Text a search scans in total", "How much text one text search reads in total.", "MiB", "MiB", 16, 1, 1_024),
  chatHistoryPage: file("capacity", "Messages the conversation loads first", "Conversation messages loaded when a project opens; earlier ones load as you scroll.", "count", "messages", 200, 50, 1_000),
  // ADR-375: past this the project view leaves its oldest messages and Tasks to load when opened. The app
  // reads at most 32 MiB, so the range stays below it.
  projectViewMegabytes: file("capacity", "Project view size",
    "How much one project view carries. Past it, the oldest messages and Tasks load only when you open them.", "MiB", "MiB", 8, 2, 24),
  // ADR-354: the limits the composer proposes for a new research run; the human may change them per run.
  researchRunMinutes: file("time", "Research run time limit", "The running time a new research run proposes before it pauses.", "minutes", "minutes", 60, 5, 1_440),
  researchRunAttempts: file("capacity", "Research run attempts", "The experiment attempts a new research run proposes before it pauses.", "count", "attempts", 20, 1, 500),
  // ---- limits.json: logs
  logRetentionDays: file("logs", "Keep diagnostic logs for", "How long Orchestra keeps its diagnostic log records.", "days", "days", 7, 1, 90),
  logGenerations: file("logs", "Diagnostic log files kept", "Closed diagnostic log files kept.", "count", "files", 7, 1, 30),
  logMegabytes: file("logs", "Diagnostic log size", "How much diagnostic log the service keeps.", "MiB", "MiB", 16, 4, 1_024),
} as const satisfies Readonly<Record<string, AdjustableLimitDefinition>>;

export type AdjustableLimitKey = keyof typeof ADJUSTABLE_LIMITS;
export type AdjustableLimitValues = Readonly<Partial<Record<AdjustableLimitKey, number>>>;
/** Settings and file limits, in registry order. */
export const ADJUSTABLE_LIMIT_KEYS = Object.keys(ADJUSTABLE_LIMITS) as readonly AdjustableLimitKey[];
export const SETTINGS_LIMIT_KEYS = ADJUSTABLE_LIMIT_KEYS.filter(key => ADJUSTABLE_LIMITS[key].source === "settings");
export const FILE_LIMIT_KEYS = ADJUSTABLE_LIMIT_KEYS.filter(key => ADJUSTABLE_LIMITS[key].source === "file");
/** The file a person edits for the limits that are not in Settings; it lives in the Orchestra data folder. */
export const LIMITS_FILE_NAME = "limits.json";
/** Settings sections, in the order the Limits tab shows them. */
export const ADJUSTABLE_LIMIT_GROUPS: readonly AdjustableLimitGroup[] = ["recovery", "time", "context", "files", "capacity", "logs"];
/** Each section's heading. */
export const ADJUSTABLE_LIMIT_GROUP_LABELS: Readonly<Record<AdjustableLimitGroup, string>> = {
  recovery: "Retries and recovery", time: "Time limits", context: "What the agents see",
  files: "Files and attachments", capacity: "Capacity", logs: "Diagnostic logs",
};
/** When a change takes effect, in words. */
export const ADJUSTABLE_LIMIT_APPLIES_LABELS: Readonly<Record<AdjustableLimitApplies, string>> = {
  nextUse: "Applies from its next use.",
  nextTurn: "Applies from the next agent turn.",
  nextRuntimeStart: "Applies when an agent runtime next starts.",
  nextStart: "Applies after Orchestra restarts.",
};

/** A refused setting or file entry, with a stable reason code. */
export class AdjustableLimitError extends Error {
  constructor(readonly code: "LIMIT_UNKNOWN" | "LIMIT_NOT_IN_SETTINGS" | "LIMIT_SET_IN_SETTINGS" | "LIMIT_VALUE_INVALID", readonly key: string) {
    super(code);
  }
}

/** Whether a key names an adjustable limit. */
export function isAdjustableLimitKey(key: string): key is AdjustableLimitKey {
  return Object.prototype.hasOwnProperty.call(ADJUSTABLE_LIMITS, key);
}

/** A whole number within the limit's range. */
export function isValidLimitValue(key: AdjustableLimitKey, value: unknown): value is number {
  const definition: AdjustableLimitDefinition = ADJUSTABLE_LIMITS[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= definition.minimum && value <= definition.maximum;
}

/**
 * Validates a Settings change: every key is a Settings limit and every value is in range, or null
 * to return to the default. Unchanged keys may be left out.
 */
export function parseLimitSettingsChange(value: unknown): Readonly<Partial<Record<AdjustableLimitKey, number | null>>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new AdjustableLimitError("LIMIT_VALUE_INVALID", "values");
  const change: Partial<Record<AdjustableLimitKey, number | null>> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isAdjustableLimitKey(key)) throw new AdjustableLimitError("LIMIT_UNKNOWN", key);
    if (ADJUSTABLE_LIMITS[key].source !== "settings") throw new AdjustableLimitError("LIMIT_NOT_IN_SETTINGS", key);
    if (entry !== null && !isValidLimitValue(key, entry)) throw new AdjustableLimitError("LIMIT_VALUE_INVALID", key);
    change[key] = entry as number | null;
  }
  return change;
}

/** Settings values after a change: null removes the override so the default applies. */
export function applyLimitSettingsChange(current: AdjustableLimitValues, change: Readonly<Partial<Record<AdjustableLimitKey, number | null>>>): AdjustableLimitValues {
  const next: Partial<Record<AdjustableLimitKey, number>> = { ...current };
  for (const key of Object.keys(change) as AdjustableLimitKey[]) {
    const value = change[key];
    if (value === null || value === undefined || value === ADJUSTABLE_LIMITS[key].default) delete next[key];
    else next[key] = value;
  }
  return Object.fromEntries(ADJUSTABLE_LIMIT_KEYS.filter(key => next[key] !== undefined).map(key => [key, next[key]!])) as AdjustableLimitValues;
}

/** One limits.json entry Orchestra did not use, and why. */
export interface LimitsFileRejection {
  readonly key: string;
  readonly code: "LIMIT_UNKNOWN" | "LIMIT_SET_IN_SETTINGS" | "LIMIT_VALUE_INVALID" | "LIMIT_FORMER_DEFAULT";
}

/** The limits.json values Orchestra uses, and the entries it skipped; a file that is not a JSON object is skipped whole. */
export interface LimitsFileReading {
  readonly status: "absent" | "read" | "invalid";
  readonly values: AdjustableLimitValues;
  readonly rejected: readonly LimitsFileRejection[];
}

/** Reads limits.json text: each entry is used or skipped on its own, so one typo never discards the rest. */
export function parseLimitsFile(text: string | undefined): LimitsFileReading {
  if (text === undefined) return { status: "absent", values: {}, rejected: [] };
  let document: unknown;
  try { document = JSON.parse(text); } catch { return { status: "invalid", values: {}, rejected: [] }; }
  if (document === null || typeof document !== "object" || Array.isArray(document)) return { status: "invalid", values: {}, rejected: [] };
  const values: Partial<Record<AdjustableLimitKey, number>> = {};
  const rejected: LimitsFileRejection[] = [];
  for (const [key, entry] of Object.entries(document)) {
    // A key starting with "$" or "//" is the person's own note, such as "$schema" or "// why".
    if (key.startsWith("$") || key.startsWith("//")) continue;
    if (!isAdjustableLimitKey(key)) rejected.push({ key: key.slice(0, 64), code: "LIMIT_UNKNOWN" });
    else if (ADJUSTABLE_LIMITS[key].source === "settings") rejected.push({ key, code: "LIMIT_SET_IN_SETTINGS" });
    // ADR-338: an earlier default, usually from a pasted template, moves to today's default.
    else if (typeof entry === "number" && (ADJUSTABLE_LIMITS[key] as AdjustableLimitDefinition).formerDefaults?.includes(entry)) {
      rejected.push({ key, code: "LIMIT_FORMER_DEFAULT" });
    }
    else if (!isValidLimitValue(key, entry)) rejected.push({ key, code: "LIMIT_VALUE_INVALID" });
    else values[key] = entry;
  }
  return { status: "read", values, rejected: rejected.slice(0, 32) };
}

/** A limits.json body listing every file limit at its default, for a person to copy and edit. */
export function limitsFileTemplate(): string {
  return `${JSON.stringify(Object.fromEntries(FILE_LIMIT_KEYS.map(key => [key, ADJUSTABLE_LIMITS[key].default])), null, 2)}\n`;
}

const UNIT_FACTORS: Readonly<Record<AdjustableLimitUnit, number>> = {
  count: 1, tokens: 1, characters: 1, milliseconds: 1, seconds: 1_000, minutes: 60_000, hours: 3_600_000, days: 86_400_000, KiB: 1_024, MiB: 1_048_576,
};

/**
 * ADR-336: the standard single-file size, the checkout file default. A remote worker and its origin each check files against
 * it, so both sides use this fixed value rather than one machine's own limits.json.
 */
export const STANDARD_SINGLE_FILE_BYTES = ADJUSTABLE_LIMITS.checkoutFileMegabytes.default * UNIT_FACTORS.MiB;

/** Reads the limits in force. Use sites take it as an injected port, so tests and separate services never share values. */
export interface AdjustableLimitsPort {
  /** The value in the limit's own unit. */
  value(key: AdjustableLimitKey): number;
}

/** The value in milliseconds for a time limit, bytes for a size limit, or the plain number otherwise. */
export function limitAmount(limits: AdjustableLimitsPort, key: AdjustableLimitKey): number {
  return limits.value(key) * UNIT_FACTORS[ADJUSTABLE_LIMITS[key].unit];
}

/** The limits in force from a source of overrides; a missing or out-of-range override falls back to the default. */
export function adjustableLimits(overrides: () => AdjustableLimitValues): AdjustableLimitsPort {
  return {
    value(key) {
      const value = overrides()[key];
      return value !== undefined && isValidLimitValue(key, value) ? value : ADJUSTABLE_LIMITS[key].default;
    },
  };
}

/** Every limit at its default, for code and tests that are given no limits. */
export const DEFAULT_ADJUSTABLE_LIMITS: AdjustableLimitsPort = adjustableLimits(() => ({}));
