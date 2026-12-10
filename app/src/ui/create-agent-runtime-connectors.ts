/** Bind the user-selected available managed runtime to an exact team member and adopt only the returned roster. */

import type { Dispatch, SetStateAction } from "react";
import { diagnosticContext, ServiceRequestError } from "../client/service-request-error.js";

import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type {
  CodingAgentRuntimeKind,
  ProjectWorkspaceTeam,
} from "../core/project-registry.js";
import {
  configureAgentRuntime,
  type RuntimeLaunchPreferences,
  type WorkspaceAgent,
} from "./FactoryWorkspaceShared.js";

export interface AgentRuntimeConnectionOptions {
  readonly manager: WorkspaceAgent | undefined;
  readonly consultants: readonly WorkspaceAgent[];
  readonly commitTeam: (
    team: ProjectWorkspaceTeam,
    options?: { readonly throwOnFailure: boolean },
  ) => Promise<ProjectWorkspaceTeam | undefined>;
  readonly applyCommittedTeam: (team: ProjectWorkspaceTeam) => void;
  readonly setConnectingAgentId: Dispatch<SetStateAction<string | undefined>>;
  readonly setConnectionStatus: Dispatch<SetStateAction<string>>;
}

/** Patch the selected member’s runtime preferences in the complete roster and require a successful team save before adoption. */
async function bind(
  options: AgentRuntimeConnectionOptions,
  agent: WorkspaceAgent,
  runtimeKind: CodingAgentRuntimeKind,
  preferences: RuntimeLaunchPreferences,
  executionBackendId: string,
): Promise<boolean> {
  const patch = configureAgentRuntime(
    agent,
    runtimeKind,
    preferences,
    executionBackendId,
  );
  const next: ProjectWorkspaceTeam = {
    ...(options.manager === undefined
      ? {}
      : { manager: options.manager.id === agent.id ? patch : options.manager }),
    consultants: options.consultants.map((candidate) =>
      candidate.id === agent.id ? patch : candidate,
    ),
  };
  const committed = await options.commitTeam(next, { throwOnFailure: true });
  if (committed === undefined) return false;
  options.applyCommittedTeam(committed);
  return true;
}

/** Require an available managed backend, preserve the selection on failure and expose service diagnostics in connection feedback. */
export async function connectManaged(
  options: AgentRuntimeConnectionOptions,
  agent: WorkspaceAgent,
  observation: AutonomousCodingAgentReadiness,
  preferences: RuntimeLaunchPreferences,
): Promise<void> {
  if (
    (observation.connectionMode !== "managedGateway" &&
      observation.connectionMode !== "managedRuntime") ||
    observation.executionBackendId === undefined ||
    observation.state !== "available"
  ) {
    options.setConnectionStatus("The selected ACP runtime is unavailable.");
    return;
  }
  options.setConnectionStatus(`Connecting ${observation.displayName}…`);
  try {
    if (!(await bind(
      options,
      agent,
      observation.runtimeKind,
      preferences,
      observation.executionBackendId,
    ))) {
      options.setConnectionStatus("Connection failed: the team settings were not saved. Try again.");
      return;
    }
    options.setConnectingAgentId(undefined);
    options.setConnectionStatus("");
  } catch (error) {
    const reason = diagnosticContext(error).reasonCode;
    const status = error instanceof ServiceRequestError && error.status !== undefined ? ` (HTTP ${error.status})` : "";
    options.setConnectionStatus(`Connection failed${status}${reason === undefined ? "." : `: ${reason}.`} Your selection is kept; try again when the problem is resolved.`);
  }
}
