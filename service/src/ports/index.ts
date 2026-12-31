/** Public application dependency contracts. Re-exports keep transport and domain consumers independent of concrete infrastructure adapters. */
export type { ReadReviewedAsset } from "./reviewed-asset.js";
export type * from "./task-helper-workspace.js";
export type {
  AggregateHistoryResult,
  AggregateVersionPrecondition,
  AppendDomainEventRequest,
  AppendDomainEventResult,
  AppendedEvent,
  ArchivedDomainEvent,
  DeduplicatedEvent,
  EventPage,
  EventStorePort,
  IdempotencyConflict,
  ImportProjectHistoryRequest,
  ImportProjectHistoryResult,
  LoadAggregateRequest,
  ProjectHistoryPage,
  ReadAggregateHistoryRequest,
  ReadProjectFeedRequest,
  ReadProjectFeedTailRequest,
  ReadProjectHistoryRequest,
  ReadIdempotencyReceiptRequest,
  ReadIdempotencyReceiptResult,
  ReadRunFeedRequest,
  VersionConflict,
} from "./event-store.js";
export type { AgentBackend } from "./agent-backend.js";
export type {
  AgentPublicActivityObservation,
  AgentPublicActivityObserverPort,
} from "./agent-public-activity.js";
export type {
  AgentRuntimeArtifactEvidence,
  AgentTaskEvidenceCollectorPort,
} from "./agent-task-evidence.js";
export type {
  AcknowledgeOutboxRequest,
  AcknowledgeOutboxResult,
  ClaimedOutboxEvent,
  ClaimOutboxRequest,
  OutboxPort,
} from "./outbox.js";
export type { ClockPort, IdGeneratorPort } from "./runtime.js";
export type {
  ArtifactBlobInventory,
  ArtifactBlobPage,
  ArtifactBlobPageRequest,
  ArtifactBlobStore,
  ArtifactSecurityBoundary,
  FinalizedArtifactBlob,
  StagedArtifactBlob,
} from "./artifact.js";
export type {
  AllocateRunnerWorktreeRequest,
  AttemptCommandRequest,
  CancelRunnerAttemptRequest,
  CleanupRunnerAttemptRequest,
  RunInWorktreeRequest,
  RunnerCapture,
  RunnerCleanup,
  RunnerCommandOutcome,
  RunnerIsolationAttestation,
  RunnerPort,
  RunnerWorktreeRecord,
} from "./runner.js";
export type {
  MigrationObservation,
  SidecarUpgradePort,
  SidecarUpgradeTarget,
  UpgradeCheckpoint,
  UpgradeJournalPort,
  UpgradeJournalRecord,
  VerifiedUpgradeBackup,
} from "./sidecar-upgrade.js";
export type {
  CockpitCommand,
  CockpitCommandPort,
  CockpitProjectionPort,
  CockpitProjectionRecord,
} from "./cockpit.js";
export type {
  IssueGrantsRequest,
  IssuedGrants,
  StaffingActivationPort,
  StaffingGrantPort,
} from "./staffing.js";
export type {
  RequirementAcceptanceGuardPort,
  RequirementHasherPort,
  RequirementSetBindingPort,
} from "./requirement-set.js";
export type {
  ProjectLeadContextReceiptPort,
  ProjectLeadEligibilityPort,
  ProjectLeadReceiptLookup,
  ProjectLeadStorePort,
} from "./project-lead.js";
export type {
  DependencyOutput,
  DependencyOutputSource,
  ManagedWorkAssignment,
  ManagedWorkExecutionResult,
  ManagedWorkExecutorPort,
  ManagedWorkKind,
  ManagedWorkManagerResponse,
  ManagedWorkTaskContext, FindingsSource,
  ResearchTaskContext,
  ManagerAuthoredTask,
  ActiveAgentAttemptControl,
  AgentRecoveryObservation,
  AgentAttemptControlPort,
} from "./managed-work.js";
export type {
  TaskWorkingSetContinuityPort,
  TaskWorkingSetContinuityResult,
} from "./task-working-set-continuity.js";
export type {
  CodingAgentResolvedTaskContext,
  CodingAgentTaskContextPort,
} from "./coding-agent-runtime.js";
export type {
  CodingAgentReadinessModel,
  CodingAgentAdvertisedModel,
  CodingAgentModelDiscoveryKind,
  CodingAgentReadinessKind,
  CodingAgentReadinessObservation,
  CodingAgentReadinessPort,
} from "./coding-agent-readiness.js";
export type { OwnMcpServer, OwnMcpServerAgent, OwnMcpServerInventory, OwnMcpServersPort } from "./own-mcp-servers.js";
export type {
  ProviderAuthDriverDescriptor,
  ProviderAuthDriverObservation,
  ProviderAuthDriverPort,
} from "./provider-auth.js";
export {
  AGENT_SIGN_IN_ACCOUNT_RUNTIMES,
  AGENT_SIGN_IN_ACCOUNTS,
  AGENT_SIGN_IN_FAILURE_CODES,
  AGENT_SIGN_IN_RUNTIME_KINDS,
  AgentSignInError,
  agentSignInFailureCode,
} from "./agent-sign-in.js";
export type {
  AgentSignInAccount,
  AgentSignInFailureCode,
  AgentSignInPort,
  AgentSignInRuntimeKind,
} from "./agent-sign-in.js";
export type {
  ManagerTurnConversationMessage,
  ManagerCommunicationReadiness,
  ProjectAgentCommunicationReadiness,
  ManagerConsultantResponse,
  ManagerTurnDecision,
  ManagerStatusAnswerDecision,
  ManagerDeliveryPreviewContext,
  ManagerProjectContext,
  TaskDurationHistory,
  ManagerProjectRepositoryContext,
  ManagerProjectMemoryItem,
  ManagerMemoryWrite,
  ManagerProjectStatusAnswerContext,
  ManagerProjectContinuityContext,
  LinkedTaskHandoffItem,
  TaskPredecessorRelation,
  ManagerContinuityRequirementSet,
  ManagerContinuityPlanVersion,
  ManagerProjectPlanContext,
  ManagerProjectRequirement,
  ManagerProjectRequirements,
  ManagerProjectUpdate,
  ManagerCommandReceiptContext,
  ManagerConsultantResponseFailureContext,
  ManagerTurnFailureContext,
  ManagerWorkActivationFailureContext,
  ManagerTurnPort,
  ManagerTurnRequest,
  ManagerFeatureAssignment,
  ManagerJiraAction,
  ManagerRequirementAction,
  ManagerPlanAction,
  ManagerPlanContent,
  ManagerConsultationAction,
} from "./manager-turn.js";
export {
  MANAGER_DECISION_FEEDBACK_REASON_CODES,
  ManagerSessionPreparationError,
} from "./manager-turn.js";
export type {
  ConsultationExecutorPort,
  OwnerHelperTurn,
  OwnerHelperResult,
  ConsultationTurnInput,
  ConsultationTurnResult,
} from "./consultation-runtime.js";
export type {
  OperationalDiagnosticEvent,
  OperationalDiagnosticReceipt,
  OperationalDiagnosticSeverity,
  DiagnosticPlane,
  DiagnosticQuery,
  DiagnosticQueryOutcome,
  DiagnosticTraceQueryPort,
  NormalizedDiagnosticRecord,
  OperationalDiagnosticsPort,
} from "./operational-diagnostics.js";
export {
  SUPPORT_BUNDLE_INCLUDED_CATEGORIES,
  SUPPORT_BUNDLE_OMITTED_CATEGORIES,
} from "./support-bundle.js";
export type {
  SupportBundleBuildOutcome,
  SupportBundlePreview,
  SupportBundlePreviewOutcome,
  SupportBundleScope,
} from "./support-bundle.js";
export type {
  AgentBridgeProvisioningContext,
  AgentBridgeProvisionedSession,
  AgentBridgeProvisioningPort,
  AgentBridgeRuntimeContinuity,
  AgentBridgeTaskPacket,
  AgentTaskUpdate,
  AgentTaskUpdateObservation,
  AgentTaskUpdateKind,
} from "./agent-bridge.js";
export type { UsageTelemetryStorePort } from "./usage-telemetry.js";
export type {
  DeliveryPreviewLifecycle,
  DeliveryPreviewLog,
  DeliveryPreviewDescriptor,
  DeliveryPreviewProjection,
  DeliveryPreviewSupervisorPort,
  DeliveryPreviewTaskScope,
  NodeWebDeliveryPreviewDeclaration,
  NodeWebPreviewRuntimePort,
  NodeWebPreviewRuntimeSession,
  StaticWebDeliveryPreviewDeclaration,
} from "./delivery-preview.js";
export type {
  DesktopControlLeaseResult,
  DesktopControlProjection,
  DesktopControlState,
  DesktopControlSupervisorPort,
} from "./desktop-control.js";
export {
  MAX_PROJECT_INPUT_ATTACHMENT_BYTES,
  MAX_PROJECT_INPUT_ATTACHMENT_PREVIEW_BYTES,
} from "./project-input-attachment.js";
export type {
  AgentWorkspaceInputAttachment,
  ProjectInputAttachmentReference,
  ProjectInputAttachmentStorePort,
  StoredProjectInputAttachment,
} from "./project-input-attachment.js";
export { CHAT_IMAGE_CHUNK_BYTES, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_GALLERY_ENTRIES } from "./generated-chat-image.js";
export type { GeneratedChatImagePublication, GeneratedChatImageStorePort } from "./generated-chat-image.js";
export type {
  RemotePairingCredentialHandle,
  RemotePairingCredentialStorePort,
  RemoteWorkerConnectionCredential,
  RemoteWorkerDirectoryPort,
  RemoteWorkerEndpointCatalogPort,
  RemoteWorkerRegistryPort,
} from "./remote-worker.js";
export type {
  RemoteWorkerMaterializedFile,
  RemoteWorkerResultEntry,
  RemoteWorkerResultSnapshot,
  RemoteWorkerResultWorkspacePort,
} from "./remote-result-package.js";
export type {
  RemoteAgentBackendAuthorityPort,
  RemoteAgentBackendCommand,
  RemoteAgentBackendResponse,
  RemoteAgentBackendRoute,
  RemoteAgentBackendSessionRecord,
  RemoteAgentBackendSessionStorePort,
  RemoteAgentBackendTransportPort,
} from "./remote-runtime-continuity.js";
export type {
  ProjectCorpusAuthorizationPort,
  ProjectCorpusAuthorityContext,
  ProjectCorpusLaneProjection,
  ProjectCorpusSignerPort,
  ProjectCorpusSourcePort,
  ProjectCorpusRepositorySelector,
  ProjectCorpusCollection,
  ProjectCorpusSourceFailure,
} from "./project-corpus.js";
export * from "./manager-context-bridge.js";
export * from "./custom-model-discovery.js";
export * from "./project-git-workspace.js";
export * from "./project-checks.js";
export * from "./project-github.js";
export * from "./project-github-publication.js";
export * from "./agent-process-ownership.js";
export * from "./task-runtime-recovery.js";
export * from "./project-output.js";
export * from "./provider-model-browser.js";
export * from "./project-report-store.js";
export * from "./project-evidence-store.js";
export * from "./project-design-render.js";
export type { ProjectReadContextBinding, ProjectReadContextBridgePort } from "./project-read-context-bridge.js";
export type { McpConnectionPort, McpRequestContext, McpCredentialPort, McpTransportConnection, McpTransportBinding, McpOAuthPort, McpOAuthFlow } from "./mcp-connection.js";
export type { McpSkillsPort, McpSkillSummary, McpSkillUpstream } from "./mcp-skills.js";
export type { McpHttpGatewayPort, McpGatewayRequest } from "./mcp-gateway.js";
export * from "./execution-failure.js";
export type { ManagedMcpPort, ManagedMcpLaunchOptions, BundledMcpInventory, BundledMcpInventoryPort } from "./managed-mcp.js";
export type * from "./remote-chat-relay.js";
export type * from "./remote-chat-access.js";
export * from "./project-archive.js";

export * from "./provider-capabilities.js";
