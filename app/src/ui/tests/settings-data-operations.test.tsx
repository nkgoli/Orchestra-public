/** Checks backup coverage, scoped restore confirmation, shell-owned file selection, and stable Settings rendering. */

import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { SettingsDataOperations } from "../SettingsDataOperations.js";
import type { BackupSummary } from "../../core/backup.js";
import type { ScopeDescriptor } from "../../core/scope.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Creates the data-operations Settings mount. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts Settings and removes its container. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Renders inside StrictMode so effect and render behavior are exercised under development checks. */
function render(node: React.ReactNode): void {

  act(() => root.render(<StrictMode>{node}</StrictMode>));
}

const scope: ScopeDescriptor = {
  organization: "acme",
  environment: "production",
  projectId: "p1",
  projectName: "Ledger",
  dataClassification: "confidential",
  authorizationGeneration: "auth-1",
};

const complete: BackupSummary = {
  backupId: "bk-full",
  createdAt: "2026-07-20T10:00:00.000Z",
  coverage: "database_and_artifacts",
  schemaVersion: "1.3.0",
  serviceVersion: "0.4.0",
  underLegalHold: false,
};

const partial: BackupSummary = {
  ...complete,
  backupId: "bk-db",
  coverage: "database_only",
};

/** Orders the fixed schema strings in these cases; this test stub is not a semantic-version parser. */
const compareSchema = (left: string, right: string) =>
  left === right ? 0 : left > right ? 1 : -1;

/** Mounts complete and database-only backup fixtures with inspectable action callbacks and case overrides. */
function renderSettings(overrides: Partial<React.ComponentProps<typeof SettingsDataOperations>> = {}) {
  const props: React.ComponentProps<typeof SettingsDataOperations> = {
    backups: [complete, partial],
    serviceSchemaVersion: "1.3.0",
    compareSchema,
    scope,
    onCreateBackup: vi.fn(),
    onRestore: vi.fn(),
    onExportDefinition: vi.fn(),
    onChooseImportFile: vi.fn(),
    ...overrides,
  };
  render(<SettingsDataOperations {...props} />);
  return props;
}

it("UI-157/NFR-MNT-001: settings-data-operations scenario", async () => {
  {
    await assertUICase("never labels a database-only backup as complete", () => {
        renderSettings();
        expect(container.querySelector("h2")).toBeNull();

        expect([...container.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual([
          "Backups", "Project definition",
        ]);
        const label = container.querySelector("[data-testid=backup-kind-bk-db]")!.textContent!;
        expect(label).toContain("not included");
        expect(label).not.toContain("Complete");
        expect(
          container.querySelector("[data-testid=backup-incomplete-bk-db]"),
        ).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("labels a full backup as complete and adds no warning", () => {
        renderSettings();
        expect(container.querySelector("[data-testid=backup-kind-bk-full]")?.textContent).toBe(
          "Complete project backup",
        );
        expect(container.querySelector("[data-testid=backup-incomplete-bk-full]")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  {
    await assertUICase("states the exact scope and the discontinuity, not a generic are-you-sure", () => {
        renderSettings();

        act(() =>
          container.querySelector<HTMLButtonElement>("[data-testid=restore-bk-full]")!.click(),
        );

        expect(
          container.querySelector("[data-testid=confirm-scope-bk-full]")?.textContent,
        ).toContain("acme / production / Ledger (confidential)");

        const consequences = container.querySelector(
          "[data-testid=confirm-consequences-bk-full]",
        )!.textContent!;
        expect(consequences).toContain("will be destroyed");
        expect(consequences).toContain("safety backup");
        // The load-bearing sentence: a restore is not time travel.
        expect(consequences).toContain("is not reversed");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("only restores after the confirmation is opened", () => {
        const props = renderSettings();
        // No confirm control exists until the user asks for one.
        expect(container.querySelector("[data-testid=confirm-restore-bk-full]")).toBeNull();

        act(() =>
          container.querySelector<HTMLButtonElement>("[data-testid=restore-bk-full]")!.click(),
        );

        act(() =>
          container
            .querySelector<HTMLButtonElement>("[data-testid=confirm-restore-bk-full]")!
            .click(),
        );
        expect(props.onRestore).toHaveBeenCalledWith("bk-full");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("blocks restore outright under legal hold and says why", () => {
        renderSettings({
          backups: [{ ...complete, underLegalHold: true }],
        });

        act(() =>
          container.querySelector<HTMLButtonElement>("[data-testid=restore-bk-full]")!.click(),
        );
        const alert = container.querySelector("[data-testid=refusal-bk-full]")!;
        expect(alert.getAttribute("role")).toBe("alert");
        expect(alert.textContent).toContain("legal hold");
        expect(
          container.querySelector<HTMLButtonElement>("[data-testid=confirm-restore-bk-full]")!
            .disabled,
        ).toBe(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("blocks a backup newer than the running service", () => {
        renderSettings({ backups: [{ ...complete, schemaVersion: "1.9.0" }] });

        act(() =>
          container.querySelector<HTMLButtonElement>("[data-testid=restore-bk-full]")!.click(),
        );
        expect(container.querySelector("[data-testid=refusal-bk-full]")?.textContent).toContain(
          "newer than the running service",
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("disables restore when scope is indeterminate rather than confirming blind", () => {
        renderSettings({ scope: undefined });

        act(() =>
          container.querySelector<HTMLButtonElement>("[data-testid=restore-bk-full]")!.click(),
        );
        expect(
          container.querySelector("[data-testid=confirm-scope-bk-full]")?.textContent,
        ).toContain("Scope unavailable");
        expect(
          container.querySelector<HTMLButtonElement>("[data-testid=confirm-restore-bk-full]")!
            .disabled,
        ).toBe(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  {
    await assertUICase("says plainly that an export carries no history or credentials", () => {
        renderSettings();
        expect(container.textContent).toContain("no runs, messages, work items, or credentials");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("routes file choice through the shell rather than a renderer path", () => {
        const props = renderSettings();

        act(() =>
          container
            .querySelector<HTMLButtonElement>("[data-testid=import-definition]")!
            .click(),
        );
        // The component asks the shell to choose; it never receives or holds a path.
        expect(props.onChooseImportFile).toHaveBeenCalledOnce();

        act(() =>
          container
            .querySelector<HTMLButtonElement>("[data-testid=export-definition]")!
            .click(),
        );
        expect(props.onExportDefinition).toHaveBeenCalledOnce();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("Without a backup service it explains update backups and shows no dead controls", () => {
        renderSettings({ backups: [], onCreateBackup: undefined, onRestore: undefined, onExportDefinition: undefined });
        expect(container.querySelector("[role=status]")?.textContent?.replace(/\s+/gu, " ")).toBe(
          "Orchestra saves a copy of its database before an update changes it, and puts that copy back if the update fails. Making or restoring your own backups here isn't available yet.",
        );
        expect(container.querySelector("[data-testid=create-complete-backup]")).toBeNull();
        expect(container.querySelector("[data-testid=create-state-backup]")).toBeNull();
        expect(container.querySelector("[data-testid=export-definition]")).toBeNull();
        expect(container.textContent).not.toContain("not connected");
        expect(container.querySelector<HTMLButtonElement>("[data-testid=import-definition]")?.disabled).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("offers both backup kinds explicitly rather than one ambiguous button", () => {
        const props = renderSettings();

        act(() =>
          container
            .querySelector<HTMLButtonElement>("[data-testid=create-state-backup]")!
            .click(),
        );
        expect(props.onCreateBackup).toHaveBeenCalledWith("database_only");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  {
    await assertUICase("does not recompute an unchanged hidden panel during a parent render", () => {
        let backupIterationCount = 0;
        const stableBackups = new Proxy<readonly BackupSummary[]>([complete], {

          /** Counts backup-list map access while preserving ordinary array reads to detect redundant rendering. */
          get(target, property, receiver) {
            if (property === "map") backupIterationCount += 1;
            return Reflect.get(target, property, receiver);
          },
        });
        const props: React.ComponentProps<typeof SettingsDataOperations> = {
          backups: stableBackups,
          serviceSchemaVersion: "1.3.0",
          compareSchema,
          scope,
        };

        render(<SettingsDataOperations {...props} />);
        const initialIterationCount = backupIterationCount;
        expect(initialIterationCount).toBeGreaterThan(0);

        render(<SettingsDataOperations {...props} />);

        expect(backupIterationCount).toBe(initialIterationCount);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
