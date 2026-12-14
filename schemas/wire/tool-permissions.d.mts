interface NativeToolPermissionIdentity {
  readonly permissionId: string;
  readonly expiresAt: string;
  readonly autoApproveAt?: string;
}
export type NativeToolPermission = NativeToolPermissionIdentity & (
  | { readonly tool: "PowerShell" | "Bash" | "Command"; readonly command: string; readonly directory?: string }
  | { readonly tool: "Read files" | "Search files" | "Edit files" | "Delete files" | "Move files"; readonly details: string }
  | { readonly tool: "Network access"; readonly details: string; readonly command?: string; readonly directory?: string }
);
interface ProjectToolPermissionOwner {
  readonly agentId: string;
  readonly workItemId: string;
}
export type ProjectToolPermission = NativeToolPermission & ProjectToolPermissionOwner & {
  readonly approveForTurn?: true;
};
/** Minimal pending permission metadata. Commands, paths and file previews stay on the original card. */
export type ProjectToolPermissionSummary = Pick<ProjectToolPermission,
  "permissionId" | "tool" | "expiresAt" | "autoApproveAt" | "agentId" | "workItemId">;
export interface ProjectToolAutoApproval extends ProjectToolPermissionOwner {
  readonly permissionId: string;
}
export interface ProjectToolPermissionState {
  readonly requests: readonly ProjectToolPermission[];
  readonly autoApprovals: readonly ProjectToolAutoApproval[];
  /** Only a local human may opt a project into approval across Task turns. Absent on older services. */
  readonly projectApproval?: ProjectToolApproval;
}
export interface ProjectToolApproval {
  readonly enabled: boolean;
  readonly version: number;
}
export function parseProjectToolApproval(value: unknown): ProjectToolApproval;
export type ToolPermissionDecision = "allow" | "deny" | "allowTurn";
export type ToolPermissionReceipt = "recorded" | "expired" | "conflict" | "stale";
export function isToolPermissionId(value: unknown): value is string;
export function isToolPermissionDecision(value: unknown): value is ToolPermissionDecision;
export function parseNativeToolPermission(value: unknown): NativeToolPermission;
export function parseProjectToolPermissions(value: unknown): readonly ProjectToolPermission[];
export function parseProjectToolPermissionState(value: unknown): ProjectToolPermissionState;

/** Address only. Opening an inbox item never carries a decision or permission payload. */
export interface ProjectDecision {
  readonly kind: "review" | "proposal" | "question" | "takeover" | "task" | "recovery" | "permission" | "assets";
  readonly id: string;
  readonly title: string;
  readonly owner?: string;
  readonly deadline?: string;
  readonly expires?: true;
}
export interface ProjectDecisionInbox {
  readonly projectId: string;
  readonly paused: boolean;
  readonly items: readonly ProjectDecision[];
}
export function parseProjectDecisionInbox(value: unknown, projectId: string): ProjectDecisionInbox;
