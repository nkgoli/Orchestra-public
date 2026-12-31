/** Expose runtime discovery, invocation, persistent sessions, workspace evidence and Preview adapters through the infrastructure boundary. */
export { NativeToolPermissionDirectory } from "./native-tool-permissions.js";
export { LocalTaskHelperWorkspace } from "./local-task-helper-workspace.js";
export {
  CodingAgentProtocolError,
  createClaudeCodeProfile,
  createCodexProfile,
  createGitHubCopilotProfile,
  createMuseCodeProfile,
  createOpenRouterApiProfile,
  createNvidiaKimiApiProfile,
  createOllamaLocalAgentProfile,
  MANAGED_AGENT_MAX_TURN_WALL_CLOCK_MS,
  resolveCodingAgentTurnWallClockMs,
  consultationPrompt,
  CONSULTATION_TURN_RESULT_SCHEMA,
  taskPrompt,
} from "./coding-agent-profile.js";
export {
  compileTaskInstructionProtocol,
  parseTaskInstructionProtocol,
  TASK_INSTRUCTION_PROTOCOL_SCHEMA,
  TaskInstructionProtocolError,
} from "./task-instruction-protocol.js";
export type {
  CodingAgentTurnCompletion,
  CodingAgentProfile,
  CodingAgentProfileOptions,
  OllamaLocalAgentProfileOptions,
} from "./coding-agent-profile.js";
export {
  executeCodingAgentManagerTurn,
  assertManagerDecisionResponseCompatibility,
  ManagerTurnDecisionRejectedError,
  managerTurnDecisionFailureDetail,
  parseManagerTurnDecision,
} from "./coding-agent-manager-turn.js";
export {
} from "./manager-turn-decision-schema.js";
export {
  executeCodingAgentConsultationTurn,
  parseConsultationTurnResult,
} from "./coding-agent-consultation-turn.js";
export type { CodingAgentManagerTurnOptions } from "./coding-agent-manager-turn.js";
export {
  CODEX_SUBSCRIPTION_CONFIGURATION_DIGEST,
  LocalCodingAgentWorkExecutor,
  LocalCodingAgentWorkspacePool,
} from "./local-coding-agent-work-executor.js";
export {
  attemptWorkingSetCheckpointStatusReader,
  PersistentCodingAgentSessionError,
  persistentCodingAgentDebugCapture,
  persistentCodingAgentEnvironment,
} from "./persistent-coding-agent-session.js";
export {
  AgentBackendPersistentSessionFactory,
} from "./agent-backend-persistent-session.js";
export {
  TaskWorkingSetRuntimeSupervisor,
} from "./task-working-set-runtime-supervisor.js";
export type {
  TaskWorkingSetRuntimeSupervisorDecision,
  TaskWorkingSetRuntimeSupervisorPolicy,
} from "./task-working-set-runtime-supervisor.js";
export {
  AcpRuntimeHostClientError,
  StdioAcpRuntimeHostClient,
} from "./acp-runtime-host-client.js";
export type {
  AcpRuntimeHostAgent,
  AcpRuntimeHostClientErrorCode,
  AcpRuntimeHostClientPort,
  AcpRuntimeHostEvent,
  AcpRuntimeHostObservation,
  StdioAcpRuntimeHostClientOptions,
} from "./acp-runtime-host-client.js";
export {
  ACP_RUNTIME_BACKEND_ID,
  AcpRuntimeHostDiscovery,
} from "./acp-runtime-host-discovery.js";
export type {
  AcpRuntimeHarnessPolicy,
  AcpRuntimeHostDiscoveryOptions,
} from "./acp-runtime-host-discovery.js";
export { AcpAgentBackend, acpTurnLimits } from "./acp-agent-backend.js";
export type { AcpAgentBackendOptions, AcpTurnLimits } from "./acp-agent-backend.js";
export { CompositeAgentBackend } from "./composite-agent-backend.js";
export type { CompositeAgentBackendOptions } from "./composite-agent-backend.js";
export {
  ManagedAcpRuntimeHostSupervisor,
  managedAcpRuntimeEnvironment,
  claudeApiConfigDirectory,
  claudeBillingEnvironment,
} from "./managed-acp-runtime-host.js";
export type {
  ManagedAcpRuntimeHostLease,
  ManagedAcpRuntimeHostOptions,
} from "./managed-acp-runtime-host.js";
export { ManagedProviderChecks } from "./managed-provider-checks.js";
export { ManagedAcpAgentSignIn } from "./acp-agent-sign-in.js";
export type { ManagedAcpAgentSignInOptions } from "./acp-agent-sign-in.js";
export {
  createLocalModelAgentAdmission,
  validateLocalModelAgentAdmissions,
} from "./local-model-admission.js";
export type {
  LocalModelAgentAdmission,
  LocalModelAgentAdmissionInput,
  LocalModelWorkerHardwareBinding,
} from "./local-model-admission.js";
export {
  LOCAL_MODEL_ADMISSIONS_SCHEMA,
  OLLAMA_LOCAL_POLICY_VERSION,
  OLLAMA_LOCAL_QUALITY_SUITE_ID,
  OLLAMA_OPEN_CODE_HARNESS_VERSION,
  OllamaLocalModelCatalog,
  localModelAdmissionCatalogPath,
  readLocalModelAdmissions,
  upsertLocalModelAdmission,
} from "./ollama-local-model-catalog.js";
export type {
  AdmittedOllamaLocalModel,
  ObservedLocalModelWorkerHardware,
  OllamaLocalModelCatalogOptions,
  OllamaLocalModelCatalogSnapshot,
} from "./ollama-local-model-catalog.js";
export { observeLocalModelWorkerHardware, OLLAMA_DEFAULT_BASE_URL } from "./ollama-local-model-catalog.js";
export { ProjectCorpusProjectionSource } from "./project-corpus-source.js";
export type { ProjectCorpusCanonicalProjection } from "./project-corpus-source.js";
export {
  CompositeProjectCorpusSource,
  GitProjectCorpusRepository,
  ProjectCorpusWorkspaceError,
  ProjectCorpusWorkspaceSource,
} from "./project-corpus-workspace-source.js";
export type {
  ProjectCorpusRepositoryFile,
  ProjectCorpusRepositoryPort,
  ProjectCorpusRepositorySnapshot,
} from "./project-corpus-workspace-source.js";
export { captureTaskGitEvidence } from "./task-git-evidence.js";
export { captureWorkspaceSnapshotEvidence, captureSelectedWorkspaceEvidence, readSelectedWorkspaceFile } from "./workspace-snapshot-evidence.js";
export { BrowserCheckEvidenceKeeper } from "./browser-check-evidence.js";
export type {
  WorkspaceSnapshotEvidence,
  WorkspaceSnapshotFileEvidence,
} from "./workspace-snapshot-evidence.js";
export type {
  AgentBackendPersistentSessionFactoryOptions,
} from "./agent-backend-persistent-session.js";
export type {
  PersistentCodingAgentDebugCapture,
  PersistentCodingAgentSession,
  PersistentCodingAgentSessionConfig,
  PersistentCodingAgentSessionFactory,
  PersistentCodingAgentTurn,
} from "./persistent-coding-agent-session.js";
export type {
  LocalCodingAgentWorkExecutorOptions,
  LocalCodingAgentWorkspaceOptions,
} from "./local-coding-agent-work-executor.js";
export {
  ProjectTeamCodingAgentExecutor,
  ProjectTeamCodingAgentBindingError,
  remoteExecutionMatchesAgent,
  resolveProjectTeamCodingAgentBinding,
  requireAssignedProjectAgent,
} from "./project-team-coding-agent-executor.js";
export type { ProjectTeamCodingAgentExecutorOptions } from "./project-team-coding-agent-executor.js";
export {
  compileConsultantProjectBaseline,
  compileManagerProjectContinuity,
} from "./manager-continuity-context.js";
export { isManagerCorrectableFailureReasonCode } from "./manager-failure-guidance.js";
export {
  materializeProjectInputs,
  sceneImageInputs,
  projectInputMaterializationOperationId,
} from "./project-input-materializer.js";
export type { MaterializeProjectInputsRequest } from "./project-input-materializer.js";
export {
  installOrchestraAgentSkills,
  ORCHESTRA_AGENT_SKILLS,
} from "./orchestra-agent-skills.js";
export type { OrchestraAgentSkill } from "./orchestra-agent-skills.js";
export {
  DeliveryPreviewSupervisor,
} from "./delivery-preview-supervisor.js";
export type {
  DeliveryPreviewSupervisorOptions,
} from "./delivery-preview-supervisor.js";
export {
  DesktopControlSupervisor,
} from "./desktop-control-supervisor.js";
export type {
  DesktopControlSupervisorOptions,
} from "./desktop-control-supervisor.js";
export { PrivateNodePreviewRuntime } from "./private-node-preview-runtime.js";
export type {
  PrivateNodePreviewRuntimeOptions,
  StrongNodePreviewLauncherPort,
} from "./private-node-preview-runtime.js";
export { RunnerdNodePreviewLauncher } from "./runnerd-node-preview-launcher.js";
export type { RunnerdNodePreviewLauncherOptions } from "./runnerd-node-preview-launcher.js";
export {
  ProjectOutputFileError,
  ProjectOutputFileReader,
} from "./project-output-file-reader.js";
export {
  CLAUDE_CODE_SUBSCRIPTION_CONFIGURATION_DIGEST,
  GITHUB_COPILOT_CLI_CONFIGURATION_DIGEST,
  discoverCodingAgentRuntimes,
  githubCopilotExecutableCandidates,
  interpretCodingAgentAuthentication,
  parseCodexConfiguredModel,
} from "./coding-agent-discovery.js";
export { CodingAgentRuntimeCatalog } from "./coding-agent-runtime-catalog.js";
export {
  ProviderAuthDriverRegistry,
  UnavailableProviderAuthDriverRegistry,
} from "./provider-auth-driver-registry.js";
export {
  NativeProviderAdapterError,
  NativeProviderAdapterLauncher,
  rebindNativeBrokerEnvironment,
  NVIDIA_KIMI_CONTEXT_TOKENS,
  NVIDIA_KIMI_MODEL,
  nativeProviderAdapterLauncherFromEnvironment,
} from "./native-provider-adapter-launcher.js";
export type {
  ProviderAdapterAuthority,
  ProviderAdapterLauncherPort,
  ProviderAdapterLease,
  ProviderCredentialBinding,
} from "./native-provider-adapter-launcher.js";
export {
  NvidiaKimiAdapterError,
  runNvidiaKimiProviderAdapter,
} from "./nvidia-kimi-provider-adapter.js";
export type { CodingAgentDiscoveryEnvironment } from "./coding-agent-discovery.js";
export { LocalOwnMcpServers } from "./own-mcp-servers.js";
export {
  admitCodingAgentRuntime,
  admitCodingAgentRuntimes,
  eligibleRuntimes,
} from "./coding-agent-runtime-registry.js";
export type {
  CodingAgentAuthenticationState,
  CodingAgentRuntimeAdmission,
  CodingAgentRuntimeKind,
  ObservedCodingAgentRuntime,
  RuntimeAdmissionRefusal,
} from "./coding-agent-runtime-registry.js";
export { LocalProjectWorkspaceSelections } from "./local-project-workspace-selections.js";
export { LocalProjectGitWorkspace } from "./local-project-git-workspace.js";
export { observeNativeTaskCheckoutIdle } from "./native-task-checkout-idle.js";
export { observeNativeGpuPressure } from "./native-gpu-pressure.js";
export { LocalProjectCheckRunner, checkEnvironment, type CheckCommandLauncher, type CheckCommandProcess } from "./local-project-check-runner.js";
export { validateDataRootRelocation, relocatedOwnedPath, previousOwnedPath } from "./data-root-relocation.js";
export type { DataRootRelocation } from "./data-root-relocation.js";
export { NativeAgentProcessOwnership } from "./native-agent-process-ownership.js";
export { retireStaleAcpRuntimeHosts } from "./retire-stale-acp-runtime-hosts.js";
export { NativeProjectGitHubGateway, nativeProjectGitHubFromEnvironment } from "./native-project-github.js";
export { NativeProjectGitHubPublicationGateway, nativeProjectGitHubPublicationFromEnvironment } from "./native-project-github-publication.js";

export { runOpenRouterProviderAdapter } from "./openrouter-provider-adapter.js";
export { OpenRouterUsageClient, normalizeOpenRouterKeyUsage } from "./openrouter-usage-client.js";
export { OpenRouterImageClient, decodeOpenRouterImage } from "./openrouter-image-client.js";
export { saveGeneratedImage, readGeneratedImageReceipt } from "./project-image-output.js";
export { FileGeneratedChatImageStore } from "./generated-chat-image-store.js";
export { generateImageOnce } from "./image-generation-operation.js";
export { providerVerificationExitCode, providerVerificationFailure } from "./provider-verification.js";
export { OpenRouterModelCatalog } from "./openrouter-model-catalog.js";
export { prepareReviewPreview } from "./review-preview.js";
