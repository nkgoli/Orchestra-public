/** Checks unchanged Settings inputs avoid rerenders and expensive observations run only when their panel opens. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { RemoteWorkerClientPort } from "../../client/remote-workers.js";
import type { RuntimeDependenciesPort } from "../../shell/ports.js";
import { FactoryWorkspaceSettings } from "../FactoryWorkspaceSettings.js";
import { assertUICase } from "../../tests/scenario-case.js";

const appearanceObservation = vi.hoisted(() => ({ renderCount: 0 }));

vi.mock("../appearance.js", () => ({
  useAppearance: () => {
    appearanceObservation.renderCount += 1;
    return {
      appearance: "dark" as const,
      setAppearance: vi.fn(),
    };
  },
}));

let container: HTMLDivElement;

let root: Root;

/** Resets the appearance render counter and mounts a fresh Settings fixture. */
const scenarioFixture0 = () => {
  appearanceObservation.renderCount = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts Settings and removes the fixture. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

it("UI-157/NFR-MNT-001: factory-workspace-settings-responsiveness scenario", async () => {
  {
    await assertUICase("ignores an unrelated parent commit when its app-level inputs are unchanged", () => {
        const onClose = vi.fn();

        /** Recreates the Settings element with stable inputs to exercise the memoization boundary. */
        const renderSettings = () => (
          <FactoryWorkspaceSettings
            onChooseImportFile={undefined}
            onClose={onClose}
          />
        );

        act(() => root.render(renderSettings()));
        expect(appearanceObservation.renderCount).toBe(1);

        act(() => root.render(renderSettings()));

        expect(appearanceObservation.renderCount).toBe(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("opens Personalization without dependency verification or nearby discovery", async () => {
        const runtimeDependencies: RuntimeDependenciesPort = {
          observe: vi.fn().mockResolvedValue({
            state: "installed",
            packCount: 3,
            downloadBytes: 1024,
            installedBytes: 2048,
            restartRequired: false,
          }),
        };
        const remoteWorkers: RemoteWorkerClientPort = {
          list: vi.fn().mockResolvedValue([]),
          sharingProfiles: vi.fn().mockResolvedValue([]),
          scanNearby: vi.fn().mockResolvedValue({
            localDiscoveryId: "11111111aaaa",
            nearby: [],
          }),
          pairingCode: vi.fn(),
          enroll: vi.fn(),
          revoke: vi.fn(),
          stopSharing: vi.fn(),
        };

        await act(async () => {
          root.render(
            <FactoryWorkspaceSettings
              onChooseImportFile={undefined}
              onClose={vi.fn()}
              remoteWorkers={remoteWorkers}
              runtimeDependencies={runtimeDependencies}
            />,
          );
          await Promise.resolve();
        });

        expect(container.querySelector("#factory-settings-panel-personalization")).not.toBeNull();
        expect(runtimeDependencies.observe).not.toHaveBeenCalled();
        expect(remoteWorkers.scanNearby).not.toHaveBeenCalled();

        const remoteTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find(({ textContent }) => textContent === "Remote machines")!;
        await act(async () => {
          remoteTab.click();
          await Promise.resolve();
        });

        expect(remoteWorkers.scanNearby).toHaveBeenCalledTimes(1);
        expect(runtimeDependencies.observe).not.toHaveBeenCalled();

        const generalTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find(({ textContent }) => textContent === "General")!;
        await act(async () => {
          generalTab.click();
          await Promise.resolve();
        });

        expect(runtimeDependencies.observe).toHaveBeenCalledTimes(1);
        expect(remoteWorkers.scanNearby).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
