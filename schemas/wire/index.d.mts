/** Public types and runtime parser signatures for the cockpit and execution-failure wire contracts, and the project diagram, design and quick status view types. */

export { MCP_COMPONENTS, parseMcpComponentProviders, isMcpComponentProvider, type McpComponentId, type McpComponentProviders } from './bundled-mcp.mjs';
export type * from './cockpit.v1.js';
export type * from './artifact-review.mjs';
export type { KnowledgeFact, PlanningItem, ProjectIntelligenceView } from './project-intelligence.mjs';
export type { ProjectBudgetView } from './project-budget.v1.js';
export type { LibraryCollections, LibraryKind, LibraryView } from './project-library.mjs';
/** Authority returned with an authenticated opening page for the current project room. */
export interface OpeningChatControls {
  readonly channelId: string;
  readonly channelVersion: number;
  readonly authorizationGeneration: string;
  readonly state: "ready" | "waiting" | "resume";
}
export type { ModelControls } from './model-controls.v1.js';
export type { McpOAuthFlow } from './mcp-oauth.v1.js';
/** Validate bounded provider-announced controls and their default, returning a detached record. */
export function parseModelControls(value: unknown): import('./model-controls.v1.js').ModelControls;
export type * from './execution-failure.v1.js';
export type { RemoteChatWireValue, RemoteChatOperation, RemoteChatRequest, RemoteChatDelivery, RemoteChatResult, RemoteChatBrowserResult, RemoteChatEnrollmentRequest, RemoteChatEnrollment, RemoteChatPairingRequest, RemoteChatPairing, RemoteChatSessionRequest, RemoteChatSession, RemoteChatPollRequest, RemoteChatPollResponse, RemoteChatResultRequest, RemoteChatConnection, RemoteChatComputerSessions, RemoteChatMainAgent, RemoteChatPlanDecisionContext, RemoteChatTakeover, RemoteChatProjection, RemoteChatSnapshot, RemoteChatHistory, RemoteChatAgentProgress, RemoteChatAgentProgressEntry, RemoteChatAgentProgressTask, RemoteChatAgentProgressActivity } from './remote-chat.v1.js';
export type { ProjectDiagramView, ProjectDiagramViewNode, ProjectDiagramViewEdge, ProjectDiagramCodeRef, ProjectDiagramRevision } from './project-diagram.v1.js';
export type { ProjectDesignView, ProjectDesignTokens, ProjectDesignScreen, ProjectDesignBlock, ProjectDesignListItem, ProjectDesignRevision } from './project-design.v1.js';
// ADR-484: the design theme catalog as Design mode's Themes reads it.
export type { ProjectDesignThemesView, ProjectDesignThemeEntry, ProjectDesignThemeSuggestionView } from './project-design-themes.v1.js';
// ADR-485: the design templates as Design mode's New design lists them.
export type { ProjectDesignTemplatesView, ProjectDesignTemplateEntry, ProjectDesignTemplateScreen, ProjectDesignTemplateSourceView } from './project-design-templates.v1.js';
export type { StatusAnswerView, StatusAnswerSection, StatusAnswerItem } from './status-answer.v1.js';
import type { ProjectCockpitProjection } from './cockpit.v1.js';
import type { ExecutionFailure } from './execution-failure.v1.js';
/** Validate generated shape and handwritten semantics, returning a detached projection. */
export function parseCockpitProjection(value: unknown): ProjectCockpitProjection;
/** Validate failure shape and effect-aware recovery constraints, returning a detached record. */
export function parseExecutionFailure(value: unknown): ExecutionFailure;

import type { CanvasProjection, ChatroomView, ActiveAgentTaskState, ActiveAgentTaskAttention, AgentActivityStatus, ClaimKind } from "./cockpit.v1.js";
/** Validate declarative canvas content and referenced actions, returning a detached projection. */
export function validateCanvasProjection(value: unknown): CanvasProjection;
/** Require unique views with a shared project, snapshot, and authorization boundary. */
export function validateCanvasProjections(value: unknown): readonly CanvasProjection[];
/** Check bounded rounds, contribution limits, and follow-up command consistency. */
export function validateChatrooms(value: unknown): asserts value is readonly ChatroomView[];
export const ACTIVE_AGENT_TASK_STATES: readonly ActiveAgentTaskState[];
export const ACTIVE_AGENT_TASK_ATTENTION: readonly ActiveAgentTaskAttention[];
export const AGENT_ACTIVITY_STATUSES: readonly AgentActivityStatus[];
export const CLAIM_KINDS: readonly ClaimKind[];
export const CANVAS_VIEW_KINDS: readonly import("./cockpit.v1.js").CanvasViewKind[];
