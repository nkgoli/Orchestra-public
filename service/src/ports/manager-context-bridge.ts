/** Separates Manager conversation provisioning from per-turn activation. Retrieval and native commands are fenced to the active receipt and revoked independently of executable Tasks. */
import type { ProjectAgentBinding } from "../domain/index.js";
import type { AgentBridgeProvisionedSession } from "./agent-bridge.js";
import type { ProjectInputAttachmentReference } from "./project-input-attachment.js";

/** Turn-fenced Manager retrieval and native commands. This capability never represents an executable Task. */
export interface ManagerContextBridgeBinding {
  readonly projectId: string;
  readonly projectRevision: number;
  readonly agentId: string;
  readonly workspaceRoot: string;
  readonly runtimeKind: ProjectAgentBinding["runtimeKind"];
  readonly configuredModel?: string;
  /** The human conversation forwards intent; only the project session changes project work. */
  readonly sessionKind?: "human" | "project";
}

/** Binds an active Manager turn to its source message, attempt, signed context and admitted inputs. */
export interface ManagerContextBridgeTurn {
  readonly sourceMessageId: string;
  readonly attemptId: string;
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly inputAttachments: readonly ProjectInputAttachmentReference[];
}

/** Owns bridge subject lifetime and the exact turn currently allowed to use it. */
export interface ManagerContextBridgePort {
  readonly supportsCommands?: boolean;
  /** Creates the project/runtime-bound bridge subject before a turn is activated. */
  provision(binding: ManagerContextBridgeBinding): AgentBridgeProvisionedSession;
  /** Activates retrieval and supported commands for the exact turn receipt. */
  activate(subjectId: string, turn: ManagerContextBridgeTurn): Promise<void>;
  /** Ends the addressed attempt's turn access without revoking the entire provisioned subject. */
  deactivate(subjectId: string, attemptId: string): void;
  /** Revokes the provisioned subject and its remaining bridge access. */
  revoke(subjectId: string): void;
}
