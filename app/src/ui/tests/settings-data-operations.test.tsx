/** Checks backup coverage, scoped restore confirmation, shell-owned file selection, and stable Settings rendering. */

import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { SettingsDataOperations } from "../SettingsDataOperations.js";
import { SettingsProjectBackup, SettingsProjectStorage } from "../SettingsProjectStorage.js";
import type { ProjectStorageCategory } from "@orchestra/schemas/wire/project-archive";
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
    await assertUICase("project storage is on demand, keeps shared archives separate and queues scoped cleanup", async () => {
      const storage = vi.fn(async (projectId: string, category: ProjectStorageCategory) => ({
        projectId, category, partial: false, entries: 2, bytes: category === "archives" ? 8192 : 1024, cleanupAfterHours: 24,
      }));
      const client = { storage, queueCleanup: vi.fn(async () => undefined) };
      render(<SettingsProjectStorage scope={scope} client={client} />);
      expect(storage).not.toHaveBeenCalled();
      const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent === text)!;
      await act(async () => button("Measure storage").click());
      expect(storage).toHaveBeenCalledTimes(4);
      expect(container.textContent).toContain("Project files3 KiB");
      expect(container.textContent).toContain("8 KiB");
      expect(container.textContent).not.toContain("Compressed archive store");
      await act(async () => button("Measure shared archive store").click());
      expect(container.textContent).toContain("Compressed archive store");
      expect(container.textContent).toContain("Project files3 KiB");
      expect(client.queueCleanup).not.toHaveBeenCalled();
      await act(async () => button("Queue safe cleanup").click());
      expect(client.queueCleanup).toHaveBeenCalledWith(scope.projectId);
      expect(button("Queue safe cleanup").disabled).toBe(true);
      expect(container.textContent).toContain("Cleanup queued");
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("leaving the data panel aborts measurement and keeps cleanup disabled with retention off", async () => {
      const storage = vi.fn(async (projectId: string, category: ProjectStorageCategory, signal: AbortSignal) => {
        if (category === "archiveStore") await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { projectId, category, partial: true, entries: 0, bytes: 0, cleanupAfterHours: 0 };
      });
      const client = { storage, queueCleanup: vi.fn(async () => undefined) };
      render(<SettingsProjectStorage scope={scope} client={client} />);
      await act(async () => container.querySelector("button")!.click());
      expect(container.textContent).toContain("Partial total");
      expect(container.textContent).toContain("unavailable or turned off");
      expect(container.textContent).not.toContain("Queue safe cleanup");
      await act(async () => [...container.querySelectorAll("button")].find(item => item.textContent === "Measure shared archive store")!.click());
      const signal = storage.mock.calls.at(-1)![2];
      expect(signal.aborted).toBe(false);
      await act(async () => root.render(null));
      expect(signal.aborted).toBe(true);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("Settings exports the active project and restores only after a preview and a selected Git clone", async () => {
      const counts = { events: 120, tasks: 4, measurements: 9, files: 3, bytes: 4096 };
      const repository = { branch: "main", commit: "a".repeat(40) };
      const preview = { importId: "project-import:1", expiresAt: "2026-10-05T12:15:00.000Z", project: { id: "moving", name: "Moving day" },
        exportedAt: "2026-10-04T09:00:00.000Z", counts, repository, arrival: { checksTurnedOff: ["Tests"], agentsNeedingSetup: [] } };
      const folder = { selectionId: "workspace-selection:1", label: "Project files" };
      const archive = {
        readiness: vi.fn(async () => ({ ready: true, blockers: [], projectId: scope.projectId })),
        exportProject: vi.fn(async () => ({ projectId: scope.projectId, counts, repository, bytes: 2048, fileLabel: "Ledger.orchestra-project" })),
        stageImport: vi.fn(async () => preview), chooseCodeFolder: vi.fn(async () => folder),
        commitImport: vi.fn(async () => undefined), discardImport: vi.fn(async () => undefined),
      };
      const controls = { archive, knownProject: vi.fn(() => false), openProject: vi.fn() };
      const close = vi.fn();
      render(<SettingsProjectBackup scope={scope} controls={controls} onClose={close} />);
      const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent === text)!;
      await act(async () => button("Create project backup…").click());
      expect(archive.readiness).toHaveBeenCalledWith(scope.projectId);
      expect(archive.exportProject).toHaveBeenCalledWith({ id: scope.projectId, name: scope.projectName });
      expect(container.textContent).toContain("Ledger.orchestra-project");
      await act(async () => button("Restore project backup…").click());
      expect(container.textContent).toContain("Import Moving day?");
      expect(button("Import").disabled).toBe(true);
      await act(async () => button("Choose the code folder").click());
      expect(archive.commitImport).not.toHaveBeenCalled();
      await act(async () => button("Import").click());
      expect(archive.commitImport).toHaveBeenCalledWith(preview, folder);
      expect(close).toHaveBeenCalledOnce();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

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
