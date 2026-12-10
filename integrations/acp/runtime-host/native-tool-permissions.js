/** A native ACP action awaiting the local human. Prompts expire with their owning turn. */
import { randomUUID } from "node:crypto";

const MAX_PENDING = 12;
const MAX_RECEIPTS = 64;
const MAX_PREVIEW = 8192;
const PERMISSION_RECEIPT_GRACE_MS = 10_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
// Opaque terminal control and direction overrides can misrepresent a command in a review card.
const UNSAFE_DISPLAY_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

const FILE_ACTIONS = new Map([
  ["read", "Read files"], ["search", "Search files"], ["edit", "Edit files"],
  ["delete", "Delete files"], ["move", "Move files"],
]);

export function nativeCommandTool(call) {
  const identity = call?.name ?? call?._meta?.claudeCode?.toolName;
  const name = typeof identity === "string" ? identity.toLowerCase() : undefined;
  if (name === "bash") return "Bash";
  if (name === "powershell") return "PowerShell";
  if (name?.startsWith("mcp__")) return undefined;
  if (["shell", "terminal", "exec_command"].includes(name) ||
      call?.rawInput?.command !== undefined && call.rawInput.server === undefined) return "Command";
}

export function hasAdditionalPermissions(call) {
  return call?.name === "request_permissions" ||
    call?.rawInput?.permissions != null || call?.rawInput?.additionalPermissions != null;
}

function displayable(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_PREVIEW && !UNSAFE_DISPLAY_TEXT.test(value);
}

function networkTarget(value) {
  if (!displayable(value)) return undefined;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return value;
  } catch { /* Require the exact HTTP(S) target from the native request. */ }
}

export function filePermissionPaths(call) {
  const input = call?.rawInput;
  const paths = (call?.locations ?? []).map(location => location?.path);
  for (const field of ["path", "filePath", "file_path"]) {
    if (input?.[field] !== undefined) paths.push(input[field]);
  }
  return [...new Set(paths)];
}

function previewAction(call) {
  if (hasAdditionalPermissions(call)) return undefined;
  const input = call?.rawInput;
  if (input?.server !== undefined) return undefined;
  const commandTool = nativeCommandTool(call);
  if (input?.url !== undefined && ["execute", "fetch"].includes(call.kind)) {
    const details = networkTarget(input.url);
    if (details === undefined || input.command !== undefined && !displayable(input.command)) return undefined;
    const directory = input.cwd ?? input.workdir ?? input.directory;
    if (directory !== undefined && !displayable(directory)) return undefined;
    return { tool: "Network access", details, ...(input.command === undefined ? {} : { command: input.command }),
      ...(directory === undefined ? {} : { directory }) };
  }
  if (commandTool !== undefined) {
    if (!displayable(input?.command)) return undefined;
    const directory = input.cwd ?? input.workdir ?? input.directory;
    if (directory !== undefined && !displayable(directory)) return undefined;
    return { tool: commandTool, command: input.command, ...(directory === undefined ? {} : { directory }) };
  }
  const tool = FILE_ACTIONS.get(call?.kind);
  if (tool === undefined) return undefined;
  const paths = filePermissionPaths(call);
  if (paths.length < (call.kind === "move" ? 2 : 1) || !paths.every(path => displayable(path) && !/[\t\r\n]/u.test(path))) return undefined;
  return { tool, details: paths.join("\n") };
}

export function createNativeToolPermissions({ timeoutMs, autoApprovalWaitMs = timeoutMs, diagnostics,
  now = Date.now, schedule = setTimeout, clear = clearTimeout }) {
  const turns = new Map();
  const waiting = new Map();
  const receipts = new Map();

  const visible = entry => ({
    permissionId: entry.id, ...entry.action, expiresAt: new Date(entry.deadline).toISOString(),
  });
  const timing = entry => ({ durationMs: Math.max(0, now() - entry.requestedAt), deadlineMs: entry.deadline - entry.requestedAt });
  function finish(entry, decision, reasonCode) {
    if (waiting.get(entry.id) !== entry) return;
    waiting.delete(entry.id);
    clear(entry.timer);
    entry.signal.removeEventListener("abort", entry.abort);
    entry.turn.onWaiting?.(entry.id, false, entry.commandCallId);
    entry.resolve({ decision, reasonCode, callId: entry.id, ...timing(entry),
      canApply: () => turns.get(entry.sessionId) === entry.turn && !entry.signal.aborted });
  }

  return {
    /** Give one ACP session's active turn ownership of new prompts. */
    begin(sessionId, signal, onWaiting, deadline = Infinity) {
      const turn = { id: randomUUID(), signal, onWaiting, replyBy: deadline - PERMISSION_RECEIPT_GRACE_MS };
      turns.set(sessionId, turn);
      return () => {
        if (turns.get(sessionId) === turn) turns.delete(sessionId);
        for (const entry of waiting.values()) {
          if (entry.turn === turn) finish(entry, "cancel", "ACP_PERMISSION_REQUEST_CANCELLED");
        }
      };
    },
    async request(request, { signal } = {}) {
      const call = request.raw?.toolCall;
      const turn = turns.get(request.sessionId);
      if (!turn || turn.signal.aborted || signal?.aborted) {
        return { decision: "cancel", reasonCode: "ACP_PERMISSION_REQUEST_CANCELLED" };
      }
      // Never shorten inputs for approval or choose a persistent option in their place.
      const action = previewAction(call);
      if (action === undefined || Buffer.byteLength(JSON.stringify(action), "utf8") > MAX_PREVIEW ||
          !request.raw?.options?.some(option => option.kind === "allow_once")) {
        return { decision: "deny", reasonCode: "ACP_PERMISSION_PREVIEW_UNAVAILABLE" };
      }
      if (waiting.size >= MAX_PENDING) return { decision: "deny", reasonCode: "ACP_PERMISSION_QUEUE_FULL" };
      const requestedAt = now();
      // Return the refusal while the native turn can still deliver it to the model.
      const waitMs = Math.min(timeoutMs, turn.replyBy - requestedAt);
      if (waitMs <= 0) return { decision: "deny", reasonCode: "ACP_PERMISSION_TURN_DEADLINE" };
      const expiry = waitMs < timeoutMs ? "ACP_PERMISSION_TURN_DEADLINE" : "ACP_PERMISSION_EXPIRED";
      const abortSignal = signal === undefined ? turn.signal : AbortSignal.any([signal, turn.signal]);
      const commandCallId = action.command !== undefined && typeof call.toolCallId === "string" && call.toolCallId.length <= 512
        ? call.toolCallId : undefined;
      return new Promise(resolve => {
        const id = randomUUID();
        const entry = { id, turn, sessionId: request.sessionId, action, commandCallId, requestedAt,
          deadline: requestedAt + waitMs, signal: abortSignal, resolve };
        entry.abort = () => finish(entry, "cancel", "ACP_PERMISSION_REQUEST_CANCELLED");
        waiting.set(id, entry);
        entry.timer = schedule(() => finish(entry, "deny", expiry), waitMs);
        entry.timer?.unref?.();
        abortSignal.addEventListener("abort", entry.abort, { once: true });
        diagnostics?.waiting(id, timing(entry));
        turn.onWaiting?.(id, true, commandCallId);
        if (abortSignal.aborted) entry.abort();
      });
    },
    list({ includeTurn, turnId } = {}) {
      if (turnId !== undefined && ![...turns.values()].some(turn => turn.id === turnId && !turn.signal.aborted)) return null;
      const pending = [...waiting.values()].filter(entry => turns.get(entry.sessionId) === entry.turn &&
        !entry.signal.aborted && entry.deadline > now() && (turnId === undefined || turnId === entry.turn.id));
      for (const entry of pending) {
        if (entry.listed) continue;
        entry.listed = true;
        diagnostics?.listed(entry.id, timing(entry));
      }
      if (turnId !== undefined) return pending.map(entry => entry.id);
      return pending.map(entry => {
        if (includeTurn !== true) return visible(entry);
        // Start the full decision window when the controller first lists the prompt for display.
        const defaultAt = now() + autoApprovalWaitMs;
        if (entry.autoApproveAt === undefined && defaultAt + PERMISSION_RECEIPT_GRACE_MS <= entry.deadline) {
          entry.autoApproveAt = defaultAt;
        }
        return { ...visible(entry), turnId: entry.turn.id,
          ...(entry.autoApproveAt === undefined ? {} : { autoApproveAt: new Date(entry.autoApproveAt).toISOString() }) };
      });
    },
    decide({ permissionId, decision, turnId, automatic }) {
      if (typeof permissionId !== "string" || !UUID.test(permissionId) ||
          !["allow", "deny", "allowTurn"].includes(decision)) return { status: "expired" };
      const enable = decision === "allowTurn";
      const auto = automatic === true;
      if ((enable || auto) && (typeof turnId !== "string" || !UUID.test(turnId) || decision === "deny")) {
        return { status: "expired" };
      }
      const replay = receipts.get(permissionId);
      if (replay !== undefined) return { status: replay === decision ? "recorded" : "conflict" };
      const entry = waiting.get(permissionId);
      if (entry === undefined || turns.get(entry.sessionId) !== entry.turn || entry.signal.aborted ||
          entry.deadline <= now() || turnId !== undefined && entry.turn.id !== turnId) return { status: "expired" };
      if (auto && enable && (entry.autoApproveAt === undefined || now() < entry.autoApproveAt)) return { status: "expired" };
      receipts.set(permissionId, decision);
      if (receipts.size > MAX_RECEIPTS) receipts.delete(receipts.keys().next().value);
      const reason = auto ? "ACP_PERMISSION_AUTO_ALLOWED" :
        decision === "deny" ? "ACP_PERMISSION_HUMAN_DENIED" : "ACP_PERMISSION_HUMAN_ALLOWED";
      finish(entry, decision === "deny" ? "deny" : "allow", reason);
      return { status: "recorded", ...(enable ? { autoApprovalStarted: true } : {}) };
    },
  };
}
