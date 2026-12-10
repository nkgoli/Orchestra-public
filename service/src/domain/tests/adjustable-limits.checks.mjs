/** ADR-327: the adjustable-limit registry, Settings changes, limits.json readings and the values use sites read. */
import assert from "node:assert/strict";
import {
  ADJUSTABLE_LIMIT_APPLIES_LABELS, ADJUSTABLE_LIMIT_GROUPS, ADJUSTABLE_LIMIT_GROUP_LABELS, ADJUSTABLE_LIMIT_KEYS, ADJUSTABLE_LIMITS,
  AdjustableLimitError, DEFAULT_ADJUSTABLE_LIMITS, FILE_LIMIT_KEYS, LIMITS_FILE_NAME, MAX_PARALLEL_SUBAGENTS, SETTINGS_LIMIT_KEYS,
  adjustableLimits, applyLimitSettingsChange, isAdjustableLimitKey, isValidLimitValue, limitAmount, limitsFileTemplate,
  parseLimitSettingsChange, parseLimitsFile,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** The refusal code a call throws. */
const refusal = (call) => {
  try { call(); } catch (error) { assert.ok(error instanceof AdjustableLimitError); return [error.code, error.key]; }
  assert.fail("expected a refusal");
};

/** Verify the registry's shape and every rule a Settings change or limits.json entry passes through. */
export async function verifyContract() {
  await assertContractCase("ADR-327: Settings holds the main limits; every limit has a default inside its range and fits the wire view", () => {
    assert.deepEqual(SETTINGS_LIMIT_KEYS, [
      "taskRetries", "taskTakeovers", "taskRestarts", "taskStartAttempts", "agentDecisionCorrections", "agentRecoveryWakeups", "agentTurnRetries",
      "turnHours", "shellCommandSeconds", "runtimeStartSeconds", "gitOperationSeconds", "previewSessionHours", "humanWaitMinutes",
      "executionRequestsPerMinute", "agentOverviewKib", "agentDetailKib", "agentConversationMessages", "subagentContextKib", "projectMemoryItems",
      "attachmentsPerMessage", "attachmentMegabytes", "outputMediaMegabytes", "previewAssetMegabytes", "taskCheckoutRetentionHours", "artifactReadKib",
      "parallelSubagents", "repositoryFiles", "repositoryMegabytes",
    ]);
    assert.equal(FILE_LIMIT_KEYS.length + SETTINGS_LIMIT_KEYS.length, ADJUSTABLE_LIMIT_KEYS.length);
    assert.ok(FILE_LIMIT_KEYS.length >= 60 && ADJUSTABLE_LIMIT_KEYS.length <= 200, "the wire view lists at most 200 limits");
    for (const key of ADJUSTABLE_LIMIT_KEYS) {
      const limit = ADJUSTABLE_LIMITS[key];
      assert.match(key, /^[a-z][A-Za-z0-9]{0,63}$/u, key);
      assert.ok(Number.isSafeInteger(limit.minimum) && Number.isSafeInteger(limit.maximum) && Number.isSafeInteger(limit.default), key);
      assert.ok(limit.minimum >= 0 && limit.minimum <= limit.default && limit.default <= limit.maximum, key);
      assert.ok(limit.label.length > 0 && limit.label.length <= 120, key);
      assert.ok(limit.description.length > 0 && limit.description.length <= 400, key);
      assert.ok(limit.unitLabel.length > 0 && limit.unitLabel.length <= 40, key);
      assert.ok(ADJUSTABLE_LIMIT_GROUPS.includes(limit.group), key);
      assert.ok(Object.hasOwn(ADJUSTABLE_LIMIT_APPLIES_LABELS, limit.applies), key);
      // Settings values apply while Orchestra runs; limits.json is read when it starts.
      if (limit.source === "file") assert.equal(limit.applies, "nextStart", key);
      else assert.notEqual(limit.applies, "nextStart", key);
      assert.equal(isAdjustableLimitKey(key), true);
    }
    assert.equal(isAdjustableLimitKey("toString"), false, "inherited names are not limits");
    assert.deepEqual(Object.keys(ADJUSTABLE_LIMIT_GROUP_LABELS), [...ADJUSTABLE_LIMIT_GROUPS]);
    assert.equal(LIMITS_FILE_NAME, "limits.json");
  });

  await assertContractCase("ADR-327: defaults keep earlier behavior, single files are 30 MiB, and limits that guard stored records can only be raised", () => {
    assert.equal(ADJUSTABLE_LIMITS.parallelSubagents.default, MAX_PARALLEL_SUBAGENTS);
    assert.equal(ADJUSTABLE_LIMITS.executionRequestLimit.default, 500);
    assert.deepEqual([ADJUSTABLE_LIMITS.customRequestRetries.default, ADJUSTABLE_LIMITS.customRequestRetries.minimum, ADJUSTABLE_LIMITS.customRequestRetries.maximum, ADJUSTABLE_LIMITS.customRequestRetries.source], [2, 0, 6, "file"]);
    assert.equal(ADJUSTABLE_LIMITS.executionRequestsPerMinute.default, 60);
    assert.equal(ADJUSTABLE_LIMITS.modelIdleSeconds.default, 600, "FR-RUNTIME-008/ADR-335: quiet reasoning gets ten minutes by default");
    assert.equal(ADJUSTABLE_LIMITS.compactionSeconds.default, 600, "FR-RUNTIME-008: context compaction also gets ten minutes by default");
    assert.equal(ADJUSTABLE_LIMITS.executionRequestsPerMinute.applies, "nextTurn");
    assert.deepEqual([ADJUSTABLE_LIMITS.taskRetries.default, ADJUSTABLE_LIMITS.taskTakeovers.default, ADJUSTABLE_LIMITS.turnHours.default,
      ADJUSTABLE_LIMITS.shellCommandSeconds.default, ADJUSTABLE_LIMITS.attachmentsPerMessage.default, ADJUSTABLE_LIMITS.attachmentMegabytes.default,
      ADJUSTABLE_LIMITS.localModelTurns.default, ADJUSTABLE_LIMITS.logRetentionDays.default], [2, 2, 24, 120, 10, 30, 1, 7]);
    // A single file may be 30 MiB in a checkout, an attachment and Output media.
    assert.deepEqual([ADJUSTABLE_LIMITS.checkoutFileMegabytes.default, ADJUSTABLE_LIMITS.outputMediaMegabytes.default], [30, 30]);
    // OpenCode refuses a shell timeout above ten minutes.
    assert.equal(ADJUSTABLE_LIMITS.shellCommandSeconds.maximum, 600);
    for (const key of ["checkoutFiles", "checkoutTreeMegabytes", "checkoutFileMegabytes", "gitHistoryMegabytes", "continuityConsultations"]) {
      assert.equal(ADJUSTABLE_LIMITS[key].minimum, ADJUSTABLE_LIMITS[key].default, key);
    }
  });

  await assertContractCase("ADR-327: a Settings change names only Settings limits with whole numbers in range, or null for the default", () => {
    assert.deepEqual(parseLimitSettingsChange({ taskRetries: 4, turnHours: null }), { taskRetries: 4, turnHours: null });
    assert.deepEqual(parseLimitSettingsChange({}), {});
    assert.deepEqual(parseLimitSettingsChange({ executionRequestsPerMinute: 90 }), { executionRequestsPerMinute: 90 });
    assert.deepEqual(refusal(() => parseLimitSettingsChange({ retries: 1 })), ["LIMIT_UNKNOWN", "retries"]);
    assert.deepEqual(refusal(() => parseLimitSettingsChange({ toolCallSeconds: 300 })), ["LIMIT_NOT_IN_SETTINGS", "toolCallSeconds"]);
    for (const value of [11, -1, 2.5, "3", true, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.deepEqual(refusal(() => parseLimitSettingsChange({ taskRetries: value })), ["LIMIT_VALUE_INVALID", "taskRetries"], String(value));
    }
    for (const value of [null, [], "taskRetries", 3]) {
      assert.deepEqual(refusal(() => parseLimitSettingsChange(value)), ["LIMIT_VALUE_INVALID", "values"], JSON.stringify(value));
    }
    assert.equal(isValidLimitValue("taskRetries", 0), true);
    assert.equal(isValidLimitValue("taskRetries", 10), true);
    assert.equal(isValidLimitValue("taskRetries", 10.0000001), false);
  });

  await assertContractCase("ADR-327: saved Settings keep only overrides, in registry order; null or the default removes one", () => {
    const saved = applyLimitSettingsChange({}, { turnHours: 48, taskRetries: 5 });
    assert.deepEqual(Object.keys(saved), ["taskRetries", "turnHours"]);
    assert.deepEqual(applyLimitSettingsChange(saved, { taskRetries: null }), { turnHours: 48 });
    assert.deepEqual(applyLimitSettingsChange(saved, { turnHours: ADJUSTABLE_LIMITS.turnHours.default }), { taskRetries: 5 });
    assert.deepEqual(applyLimitSettingsChange(saved, {}), saved);
  });

  await assertContractCase("ADR-327: limits.json entries apply one by one; notes are ignored and skipped entries say why", () => {
    assert.deepEqual(parseLimitsFile(undefined), { status: "absent", values: {}, rejected: [] });
    for (const text of ["{", "[1]", "null", "7", "\"text\""]) {
      assert.deepEqual(parseLimitsFile(text), { status: "invalid", values: {}, rejected: [] }, text);
    }
    const reading = parseLimitsFile(JSON.stringify({
      $schema: "anything", "// why": "slow network", toolCallSeconds: 300, logRetentionDays: 30,
      shellCommandSeconds: 300, toolCallSecond: 5, checkoutFiles: 5_000, modelOutputTokens: 1.5,
      [`x${"y".repeat(100)}`]: 1,
    }));
    assert.equal(reading.status, "read");
    assert.deepEqual(reading.values, { toolCallSeconds: 300, logRetentionDays: 30 });
    assert.deepEqual(reading.rejected, [
      { key: "shellCommandSeconds", code: "LIMIT_SET_IN_SETTINGS" },
      { key: "toolCallSecond", code: "LIMIT_UNKNOWN" },
      { key: "checkoutFiles", code: "LIMIT_VALUE_INVALID" },
      { key: "modelOutputTokens", code: "LIMIT_VALUE_INVALID" },
      { key: `x${"y".repeat(63)}`, code: "LIMIT_UNKNOWN" },
    ]);
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`unknown${index}`, 1]));
    assert.equal(parseLimitsFile(JSON.stringify(many)).rejected.length, 32, "the skipped list is bounded");
    assert.deepEqual(parseLimitsFile('{"executionRequestLimit":750}').values, { executionRequestLimit: 750 });
    for (const value of [0, 10_001, null, "500", 1.5]) {
      assert.deepEqual(parseLimitsFile(JSON.stringify({ executionRequestLimit: value })).rejected,
        [{ key: "executionRequestLimit", code: "LIMIT_VALUE_INVALID" }]);
    }
    assert.equal(parseLimitsFile('{"executionRequestsPerMinute":90}').rejected[0].code, "LIMIT_SET_IN_SETTINGS");
  });

  await assertContractCase("P10LIMITMIGRATE-01/ADR-338: a limits.json value at an earlier default moves to today's; any other value stays", () => {
    // A template pasted before 2026-10-02 pinned two minutes of model inactivity and 16 MiB checkout files.
    const pasted = parseLimitsFile(JSON.stringify({ modelIdleSeconds: 120, compactionSeconds: 180, checkoutFileMegabytes: 16, toolCallSeconds: 120 }));
    assert.deepEqual(pasted.values, { toolCallSeconds: 120 });
    assert.deepEqual(pasted.rejected, [{ key: "modelIdleSeconds", code: "LIMIT_FORMER_DEFAULT" },
      { key: "compactionSeconds", code: "LIMIT_FORMER_DEFAULT" },
      { key: "checkoutFileMegabytes", code: "LIMIT_FORMER_DEFAULT" }]);
    assert.deepEqual(parseLimitsFile('{"modelIdleSeconds":180,"checkoutFileMegabytes":64}').values, { modelIdleSeconds: 180, checkoutFileMegabytes: 64 });
    assert.deepEqual(parseLimitsFile('{"compactionSeconds":240}').values, { compactionSeconds: 240 }, "a custom compaction deadline stays");
    for (const key of FILE_LIMIT_KEYS) {
      for (const former of ADJUSTABLE_LIMITS[key].formerDefaults ?? []) {
        assert.notEqual(former, ADJUSTABLE_LIMITS[key].default, `${key} lists its current default as a former one`);
      }
    }
  });

  await assertContractCase("ADR-327: the limits.json template lists every file limit at its default and reads back cleanly", () => {
    const template = limitsFileTemplate();
    assert.ok(template.length <= 32_768 && template.endsWith("\n"));
    assert.deepEqual(Object.keys(JSON.parse(template)), [...FILE_LIMIT_KEYS]);
    assert.equal(JSON.parse(template).executionRequestLimit, 500);
    assert.equal(JSON.parse(template).modelIdleSeconds, 600);
    assert.equal(JSON.parse(template).compactionSeconds, 600);
    const reading = parseLimitsFile(template);
    assert.deepEqual([reading.status, reading.rejected], ["read", []]);
    for (const key of FILE_LIMIT_KEYS) assert.equal(reading.values[key], ADJUSTABLE_LIMITS[key].default, key);
  });

  await assertContractCase("ADR-327: use sites read a valid override or the default, converted to milliseconds or bytes", () => {
    let overrides = { turnHours: 48, toolCallSeconds: 9_999, taskRetries: 0 };
    const limits = adjustableLimits(() => overrides);
    assert.equal(limits.value("turnHours"), 48);
    assert.equal(limits.value("toolCallSeconds"), 120, "an out-of-range override falls back to the default");
    assert.equal(limits.value("taskRetries"), 0, "zero is a value, not a missing override");
    assert.equal(limits.value("modelIdleSeconds"), 600);
    overrides.modelIdleSeconds = 60;
    assert.equal(limitAmount(limits, "modelIdleSeconds"), 60_000, "an explicit shorter allowance still wins");
    overrides.modelIdleSeconds = 901;
    assert.equal(limitAmount(limits, "modelIdleSeconds"), 600_000, "an invalid allowance falls back to ten minutes");
    overrides = {};
    assert.equal(limits.value("turnHours"), 24, "the source is read on every use");
    assert.deepEqual([
      limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "shellCommandSeconds"), limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "chatroomDeadlineMinutes"),
      limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "turnHours"), limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "logRetentionDays"),
      limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "agentOverviewKib"), limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "attachmentMegabytes"),
      limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "parallelSubagents"), limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "modelOutputTokens"),
    ], [120_000, 3_600_000, 86_400_000, 604_800_000, 8_192, 31_457_280, 6, 32_000]);
    for (const key of ADJUSTABLE_LIMIT_KEYS) assert.equal(DEFAULT_ADJUSTABLE_LIMITS.value(key), ADJUSTABLE_LIMITS[key].default, key);
  });
}
