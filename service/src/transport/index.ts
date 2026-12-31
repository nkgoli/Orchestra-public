/** Public HTTP composition surface: route registrars and their injected authorization/adapter contracts. Importing this module does not start a listener. */
export type {
  AuthenticatedSubject,
  AuthenticationRequest,
  AuthenticationResult,
  LocalSessionAuthenticatorOptions,
  RequestAuthenticator,
} from "./auth.js";
export { createLocalSessionAuthenticator } from "./auth.js";
export type { HttpErrorEnvelope } from "./error-envelope.js";
export { httpErrorEnvelope } from "./error-envelope.js";
export { buildRemoteChatGateway } from "./remote-chat-gateway.js";
export type { RemoteChatGatewayOptions } from "./remote-chat-gateway.js";
export type {
  HttpServerDependencies,
  LocalListener,
} from "./server.js";
export {
  buildHttpServer,
  listenLocal,
  parseSupervisedRecoveryPort,
} from "./server.js";
export { registerRealtimeRoutes } from "./realtime-routes.js";
export type { RealtimeRouteOptions } from "./realtime-routes.js";
export { registerHandshakeRoutes } from "./handshake-routes.js";
export type {
  HandshakeIdentity,
  HandshakeRouteOptions,
} from "./handshake-routes.js";
export { registerCockpitRoutes } from "./cockpit-routes.js";
export type { CockpitRouteDependencies } from "./cockpit-routes.js";
export { registerProjectRegistryRoutes } from "./project-registry-routes.js";
export type {
  ProjectRegistryRouteAuthorizer,
  ProjectRegistryRouteDependencies,
} from "./project-registry-routes.js";
export { registerCollaborationRoutes } from "./collaboration-routes.js";
export type {
  CollaborationRouteAuthorizer,
  CollaborationRouteDependencies,
} from "./collaboration-routes.js";
export type {
  CockpitCommand,
  CockpitCommandPort,
  CockpitProjectionPort,
  CockpitProjectionRecord,
} from "../ports/index.js";
export { registerStaffingRoutes } from "./staffing-routes.js";
export type {
  StaffingReadModel,
  StaffingRouteAuthorizer,
  StaffingRouteDependencies,
} from "./staffing-routes.js";
export { registerProjectLeadRoutes } from "./project-lead-routes.js";
export type {
  ProjectLeadCandidateProjection,
  ProjectLeadCandidateReadModel,
  ProjectLeadRouteAuthorization,
  ProjectLeadRouteAuthorizer,
  ProjectLeadRouteDependencies,
} from "./project-lead-routes.js";
export { registerProjectOutputRoutes } from "./project-output-routes.js";
export { registerArtifactReviewRoutes } from "./artifact-review-routes.js";
export type {
  ProjectOutputRouteAuthorizer,
  ProjectOutputRouteDependencies,
} from "./project-output-routes.js";
export { registerTaskWorkingSetAuditRoutes } from "./task-working-set-audit-routes.js";
export type {
  TaskWorkingSetAuditRouteDependencies,
} from "./task-working-set-audit-routes.js";
export { registerUsageDashboardRoutes } from "./usage-dashboard-routes.js";
export type {
  UsageDashboardRouteDependencies,
} from "./usage-dashboard-routes.js";
export { registerAgentBridgeRoutes, type AgentResearchBridge } from "./agent-bridge-routes.js";
export { registerDesktopControlRoutes } from "./desktop-control-routes.js";
export type { DesktopControlRouteDependencies } from "./desktop-control-routes.js";
export { registerCodingAgentReadinessRoutes } from "./coding-agent-readiness-routes.js";
export { registerOwnMcpServerRoutes } from "./own-mcp-server-routes.js";
export { registerAgentAttemptControlRoutes } from "./agent-attempt-control-routes.js";
export type { AgentAttemptControlRouteDependencies } from "./agent-attempt-control-routes.js";
export { registerAgentInputControlRoutes } from "./agent-input-control-routes.js";
export type { AgentInputControlRouteDependencies } from "./agent-input-control-routes.js";
export { registerDiagnosticTraceRoutes, parseDiagnosticQuery } from "./diagnostic-trace-routes.js";
export type { DiagnosticTraceRouteOptions } from "./diagnostic-trace-routes.js";
export { registerSupportBundleRoutes } from "./support-bundle-routes.js";
export type { SupportBundleRouteOptions } from "./support-bundle-routes.js";
export { registerRemoteWorkerRoutes } from "./remote-worker-routes.js";
export type {
  RemoteWorkerAdministrationPort,
  NearbyRemoteWorkerProjection,
  NearbyRemoteWorkerScanProjection,
  RemoteWorkerProjection,
  RemoteWorkerRuntimeProjection,
} from "./remote-worker-routes.js";
export {
  registerDeliveryPreviewRoutes,
} from "./delivery-preview-routes.js";
export type {
  DeliveryPreviewRouteAuthorizer,
  DeliveryPreviewRouteDependencies,
} from "./delivery-preview-routes.js";
export { registerProjectInputAttachmentRoutes } from "./project-input-attachment-routes.js";
export { registerChatImageRoutes, type ChatImageRouteDependencies } from "./chat-image-routes.js";
export type { ProjectInputAttachmentRouteDependencies } from "./project-input-attachment-routes.js";
export { registerProjectEvidenceRoutes } from "./project-evidence-routes.js";
export type { ProjectEvidenceRouteDependencies } from "./project-evidence-routes.js";
export { registerRequirementReviewRoutes } from "./requirement-review-routes.js";
export type {
  RequirementReviewRouteCommand,
  RequirementReviewRouteDependencies,
} from "./requirement-review-routes.js";
export { registerPlanReviewRoutes } from "./plan-review-routes.js";
export { registerProjectPlanRoutes } from "./project-plan-routes.js";
export { registerProjectDiagramRoutes } from "./project-diagram-routes.js";
export { registerProjectDesignRoutes } from "./project-design-routes.js";
export { registerProjectArtifactRoutes } from "./project-artifact-routes.js";
export type { ProjectDiagramRouteDependencies, ProjectDiagramRouteQuery } from "./project-diagram-routes.js";
export type { ProjectDesignProjectQuery, ProjectDesignRouteDependencies, ProjectDesignRouteQuery } from "./project-design-routes.js";
export type { ProjectArtifactRouteDependencies, ProjectArtifactRouteQuery } from "./project-artifact-routes.js";
export type { ProjectPlanRouteCommand, ProjectPlanRouteDependencies } from "./project-plan-routes.js";
export type {
  PlanReviewRouteCommand,
  PlanReviewRouteDependencies,
} from "./plan-review-routes.js";
export { registerProviderAccountRoutes } from "./provider-account-routes.js";
export type {
  ProviderAccountRouteAuthorizer,
  ProviderAccountRouteDependencies,
} from "./provider-account-routes.js";
export { registerTaskCollaborationRoutes, registerTaskHelperRoutes } from "./task-collaboration-routes.js";
export { registerProjectWorkspaceRoutes } from "./project-workspace-routes.js";
export { registerProjectGitHubRoutes } from "./project-github-routes.js";
export { registerProjectGitHubPublicationRoutes } from "./project-github-publication-routes.js";

export { registerHumanProjectCommandRoutes } from "./human-project-command-routes.js";
export { registerManagerMcpRoutes } from "./manager-mcp-routes.js";
export { registerMcpConnectionRoutes } from "./mcp-connection-routes.js";
export { registerTaskTokenBudgetRoutes } from "./task-token-budget-routes.js";
export { registerReliabilityRoutes } from "./reliability-routes.js";
export { registerTaskDetailRoutes } from "./task-detail-routes.js";
export { registerStatusAnswerRoutes } from "./status-answer-routes.js";
export { registerLimitSettingsRoutes } from "./limit-settings-routes.js";
export { registerRemoteChatAccessRoutes } from "./remote-chat-access-routes.js";
export type { LimitSettingsRouteDependencies } from "./limit-settings-routes.js";
export { registerTaskTakeoverRoutes } from "./task-takeover-routes.js";
export type { TaskTakeoverRouteDependencies } from "./task-takeover-routes.js";
export { registerRequestUndoRoutes } from "./request-undo-routes.js";
export type { RequestUndoRouteDependencies } from "./request-undo-routes.js";
export { registerProjectLibraryRoutes } from "./project-library-routes.js";
export { registerProjectCheckRoutes } from "./project-check-routes.js";
export { registerProjectAgentToolRoutes } from "./project-agent-tool-routes.js";
export type { ProjectAgentToolRouteDependencies } from "./project-agent-tool-routes.js";
export type { ProjectCheckRouteDependencies, ProjectCheckRunView } from "./project-check-routes.js";
export { registerAgentQuestionRoutes } from "./agent-question-routes.js";
export { registerToolPermissionRoutes } from "./tool-permission-routes.js";
export type { AgentQuestionAnswerInput, AgentQuestionRouteDependencies } from "./agent-question-routes.js";
export type { TaskTokenBudgetContinueResult, TaskTokenBudgetRouteDependencies } from "./task-token-budget-routes.js";
export { registerMcpAgentRoutes } from "./mcp-agent-routes.js";

export { registerServiceMaintenanceRoutes } from "./service-maintenance-routes.js";
export { registerProjectArchiveRoutes, type ProjectArchiveRouteDependencies } from "./project-archive-routes.js";
export { registerResearchRunRoutes, type ResearchRunControlAction, type ResearchRunRouteDependencies } from "./research-run-routes.js";

export { registerAgentExecutionControlRoutes } from "./agent-execution-control-routes.js";
