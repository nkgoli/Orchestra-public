/** Checks configuration-only import/export and the prerequisites and consequences displayed for backup restoration. */

import { it, expect } from "vitest";
import {
  backupKindLabel,
  discontinuityGapLabel,
  isCompleteBackup,
  refuseRestoreReason,
  restoreConsequences,
  type BackupSummary,
} from "../backup.js";
import {
  DEFINITION_SCHEMA_VERSION,
  exportDefinition,
  importDefinition,
  MAX_DEFINITION_BYTES,
} from "../project-definition.js";
import { assertUICase } from "../../tests/scenario-case.js";

const definition = {
  schemaVersion: DEFINITION_SCHEMA_VERSION,
  projectName: "Ledger",
  agents: [{ id: "a1", roleRef: "role:backend" }],
  workflows: [{ id: "w1", version: "1.0.0" }],
  policyRefs: ["policy:standard"],
  providerRefs: ["connection:anthropic-prod"],
  channels: [{ id: "c1", name: "Project room" }],
};

const context = { resolvesReference: () => true };

it("UI-157/NFR-MNT-001: local-data-operations scenario", async () => {
  {
    await assertUICase("exports a clean definition", () => {
        const result = exportDefinition(definition);
        expect(result.ok).toBe(true);
        if (result.ok) expect(JSON.parse(result.json).projectName).toBe("Ledger");
      }, { before: [], after: [] });

    await assertUICase("fails rather than redacting when a secret would be embedded", () => {
        // Redaction is a filter that fails open; one missed field is a leaked key.
        for (const [key, value] of [
          ["apiKey", "abc"],
          ["providerToken", "abc"],
          ["password", "hunter2"],
          ["authorization", "Bearer abc"],
        ] as const) {
          const result = exportDefinition({ ...definition, [key]: value });
          expect(result.ok, key).toBe(false);
          if (!result.ok) expect(result.reason).toBe("secretPresent");
        }
      }, { before: [], after: [] });

    await assertUICase("catches credential-shaped values even under an innocent key name", () => {
        const sneaky = { ...definition, note: "sk-abcdefghijklmnopqrstuvwx" };
        const result = exportDefinition(sneaky);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("secretPresent");
      }, { before: [], after: [] });

    await assertUICase("finds a secret nested deep in the structure", () => {
        const nested = {
          ...definition,
          agents: [{ id: "a1", roleRef: "r", config: { deep: { apiKey: "x" } } }],
        };
        const result = exportDefinition(nested);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.detail).toContain("apiKey");
      }, { before: [], after: [] });

    await assertUICase("refuses runtime history so export cannot become an exfiltration channel", () => {
        for (const key of ["events", "runs", "messages", "workItems", "audit", "memory"]) {
          const result = exportDefinition({ ...definition, [key]: [] });
          expect(result.ok, key).toBe(false);
          if (!result.ok) expect(result.reason).toBe("runtimeHistoryPresent");
        }
      }, { before: [], after: [] });
  }

  {
    await assertUICase("produces a reviewed diff rather than mutating anything", () => {
        const result = importDefinition(JSON.stringify(definition), context);
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.diff.projectName).toBe("Ledger");
          // Provider connections always import unauthorized.
          expect(result.diff.requiresAuthorization).toEqual(["connection:anthropic-prod"]);
        }
      }, { before: [], after: [] });

    await assertUICase("rejects a file that tries to carry authority", () => {
        for (const key of [
          "permissions",
          "grants",
          "policyDefinition",
          "scopes",
          "entitlements",
        ]) {
          const hostile = JSON.stringify({ ...definition, [key]: ["*"] });
          const result = importDefinition(hostile, context);
          expect(result.ok, key).toBe(false);
          if (!result.ok) expect(result.reason).toBe("authorityClaim");
        }
      }, { before: [], after: [] });

    await assertUICase("rejects an embedded URL rather than fetching it", () => {
        // Server-side fetching of attacker-supplied URLs is SSRF.
        const hostile = JSON.stringify({
          ...definition,
          workflows: [{ id: "w1", version: "1.0.0", source: "https://evil.example.com/x" }],
        });
        const result = importDefinition(hostile, context);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("remoteReference");
      }, { before: [], after: [] });

    await assertUICase("fails an unresolvable policy reference instead of degrading to a default", () => {
        const result = importDefinition(JSON.stringify(definition), {
          resolvesReference: () => false,
        });
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.reason).toBe("unresolvedReference");
          expect(result.detail).toBe("policy:standard");
        }
      }, { before: [], after: [] });

    await assertUICase("rejects malformed, oversized, and wrong-schema files", () => {
        expect(importDefinition("not json", context)).toMatchObject({ reason: "malformed" });
        expect(importDefinition("[]", context)).toMatchObject({ reason: "malformed" });
        expect(
          importDefinition(JSON.stringify({ ...definition, schemaVersion: 99 }), context),
        ).toMatchObject({ reason: "unsupportedSchema" });
        expect(
          importDefinition("x".repeat(MAX_DEFINITION_BYTES + 1), context),
        ).toMatchObject({ reason: "tooLarge" });
      }, { before: [], after: [] });

    await assertUICase("rejects a secret arriving through an import as well as an export", () => {
        const hostile = JSON.stringify({ ...definition, apiKey: "abc" });
        expect(importDefinition(hostile, context)).toMatchObject({ reason: "secretPresent" });
      }, { before: [], after: [] });

    await assertUICase("diffs against the current definition instead of overwriting it", () => {
        const current = { ...definition, channels: [{ id: "c-old", name: "Old" }] };
        const result = importDefinition(JSON.stringify(definition), {
          resolvesReference: () => true,
          current,
        });
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.diff.added).toEqual(["c1"]);
          expect(result.diff.removed).toEqual(["c-old"]);
        }
      }, { before: [], after: [] });
  }

  {
    await assertUICase("labels a database-only backup as excluding artifacts", () => {
        expect(backupKindLabel("database_only")).toContain("not included");
        expect(backupKindLabel("database_only")).not.toContain("Complete");
        expect(isCompleteBackup("database_only")).toBe(false);
      }, { before: [], after: [] });

    await assertUICase("labels a full backup as complete", () => {
        expect(backupKindLabel("database_and_artifacts")).toBe("Complete project backup");
        expect(isCompleteBackup("database_and_artifacts")).toBe(true);
      }, { before: [], after: [] });
  }

  {
    const backup: BackupSummary = {
        backupId: "bk-1",
        createdAt: "2026-07-20T10:00:00.000Z",
        coverage: "database_and_artifacts",
        schemaVersion: "1.3.0",
        serviceVersion: "0.4.0",
        underLegalHold: false,
      };

    /** Compares the fixed schema strings used by these cases; this stub is not a semantic-version parser. */
    const compareSchema = (left: string, right: string) =>
        left === right ? 0 : left > right ? 1 : -1;

    const base = {
        backup,
        serviceSchemaVersion: "1.3.0",
        verified: true,
        confirmed: true,
        compareSchema,
      };

    await assertUICase("permits a verified, confirmed, same-schema restore", () => {
        expect(refuseRestoreReason(base)).toBeUndefined();
      }, { before: [], after: [] });

    await assertUICase("refuses an unverified backup before anything is touched", () => {
        expect(refuseRestoreReason({ ...base, verified: false })).toBe("unverified");
      }, { before: [], after: [] });

    await assertUICase("refuses outright under legal hold — not a warning to click through", () => {
        expect(
          refuseRestoreReason({ ...base, backup: { ...backup, underLegalHold: true } }),
        ).toBe("legalHold");
      }, { before: [], after: [] });

    await assertUICase("refuses a backup newer than the running service, keeping schema forward-only", () => {
        expect(
          refuseRestoreReason({ ...base, backup: { ...backup, schemaVersion: "1.9.0" } }),
        ).toBe("schemaNewerThanService");
      }, { before: [], after: [] });

    await assertUICase("requires the destructive confirmation", () => {
        expect(refuseRestoreReason({ ...base, confirmed: false })).toBe("notConfirmed");
      }, { before: [], after: [] });

    await assertUICase("states the discontinuity consequences rather than a generic are-you-sure", () => {
        const consequences = restoreConsequences(backup);
        expect(consequences.destroysCommittedHistorySince).toBe(backup.createdAt);
        expect(consequences.takesPreRestoreSafetyBackup).toBe(true);
        // The load-bearing one: a restore is not time travel.
        expect(consequences.externalEffectsNotReversed).toBe(true);
      }, { before: [], after: [] });

    await assertUICase("renders a completed restore as a gap, never as continuous history", () => {
        const label = discontinuityGapLabel({
          restoredBy: "alex",
          restoredAt: "2026-07-24T12:00:00.000Z",
          backupId: "bk-1",
          backupCreatedAt: "2026-07-20T10:00:00.000Z",
          storeGenerationBefore: 4,
          storeGenerationAfter: 5,
        });
        expect(label).toContain("no longer held locally");
        expect(label).toContain("not reversed");
      }, { before: [], after: [] });
  }
}, 120_000);
