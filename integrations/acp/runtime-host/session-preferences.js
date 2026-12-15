/** Restore exact model and execution preferences on ACP sessions. Explicit retries require retained conversation history; unused broken sessions may be replaced only through the guarded recovery path. */
import { isMissingCodexRollout } from "./session-preparation-diagnostics.js";
import { hasOnlySyntheticMcpStartupHistory } from "./readiness-startup-history.js";

/** A retry must load its saved provider conversation, never silently start over. */
export async function retainedConversationOptions(store, sessionKey, required, relocation, mode = "persistent") {
  // ACPX gives each oneshot probe a fresh record; an old readiness record and
  // its previous cwd must never turn that check into a provider resume.
  if (mode === "oneshot") {
    if (required) throw Object.assign(new Error("CONFIGURATION_INVALID"), { code: "CONFIGURATION_INVALID" });
    return {};
  }
  if (!required && !relocation) return {};
  const record = await store.load(sessionKey);
  if (!required && !record) return {};
  if (!record?.acpSessionId || record.acpx?.reset_on_next_ensure === true) {
    throw Object.assign(new Error("TASK_RETRY_CONTEXT_UNAVAILABLE"), {
      code: "TASK_RETRY_CONTEXT_UNAVAILABLE",
    });
  }
  if (relocation && record.cwd !== relocation.previousCwd && record.cwd !== relocation.currentCwd) {
    throw Object.assign(new Error("TASK_RETRY_CONTEXT_UNAVAILABLE"), { code: "TASK_RETRY_CONTEXT_UNAVAILABLE" });
  }
  return { resumeSessionId: record.acpSessionId, requireExisting: true };
}

/** Read an advertised preference, normalizing boolean controls to the adapter on/off vocabulary. */
function configOptionValue(status, key) {
  const options = status?.details?.configOptions;
  if (!Array.isArray(options)) return undefined;
  const option = options.find((candidate) => candidate?.id === key);
  if (typeof option?.currentValue === "boolean") {
    return option.currentValue ? "on" : "off";
  }
  return typeof option?.currentValue === "string"
    ? option.currentValue
    : undefined;
}

/** Distinguish a missing control inventory from an advertised inventory with no matching option. */
function advertisedConfigOptionIds(status) {
  const options = status?.details?.configOptions;
  return Array.isArray(options)
    ? new Set(
        options.flatMap((candidate) =>
          typeof candidate?.id === "string" ? [candidate.id] : [],
        ),
      )
    : undefined;
}

/** Choose an advertised alias for an explicitly requested control, refusing unsupported settings instead of silently ignoring them. */
function exactPreferenceKey(advertised, semanticKey) {
  const aliases =
    semanticKey === "effort"
      ? ["reasoning_effort", "effort"]
      : semanticKey === "fast"
        ? ["fast-mode", "fast"]
        : [semanticKey];
  if (advertised === undefined) return aliases.at(-1);
  const selected = aliases.find((candidate) => advertised.has(candidate));
  if (selected === undefined) {
    throw configurationError(`ACP ${semanticKey} preference is unsupported`,
      semanticKey === "effort" ? "EFFORT_CONTROL_UNAVAILABLE" : "SPEED_CONTROL_UNAVAILABLE");
  }
  return selected;
}

/** Find the optional speed control needed to disable fast mode; no advertised control means no write is needed. */
function standardSpeedPreferenceKey(advertised) {
  if (advertised === undefined) return "fast";
  return ["fast-mode", "fast"].find((candidate) => advertised.has(candidate));
}

/** Fixed, content-free Codex defaults also applied by its adapter on resume. */
export function codexAdapterConfiguration(preferences) {
  if (
    (preferences.experimentalContextManagement !== undefined &&
      typeof preferences.experimentalContextManagement !== "boolean") ||
    (preferences.experimentalContextManagement === true &&
      preferences.model !== "gpt-6-astra")
  ) {
    throw configurationError(
      "Experimental context management requires Codex with gpt-6-astra",
    );
  }
  return JSON.stringify({
    // Provider transport retries must eventually return a terminal receipt to
    // Orchestra. Never inherit the desktop's indefinite-reconnect preference.
    "features.unbounded_connection_retries": false,
    // Explicit false fences off the user's personal/project Codex defaults.
    "features.context_management.experimental_mode":
      preferences.experimentalContextManagement === true,
    ...(preferences.model === undefined ? {} : { model: preferences.model }),
    ...(preferences.effort === undefined
      ? {}
      : { model_reasoning_effort: preferences.effort }),
    ...(preferences.speed === undefined
      ? {}
      : { service_tier: preferences.speed === "fast" ? "fast" : null }),
  });
}

/** Apply the model before dependent controls, refresh their inventory after each write, and verify every requested value exactly. */
export async function applyAndVerifySessionPreferences(
  runtime,
  handle,
  preferences,
) {
  // ACPX's model write resolves and flushes the retained control session itself.
  // Only the inventory after that write can describe the selected model's controls.
  if (preferences.model !== undefined) {
    await runtime.setConfigOption({
      handle,
      key: "model",
      value: preferences.model,
    });
  }
  let status = await runtime.getStatus({ handle });
  // Model restoration can change the adapter's control list. Never apply aliases
  // cached before that transition (or before another preference changed it).
  const requested = [];
  if (preferences.effort !== undefined) {
    const key = exactPreferenceKey(advertisedConfigOptionIds(status), "effort");
    requested.push([key, preferences.effort]);
    await runtime.setConfigOption({ handle, key, value: preferences.effort });
    status = await runtime.getStatus({ handle });
  }
  if (preferences.speed !== undefined) {
    const advertised = advertisedConfigOptionIds(status);
    const key =
      preferences.speed === "fast"
        ? exactPreferenceKey(advertised, "fast")
        : standardSpeedPreferenceKey(advertised);
    if (key !== undefined) {
      const value = preferences.speed === "fast" ? "on" : "off";
      requested.push([key, value]);
      // A resumed adapter can omit optional controls on a new control connection.
      // Do not open one just to reapply a speed that it already reports exactly.
      if (configOptionValue(status, key) !== value) {
        await runtime.setConfigOption({ handle, key, value });
        status = await runtime.getStatus({ handle });
      }
    }
  }
  if (
    preferences.model !== undefined &&
    status.models?.currentModelId !== preferences.model
  ) {
    throw configurationError(
      "ACP model preference was not applied exactly; identity was not verified",
      "MODEL_IDENTITY_MISMATCH",
    );
  }
  for (const [key, value] of requested) {
    if (value !== undefined && configOptionValue(status, key) !== value) {
      throw configurationError(`ACP ${key} preference was not applied exactly`);
    }
  }
}

/**
 * Applies Orchestra's canonical project preferences to an ensured ACP session.
 * A persisted provider session may restore stale adapter defaults even though
 * Orchestra's own conversation and project configuration are current. Repair
 * that provider-local cache once, without widening the project or roster
 * failure boundary, then fail closed if a fresh session is also incompatible.
 */
export async function applyOrReplaceSessionPreferences(
  runtime,
  handle,
  ensureOptions,
  preferences,
  emptySessionRecovery,
) {
  try {
    await applyAndVerifySessionPreferences(runtime, handle, preferences);
    return handle;
  } catch (error) {
    // Explicit Task retry must preserve its provider conversation even when
    // preferences cannot be restored. Return the real failure without discarding history.
    if (ensureOptions.requireExisting ||
      ["EFFORT_CONTROL_UNAVAILABLE", "SPEED_CONTROL_UNAVAILABLE"].includes(error?.preparationReasonCode)) throw error;
    if (isConfigurationError(error)) {
      await discardProviderSession(
        runtime,
        handle,
        "stale-session-preferences",
      );
    } else if (
      !(await prepareEmptySessionReplacement(
        runtime,
        handle,
        ensureOptions,
        error,
        emptySessionRecovery,
      ))
    ) {
      throw error;
    }
  }

  const freshOptions = { ...ensureOptions };
  delete freshOptions.resumeSessionId;
  const replacement = await runtime.ensureSession(freshOptions);
  try {
    await applyAndVerifySessionPreferences(runtime, replacement, preferences);
    return replacement;
  } catch (error) {
    if (isConfigurationError(error)) {
      await discardProviderSession(
        runtime,
        replacement,
        "fresh-session-preferences-invalid",
      );
    }
    throw error;
  }
}

/** ACPX persists prompt submission before provider dispatch. Missing/uncertain data fails closed. */
function isUnsubmittedSession(record, handle, options, startupServerNames) {
  return (
    record?.schema === "acpx.session.v1" &&
    record.acpxRecordId === (handle.acpxRecordId ?? handle.sessionKey) &&
    record.acpxRecordId === options.sessionKey &&
    record.cwd === options.cwd &&
    record.lastSeq === 0 &&
    record.lastPromptAt === undefined &&
    Array.isArray(record.messages) &&
    (record.messages.length === 0 ||
      hasOnlySyntheticMcpStartupHistory(record.messages, startupServerNames)) &&
    record.cumulative_token_usage !== undefined &&
    Object.keys(record.cumulative_token_usage).length === 0 &&
    record.request_token_usage !== undefined &&
    Object.keys(record.request_token_usage).length === 0 &&
    record.cumulative_cost === undefined
  );
}

/** Allow missing-rollout recovery only for a proven unused Codex session, rechecking identity and active-turn fences after releasing ownership. */
async function prepareEmptySessionReplacement(
  runtime,
  handle,
  options,
  error,
  recovery,
) {
  // Do not interpret general transport/auth failures as lost history. This is the
  // observed Codex missing-rollout failure from an unused provider-local thread.
  if (
    !recovery ||
    options.agent !== "codex" ||
    options.mode !== "persistent" ||
    options.resumeSessionId !== undefined
  ) {
    recovery?.observe?.("INELIGIBLE");
    return false;
  }
  if (!isMissingCodexRollout(error)) return false;
  if (!recovery.canReplace()) {
    recovery.observe?.("ACTIVE_TURN");
    return false;
  }
  const recordId = handle.acpxRecordId ?? handle.sessionKey;
  const record = await recovery.store.load(recordId);
  if (
    !isUnsubmittedSession(record, handle, options, recovery.startupServerNames)
  ) {
    recovery.observe?.("RECORD_NOT_UNSUBMITTED");
    return false;
  }
  // Release only this runtime's local ownership, without closing/deleting a
  // provider thread. ACPX's persisted reset marker starts a new session on ensure.
  await runtime.close({
    handle,
    reason: "orchestra-empty-session-not-resumable",
  });
  const current = await recovery.store.load(recordId);
  if (
    !recovery.canReplace() ||
    !isUnsubmittedSession(
      current,
      handle,
      options,
      recovery.startupServerNames,
    ) ||
    current.acpSessionId !== record.acpSessionId
  ) {
    recovery.observe?.("RECORD_CHANGED");
    return false;
  }
  await recovery.store.save({
    ...current,
    acpx: { ...current.acpx, reset_on_next_ensure: true },
  });
  recovery.observe?.("RESET_MARKED");
  return true;
}

/** Keep the closed Manager transcript for diagnosis. Only a subsequent authorized
 * session may start fresh. This marker never dispatches or replays a turn. */
export async function markOversizedManagerConversation(store, role, sessionKey, session, isCurrent) {
  if (role !== "manager" || session.mode !== "persistent" ||
      session.lastFailure !== "PROVIDER_REQUEST_TOO_LARGE" || !isCurrent()) return false;
  const { handle, cwd } = session;
  if (handle.sessionKey !== sessionKey || (handle.acpxRecordId ?? sessionKey) !== sessionKey ||
      !handle.backendSessionId || !cwd || handle.cwd !== cwd) return false;
  const record = await store.load(sessionKey);
  if (!isCurrent() || session.lastFailure !== "PROVIDER_REQUEST_TOO_LARGE" ||
      record?.schema !== "acpx.session.v1" || record.closed !== true ||
      record.acpxRecordId !== sessionKey || record.acpSessionId !== handle.backendSessionId ||
      record.cwd !== cwd || record.acpx?.reset_on_next_ensure === true) return false;
  await store.save({ ...record, acpx: { ...record.acpx, reset_on_next_ensure: true } });
  return true;
}

/** Explicitly discard the selected provider cache when the caller has established that replacement is allowed. */
async function discardProviderSession(runtime, handle, reason) {
  await runtime.close({
    handle,
    reason: `orchestra-${reason}`,
    discardPersistentState: true,
  });
}

/** Tag a preference refusal for the replacement policy, optionally retaining a bounded preparation reason. */
function configurationError(message, preparationReasonCode) {
  return Object.assign(new Error(message), {
    code: "CONFIGURATION_INVALID",
    ...(preparationReasonCode === undefined ? {} : { preparationReasonCode }),
  });
}

/** Recognize explicit preference refusals without treating general transport failures as configuration problems. */
function isConfigurationError(error) {
  return error?.code === "CONFIGURATION_INVALID";
}
