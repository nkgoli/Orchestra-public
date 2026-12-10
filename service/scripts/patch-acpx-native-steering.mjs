/** FR-RUNTIME-003/005/008/009, ADR-339/396: expose the advertised Claude/Muse steering
 * extension on the exact owned ACPX turn. Only staged, pinned transport files
 * are patched; no provider endpoint or second prompt is introduced. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const CLIENT_FILE = "live-checkpoint-BSIrfgVo.js";
const RUNTIME_HASH = "29743ecefe29352d6674c5232a2324af7ed808f66dc499f1221cc5f18e623a9a";
const CLIENT_HASH = "de5e7eaf7b15e1aedc9d3c3cb63da8f182dd0ef038768e05c7c234abd7a3b287";
const runtimeChanges = [
  ["\t\t\tcancel: async () => {\n\t\t\t\tawait requestCancel();", `\t\t\tsteer: async (inputArgs) => {
\t\t\t\tif (!state.turnActive || state.pendingCancel || !state.activeController?.steer) return { outcome: "promptRequired", reason: "noRunningTurn" };
\t\t\t\treturn await state.activeController.steer(inputArgs);
\t\t\t},
\t\t\tcancel: async () => {
\t\t\t\tawait requestCancel();`],
  ["\t\t\thasActivePrompt: () => turn.client.hasActivePrompt(),", `\t\t\thasActivePrompt: () => turn.client.hasActivePrompt(),
\t\t\tnativeSteeringFeatures: () => turn.client.nativeSteeringFeatures(),
\t\t\tsteer: async (inputArgs) => {
\t\t\t\tif (!task.state.turnActive || task.state.pendingCancel || this.activeControllers.get(turn.record.acpxRecordId) !== task.state.activeController) return { outcome: "promptRequired", reason: "noRunningTurn" };
\t\t\t\treturn await turn.client.steerActivePrompt(turn.activeSessionId, toPromptInput(inputArgs.text, inputArgs.attachments), inputArgs.timeoutMs);
\t\t\t},`],
  ["\tasync cancel(handle) {", `\tgetNativeSteeringFeatures(handle) {
\t\tconst recordId = handle.acpxRecordId ?? handle.sessionKey;
\t\tconst controller = this.activeControllers.get(recordId);
\t\treturn controller?.nativeSteeringFeatures() ?? this.retainedSessionOwners.get(recordId)?.client.nativeSteeringFeatures() ?? { nativeSteering: false };
\t}
\tasync cancel(handle) {`],
  ["\t\t\tcloseStream(inputArgs) {", `\t\t\tsteer(inputArgs) {
\t\t\t\treturn turnPromise.then((turn) => turn.steer?.(inputArgs) ?? { outcome: "promptRequired", reason: "noRunningTurn" });
\t\t\t},
\t\t\tcloseStream(inputArgs) {`],
  ["\tasync cancel(input) {", `\tasync getNativeSteeringFeatures(input) {
\t\tconst { handle } = this.resolveManagerHandle(input.handle);
\t\treturn (await this.getManager()).getNativeSteeringFeatures(handle);
\t}
\tasync cancel(input) {`],
];
const clientChanges = [
  ["\tasync setSessionMode(sessionId, modeId) {", `\tnativeSteeringFeatures() {
\t\t// Codex's same-named extension can start a detached idle prompt. Admit
\t\t// only pinned contracts with their no-prompt idle fallback and exact native turn targeting.
\t\tconst identity = this.initResult?.agentInfo;
\t\tconst admitted = identity?.name === "@agentclientprotocol/claude-agent-acp" && identity.version === "0.81.2"
\t\t\t|| identity?.name === "muse-acp" && identity.version === "0.12.1";
\t\treturn { nativeSteering: admitted && this.initResult?._meta?.steering?.supported === true };
\t}
\tasync steerActivePrompt(sessionId, prompt, timeoutMs) {
\t\tconst active = this.activePrompt;
\t\tconst available = () => this.nativeSteeringFeatures().nativeSteering && active?.sessionId === sessionId && this.activePrompt === active && !this.closing && !this.cancellingSessionIds.has(sessionId);
\t\tif (!available()) return { outcome: "promptRequired", reason: "noRunningTurn" };
\t\tconst normalizedPrompt = this.normalizePromptForAgent(prompt);
\t\tconst connection = this.getConnection();
\t\ttry {
\t\t\tconst response = await withTimeout(this.runConnectionRequest(() => {
\t\t\t\t// runConnectionRequest defers submission: recheck exact ownership
\t\t\t\t// inside its callback, immediately before the public extension.
\t\t\t\tif (!available()) return { outcome: "promptRequired", reason: "noRunningTurn" };
\t\t\t\treturn connection.extMethod("_session/steering", { sessionId, prompt: normalizedPrompt, _meta: { steering: { idleBehavior: "promptRequired" } } });
\t\t\t}), timeoutMs ?? this.options.timeoutMs);
\t\t\tif (response?.outcome === "injected" || response?.outcome === "promptRequired" && response.reason === "noRunningTurn") return response;
\t\t\tthrow new Error("Unrecognized steering outcome");
\t\t} catch {
\t\t\t// Claude can reject after pushing SDK input. Never replay an unknown
\t\t\t// outcome as a new prompt, or expose the upstream error's content.
\t\t\tthrow Object.assign(new Error("ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN"), { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" });
\t\t}
\t}
\tasync setSessionMode(sessionId, modeId) {`],
];

/** Verify complete upstream bytes, including repeat preparation, before applying
 * a transport extension. A partial patch or any upstream drift fails closed. */
function patch(source, expectedHash, changes) {
  let original = source;
  let patched = 0;
  for (const [before, after] of changes) {
    if (original.includes(after)) { original = original.replace(after, before); patched++; }
  }
  if (patched !== 0 && patched !== changes.length || createHash("sha256").update(original).digest("hex") !== expectedHash) {
    throw new Error("ACPX_STEERING_PATCH_SOURCE_MISMATCH");
  }
  for (const [before, after] of changes) {
    if (original.split(before).length !== 2) throw new Error("ACPX_STEERING_PATCH_SOURCE_MISMATCH");
    original = original.replace(before, after);
  }
  return original;
}

export function patchAcpxNativeSteering({ runtimeSource, clientSource }, version) {
  if (version !== "0.13.1") throw new Error("ACPX_STEERING_PATCH_VERSION_UNSUPPORTED");
  return { runtimeSource: patch(runtimeSource, RUNTIME_HASH, runtimeChanges),
    clientSource: patch(clientSource, CLIENT_HASH, clientChanges) };
}

/** Preparation calls this before the independent provider event patch. All
 * patched bytes are subsequently covered by the existing runtime manifest. */
export async function stageAcpxNativeSteeringPatch(runtimeRoot) {
  const packageRoot = join(runtimeRoot, "node_modules", "acpx");
  const { version } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const runtimePath = join(packageRoot, "dist", "runtime.js");
  const clientPath = join(packageRoot, "dist", CLIENT_FILE);
  const patched = patchAcpxNativeSteering({ runtimeSource: await readFile(runtimePath, "utf8"), clientSource: await readFile(clientPath, "utf8") }, version);
  await writeFile(runtimePath, patched.runtimeSource, "utf8");
  await writeFile(clientPath, patched.clientSource, "utf8");
}
