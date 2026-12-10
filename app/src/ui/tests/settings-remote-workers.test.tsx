/** Checks explicit pairing controls, passive nearby discovery, and display of exact runtime-sharing qualifications. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { RemoteWorkerClientPort } from "../../client/remote-workers.js";
import { SettingsRemoteWorkers } from "../SettingsRemoteWorkers.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Mounts the remote-worker Settings fixture. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the worker controls and removes their container. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

it("UI-157/NFR-MNT-001: settings-remote-workers scenario", async () => {
  {
    await assertUICase("lets the owner advertise an explicit LAN, DNS, or VPN address", async () => {
        const client: RemoteWorkerClientPort = {
          list: vi.fn().mockResolvedValue([]),
          sharingProfiles: vi.fn().mockResolvedValue([]),
          scanNearby: vi.fn().mockResolvedValue({ localDiscoveryId: "11111111aaaa", nearby: [] }),
          pairingCode: vi.fn().mockResolvedValue("pairing-code"),
          enroll: vi.fn(),
          revoke: vi.fn(),
          stopSharing: vi.fn(),
        };
        await act(async () => {
          root.render(<SettingsRemoteWorkers client={client} />);
        });

        const address = container.querySelector<HTMLInputElement>("#remote-reachable-address")!;
        // P10SETTINGSDESIGN-01: a loaded, empty list says so under its heading.
        expect(container.textContent).toContain("No computers are connected yet.");
        expect(container.querySelector("h2")).toBeNull();
        expect(container.querySelector("h3")?.textContent).toBe("Connected computers");

        expect([...container.querySelectorAll("h4")].map((heading) => heading.textContent)).toEqual([
          "Nearby computers", "Agents this computer can share",
        ]);
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!
            .set!.call(address, "worker.mesh.local");
          address.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const makeAvailable = [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Test agents and make this computer available")!;
        await act(async () => {
          makeAvailable.click();
        });

        expect(client.pairingCode).toHaveBeenCalledWith("worker.mesh.local");
        expect(container.textContent).toContain("Pairing code copied");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("uses the computer name automatically when the address is left blank", async () => {
        const client: RemoteWorkerClientPort = {
          list: vi.fn().mockResolvedValue([]),
          sharingProfiles: vi.fn().mockResolvedValue([]),
          scanNearby: vi.fn().mockResolvedValue({ localDiscoveryId: "11111111aaaa", nearby: [] }),
          pairingCode: vi.fn().mockResolvedValue("pairing-code"),
          enroll: vi.fn(),
          revoke: vi.fn(),
          stopSharing: vi.fn(),
        };
        await act(async () => {
          root.render(<SettingsRemoteWorkers client={client} />);
        });

        const makeAvailable = [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Test agents and make this computer available")!;
        await act(async () => {
          makeAvailable.click();
        });

        expect(client.pairingCode).toHaveBeenCalledWith(undefined);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("FR-REMOTE-003 discovers anonymous nearby computers without enrolling them", async () => {
        const client: RemoteWorkerClientPort = {
          list: vi.fn().mockResolvedValue([]),
          sharingProfiles: vi.fn().mockResolvedValue([]),
          scanNearby: vi.fn().mockResolvedValue({
            localDiscoveryId: "11111111aaaa",
            nearby: [{
              discoveryId: "22222222bbbb",
              displayName: "Orchestra computer BBBB",
              address: "192.168.1.20",
              lastSeenAt: "2026-08-28T12:00:00.000Z",
            }],
          }),
          pairingCode: vi.fn(),
          enroll: vi.fn(),
          revoke: vi.fn(),
          stopSharing: vi.fn(),
        };
        await act(async () => {
          root.render(<SettingsRemoteWorkers client={client} />);
        });

        expect(container.textContent).toContain("Orchestra computer BBBB");
        expect(container.textContent).toContain("not connected");
        expect(client.enroll).not.toHaveBeenCalled();
        expect(client.scanNearby).toHaveBeenCalledTimes(1);
        const scanAgain = [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Scan again")!;
        await act(async () => scanAgain.click());
        expect(client.scanNearby).toHaveBeenCalledTimes(2);
        const pair = [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Pair with code")!;
        await act(async () => pair.click());
        expect(document.activeElement).toBe(container.querySelector("#incoming-remote-pairing-code"));
        expect(container.textContent).toContain("Discovery alone never grants access");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("FR-REMOTE-001/008 shows which exact local agents may be shared", async () => {
        const client: RemoteWorkerClientPort = {
          list: vi.fn().mockResolvedValue([]),
          sharingProfiles: vi.fn().mockResolvedValue([{
            runtimeId: "codex",
            capabilityId: "codex-sol",
            runtimeKind: "codex-cli",
            displayName: "Codex",
            configuredModel: "gpt-5.6-sol",
            version: "1.0.0",
            qualificationStatus: "qualified",
            reasonCode: "REMOTE_SHARE_QUALIFIED",
            evaluatedAt: "2026-08-28T12:00:00.000Z",
            expiresAt: "2026-09-04T12:00:00.000Z",
          }, {
            runtimeId: "ollama",
            capabilityId: "gemma-local",
            runtimeKind: "ollama-local",
            displayName: "Ollama",
            configuredModel: "gemma4:26b-32k",
            version: "0.12.0",
            qualificationStatus: "failed",
            reasonCode: "REMOTE_SHARE_QUALIFICATION_RESPONSE_INVALID",
            evaluatedAt: "2026-08-28T12:00:00.000Z",
            expiresAt: "2026-09-04T12:00:00.000Z",
          }]),
          scanNearby: vi.fn().mockResolvedValue({ localDiscoveryId: "11111111aaaa", nearby: [] }),
          pairingCode: vi.fn(),
          enroll: vi.fn(),
          revoke: vi.fn(),
          stopSharing: vi.fn(),
        };
        await act(async () => {
          root.render(<SettingsRemoteWorkers client={client} />);
        });

        expect(container.textContent).toContain("Codex · gpt-5.6-sol");
        expect(container.textContent).toContain("Available for remote sharing");
        expect(container.textContent).toContain("Ollama · gemma4:26b-32k");
        expect(container.textContent).toContain("Not shareable");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-157: a failed load leads the section and turns off the actions that need it", async () => {
        const list = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue([]);
        const client: RemoteWorkerClientPort = {
          list,
          sharingProfiles: vi.fn().mockResolvedValue([]),
          scanNearby: vi.fn().mockResolvedValue({ localDiscoveryId: "11111111aaaa", nearby: [] }),
          pairingCode: vi.fn().mockResolvedValue("pairing-code"),
          enroll: vi.fn(),
          revoke: vi.fn(),
          stopSharing: vi.fn().mockResolvedValue(undefined),
        };
        await act(async () => {
          root.render(<SettingsRemoteWorkers client={client} />);
        });
        const named = (text: string) => [...container.querySelectorAll("button")].find((button) => button.textContent === text)!;
        const alert = container.querySelector<HTMLElement>("[role=alert]")!;
        expect(alert.textContent).toContain("Connected computers could not be loaded.");
        expect(container.textContent, "a failed load is not an empty list").not.toContain("No computers are connected yet.");
        // The alert sits right under the heading, before every control.
        expect(alert.previousElementSibling?.querySelector("h3")?.textContent).toBe("Connected computers");
        expect(named("Test agents and make this computer available").disabled).toBe(true);
        expect(named("Stop sharing this computer").disabled).toBe(true);
        expect(named("Connect computer").disabled).toBe(true);
        await act(async () => named("Try again").click());
        expect(list).toHaveBeenCalledTimes(2);
        expect(container.querySelector("[role=alert]")).toBeNull();
        expect(named("Connect computer").disabled).toBe(false);
        // Sharing it changes the main action; stopping turns Stop sharing off until it is shared again.
        await act(async () => named("Test agents and make this computer available").click());
        expect(named("Make a new pairing code")).toBeDefined();
        await act(async () => named("Stop sharing this computer").click());
        expect(client.stopSharing).toHaveBeenCalledTimes(1);
        expect(named("Stop sharing this computer").disabled).toBe(true);
        expect(named("Test agents and make this computer available").disabled).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
