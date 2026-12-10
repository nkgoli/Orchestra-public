/** FR-RUNTIME-006: read provider-owned model choices without sending a prompt. */
import { open, rm } from "node:fs/promises";
import { currentAcpModelControls, parseNativeCodexModelCatalog } from "./model-controls.js";
import { randomUUID } from "node:crypto";
import { readClaudePublishedModels } from "./claude-model-catalog.js";

/** Open a prompt-free discovery session, validate unique provider choices and supplement Claude inventory; always discard the discovery session. */
export async function readAdvertisedModels(
  runtime,
  agent,
  cwd,
  readClaudeCatalog = readClaudePublishedModels,
) {
  if (!["codex", "claude", "copilot", "muse"].includes(agent))
    throw new Error("MODEL_DISCOVERY_UNSUPPORTED");
  const controlsFile = agent === "codex" ? process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE : undefined;
  if (controlsFile !== undefined) await rm(controlsFile, { force: true });
  const handle = await runtime.ensureSession({
    sessionKey: `orchestra:model-discovery:${agent}:${randomUUID()}`,
    agent,
    cwd,
    mode: "oneshot",
  });
  try {
    const status = await runtime.getStatus({ handle });
    const nativeCatalog = agent === "codex" ? await readNativeCodexCatalog(controlsFile) : undefined;
    const nativeControls = nativeCatalog?.controls ?? [];
    const option = status?.details?.configOptions?.find(
      (value) => value?.id === "model",
    );
    const choices =
      option?.options?.flatMap((entry) => entry?.options ?? [entry]) ??
      status?.models?.availableModelIds?.map((id) => ({ value: id, name: id }));
    if (!Array.isArray(choices) || choices.length === 0)
      throw new Error("MODEL_DISCOVERY_INVALID");
    // ADR-294: a choice this version cannot read is skipped, never a reason to drop the
    // whole picker; the first entry for an ID wins and the list stays bounded.
    const seen = new Set();
    let models = choices.flatMap((choice) => {
      if (
        typeof choice?.value !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,127}$/u.test(choice.value) ||
        typeof choice.name !== "string" ||
        !choice.name.trim() ||
        choice.name.length > 128 ||
        /[\x00-\x1f\x7f]/u.test(choice.name) ||
        (choice.description != null &&
          (typeof choice.description !== "string" ||
            choice.description.length > 1024 ||
            /[\x00-\x1f\x7f]/u.test(choice.description)))
      ) {
        return [];
      }
      // Codex ACP inserts its current configured model even when native model/list
      // omitted it. Only the correlated native catalog proves selectable IDs.
      if (nativeCatalog !== undefined && !nativeCatalog.modelIds.includes(choice.value)) return [];
      if (seen.has(choice.value)) return [];
      seen.add(choice.value);
      const controls = nativeControls.find(entry => entry?.id === choice.value)?.controls ??
        (agent === "codex" ? undefined : currentAcpModelControls(status, choice.value));
      return [{
        id: choice.value,
        ...(controls === undefined ? {} : { controls }),
        label: choice.name,
        ...(choice.description == null
          ? {}
          : { description: choice.description }),
      }];
    }).slice(0, 128);
    if (models.length === 0) throw new Error("MODEL_DISCOVERY_INVALID");
    if (agent === "muse") models = await museModelControls(runtime, handle, models, status);
    if (agent !== "claude") return { models };
    // ACP advertises the primary picker, not necessarily the complete inventory.
    // A failed/expired supplemental read must fail the observation so the service
    // retains its previous catalog rather than removing valid saved selections.
    const published = await readClaudeCatalog();
    const combined = new Map(published.map((model) => [model.id, model]));
    for (const model of models) combined.set(model.id, model);
    return { models: [...combined.values()] };
  } finally {
    await runtime.close({
      handle,
      reason: "orchestra-model-discovery-complete",
      discardPersistentState: true,
    });
  }
}

/** FR-RUNTIME-006/UI-157: Muse reports controls for its current model only. Select each
 * advertised model on this disposable session without prompting, then read its refreshed
 * inventory. A failed negotiation invalidates the observation so saved catalogs survive.
 */
async function museModelControls(runtime, handle, models, initialStatus) {
  let status = initialStatus;
  const observed = [];
  for (const model of models) {
    if (status?.models?.currentModelId !== model.id) {
      await runtime.setConfigOption({ handle, key: "model", value: model.id });
      status = await runtime.getStatus({ handle });
    }
    if (status?.models?.currentModelId !== model.id) throw new Error("MODEL_DISCOVERY_INVALID");
    const controls = currentAcpModelControls(status, model.id);
    observed.push({ id: model.id, label: model.label,
      ...(model.description === undefined ? {} : { description: model.description }),
      ...(controls === undefined ? {} : { controls }) });
  }
  // The caller discards this session in its finally block; no human session or
  // global model preference was selected or restored during discovery.
  return observed;
}

/** Read at most the host-private catalog bound; absence fails only this disposable discovery observation. */
async function readNativeCodexCatalog(file) {
  let handle;
  try {
    if (typeof file !== "string" || file.length === 0) throw new Error("MODEL_DISCOVERY_INVALID");
    handle = await open(file, "r");
    const buffer = Buffer.alloc(131073);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > 131072) throw new Error("MODEL_DISCOVERY_INVALID");
    return parseNativeCodexModelCatalog(buffer.toString("utf8", 0, length));
  } catch {
    throw new Error("MODEL_DISCOVERY_INVALID");
  } finally { await handle?.close(); }
}
