/** Live native approval data. The snapshot is service-authored and intentionally transient. */
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const COMMAND_TOOLS = ["Bash", "PowerShell", "Command"];
const FILE_TOOLS = ["Read files", "Search files", "Edit files", "Delete files", "Move files"];
const isPreview = value => typeof value === "string" && value.trim() !== "" && value.length <= 8192 && !CONTROL.test(value);
const isInstant = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) &&
  Number.isFinite(Date.parse(value));
export const isToolPermissionId = value => typeof value === "string" && UUID.test(value);
export const isToolPermissionDecision = value => ["allow", "deny", "allowTurn"].includes(value);
export function parseNativeToolPermission(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      !isToolPermissionId(value.permissionId) ||
      !isInstant(value.expiresAt)) throw new Error("TOOL_PERMISSION_INVALID");
  const { permissionId, tool, command, details, directory, expiresAt, autoApproveAt } = value;
  if (autoApproveAt !== undefined && (!isInstant(autoApproveAt) || autoApproveAt >= expiresAt)) {
    throw new Error("TOOL_PERMISSION_INVALID");
  }
  const identity = { permissionId, expiresAt, ...(autoApproveAt === undefined ? {} : { autoApproveAt }) };
  if (directory !== undefined && !isPreview(directory)) throw new Error("TOOL_PERMISSION_INVALID");
  const workingDirectory = directory === undefined ? {} : { directory };
  if (COMMAND_TOOLS.includes(tool) && isPreview(command)) return { ...identity, tool, command, ...workingDirectory };
  if (FILE_TOOLS.includes(tool) && isPreview(details)) return { ...identity, tool, details };
  if (tool === "Network access" && isPreview(details) && (command === undefined || isPreview(command))) {
    return { ...identity, tool, details, ...workingDirectory, ...(command === undefined ? {} : { command }) };
  }
  throw new Error("TOOL_PERMISSION_INVALID");
}
function parseOwner(value) {
  if (!value || typeof value.agentId !== "string" || !ID.test(value.agentId) ||
      typeof value.workItemId !== "string" || !ID.test(value.workItemId)) throw new Error("TOOL_PERMISSION_INVALID");
  return { agentId: value.agentId, workItemId: value.workItemId };
}
export function parseProjectToolPermissions(value) {
  if (!Array.isArray(value) || value.length > 96) throw new Error("TOOL_PERMISSION_INVALID");
  return value.map(item => {
    const permission = parseNativeToolPermission(item);
    return { ...permission, ...parseOwner(item), ...(item.approveForTurn === true ? { approveForTurn: true } : {}) };
  });
}
export function parseProjectToolApproval(value) {
  if (!value || typeof value.enabled !== "boolean" || !Number.isSafeInteger(value.version) ||
      value.version < 0 || value.enabled && value.version === 0) throw new Error("TOOL_PERMISSION_INVALID");
  return { enabled: value.enabled, version: value.version };
}
export function parseProjectToolPermissionState(value) {
  // Older services still expose the array and manual decisions.
  if (Array.isArray(value)) return { requests: parseProjectToolPermissions(value), autoApprovals: [] };
  if (!value || !Array.isArray(value.autoApprovals) || value.autoApprovals.length > 96) throw new Error("TOOL_PERMISSION_INVALID");
  const autoApprovals = value.autoApprovals.map(item => {
    if (!item || !isToolPermissionId(item.permissionId)) throw new Error("TOOL_PERMISSION_INVALID");
    return { permissionId: item.permissionId, ...parseOwner(item) };
  });
  return { requests: parseProjectToolPermissions(value.requests), autoApprovals,
    ...(value.projectApproval === undefined ? {} : { projectApproval: parseProjectToolApproval(value.projectApproval) }) };
}

export function parseProjectDecisionInbox(value, projectId) {
  const label = text => typeof text === "string" && text.trim() !== "" && text.length <= 240 && !CONTROL.test(text);
  const kinds = ["review", "proposal", "question", "takeover", "task", "recovery", "permission", "assets"];
  if (!value || value.projectId !== projectId || typeof value.paused !== "boolean" ||
      !Array.isArray(value.items) || !value.items.every(item => item && kinds.includes(item.kind) &&
        typeof item.id === "string" && item.id.length > 0 && item.id.length <= 512 && !CONTROL.test(item.id) &&
        label(item.title) && (item.owner === undefined || label(item.owner)) &&
        (item.kind !== "assets" || (item.id === "assets" && item.deadline === undefined)) &&
        (item.deadline === undefined || isInstant(item.deadline)) &&
        (item.expires === undefined || item.expires === true && item.kind === "permission" && item.deadline))) {
    throw new Error("PROJECT_DECISION_INBOX_INVALID");
  }
  return value;
}
