/** Checks native receipts, workspace-selection modes, and title-bar calls are bounded before reaching the renderer. */

import { it, expect, vi } from "vitest";
import {
  createWindowChromePort,
  createProjectNavigationPort,
  createRuntimeDependenciesPort,
  selectProjectArchive,
  selectProjectWorkspace,
  validateLifecycleObservation,
  validateOperationAccepted,
  validateProjectArchiveSelectionOutcome,
  validateProjectWorkspaceSelectionOutcome,
  validateDesignViewScreen,
  validateRuntimeSetupStatus,
  validateWindowChromeState,
} from "../tauri-bridge.js";
import { assertUICase } from "../../tests/scenario-case.js";
import type { RuntimeSetupStatus } from "../ports.js";

it("UI-157/NFR-MNT-001: tauri-bridge scenario", async () => {
  await assertUICase("P10LAZYSTART-04/UI-105: native navigation accepts only a bounded project coordinate", async () => {
    const call = vi.fn().mockResolvedValue("project-1");
    const port = createProjectNavigationPort(call);
    expect(await port.read()).toBe("project-1");
    expect(call).toHaveBeenLastCalledWith("project_navigation_read");
    await port.write("project-2");
    expect(call).toHaveBeenLastCalledWith("project_navigation_write", { projectId: "project-2" });
    call.mockResolvedValue(null);
    expect(await port.read()).toBeUndefined();
    for (const invalid of ["../file", "", "x".repeat(129), { projectId: "project-1" }]) {
      call.mockResolvedValue(invalid);
      await expect(port.read()).rejects.toThrow("PROJECT_NAVIGATION_INVALID");
    }
    const before = call.mock.calls.length;
    await expect(port.write("../file")).rejects.toThrow("PROJECT_NAVIGATION_INVALID");
    expect(call.mock.calls.length).toBe(before);
  }, { before: [], after: [] });
  await assertUICase("P10TOOLSETUP-01/UI-157: completion during delayed native listener registration is reconciled without another installation", async () => {
    vi.useFakeTimers();
    let nativeStatus: RuntimeSetupStatus = { state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 };
    const call = vi.fn().mockImplementation(async () => nativeStatus);
    const unlisten = vi.fn();
    let registered!: (stop: () => void) => void;
    const listen = vi.fn(() => new Promise<() => void>((resolve) => { registered = resolve; }));
    const port = createRuntimeDependenciesPort(call, listen);
    const seen: RuntimeSetupStatus[] = [];
    const stop = port.subscribe!(next => seen.push(next));
    try {
      expect(await port.status!()).toEqual(nativeStatus);
      nativeStatus = { state: "installed" }; // No subscriber existed for the completion event.
      registered(unlisten);
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([{ state: "installed" }]);
      const reads = call.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(call).toHaveBeenCalledTimes(reads);
      expect(call.mock.calls.every(([command]) => command === "runtime_dependencies_status")).toBe(true);
    } finally { stop(); vi.useRealTimers(); }
    expect(unlisten).toHaveBeenCalledOnce();
  }, { before: [], after: [] });
  await assertUICase("P10TOOLSETUP-01/UI-120: a newer native event wins over a pending snapshot and disposal retires pending registration", async () => {
    vi.useFakeTimers();
    let finish!: (next: RuntimeSetupStatus) => void;
    const call = vi.fn().mockImplementation(() => new Promise<RuntimeSetupStatus>((resolve) => { finish = resolve; }));
    let emit!: (next: unknown) => void;
    const unlisten = vi.fn();
    const port = createRuntimeDependenciesPort(call, async (listener) => { emit = listener; return unlisten; });
    const seen: RuntimeSetupStatus[] = [];
    const stop = port.subscribe!(next => seen.push(next));
    try {
      await vi.advanceTimersByTimeAsync(0);
      emit({ state: "installed" });
      finish({ state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([{ state: "installed" }]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(call).toHaveBeenCalledOnce();
      stop();
      emit({ state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 });
      expect(seen).toHaveLength(1);

      let registered!: (stop: () => void) => void;
      const lateUnlisten = vi.fn();
      const late = createRuntimeDependenciesPort(call, () => new Promise<() => void>((resolve) => { registered = resolve; }));
      const lateListener = vi.fn();
      late.subscribe!(lateListener)();
      registered(lateUnlisten);
      await vi.advanceTimersByTimeAsync(0);
      expect(lateUnlisten).toHaveBeenCalledOnce();
      expect(lateListener).not.toHaveBeenCalled();
      expect(call).toHaveBeenCalledOnce();
    } finally { stop(); vi.useRealTimers(); }
  }, { before: [], after: [] });
  await assertUICase("P10TOOLSETUP-01/UI-157: running-only status reconciliation survives a failed read and retry, never overlaps, and stops at completion or disposal", async () => {
    vi.useFakeTimers();
    const running: RuntimeSetupStatus = { state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 };
    let nativeStatus: RuntimeSetupStatus = running;
    const call = vi.fn().mockImplementation(async () => nativeStatus);
    let emit!: (next: unknown) => void;
    const unlisten = vi.fn();
    const port = createRuntimeDependenciesPort(call, async (listener) => { emit = listener; return unlisten; });
    const seen: RuntimeSetupStatus[] = [];
    const stop = port.subscribe!(next => seen.push(next));
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([running]);
      emit({ state: "failed", code: "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED" });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(call).toHaveBeenCalledOnce();
      emit(running); // A human's retry starts a new verification.
      call.mockRejectedValueOnce(new Error("private-native-error"));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(seen.at(-1)).toEqual(running);
      let finish!: (next: RuntimeSetupStatus) => void;
      call.mockImplementationOnce(() => new Promise<RuntimeSetupStatus>((resolve) => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(2_000);
      const reads = call.mock.calls.length;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(call).toHaveBeenCalledTimes(reads);
      finish(running);
      await vi.advanceTimersByTimeAsync(0);
      nativeStatus = { state: "installed" }; // The terminal event is deliberately lost.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(seen.at(-1)).toEqual({ state: "installed" });
      const completedReads = call.mock.calls.length;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(call).toHaveBeenCalledTimes(completedReads);
      expect(call.mock.calls.every(([command]) => command === "runtime_dependencies_status")).toBe(true);

      emit(running);
      call.mockImplementationOnce(() => new Promise<RuntimeSetupStatus>((resolve) => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(2_000);
      stop();
      const received = seen.length;
      const stoppedReads = call.mock.calls.length;
      finish({ state: "installed" });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(seen).toHaveLength(received);
      expect(call).toHaveBeenCalledTimes(stoppedReads);
    } finally { stop(); vi.useRealTimers(); }
  }, { before: [], after: [] });
  await assertUICase("ADR-329/NFR-SEC-001: agent tools setup status admits only closed states, byte counts and codes", () => {
    for (const status of [
      { state: "idle" }, { state: "installed" },
      { state: "running", stage: "downloading", completedBytes: 10, totalBytes: 20 },
      { state: "running", stage: "verifying", completedBytes: 0, totalBytes: 0 },
      { state: "failed", code: "RUNTIME_DEPENDENCY_DOWNLOAD_FAILED" },
    ]) expect(validateRuntimeSetupStatus(status)).toEqual(status);
    for (const invalid of [null, [], "running", { state: "done" }, { state: "idle", path: "C:\\Users" },
      { state: "running", stage: "downloading", completedBytes: 30, totalBytes: 20 },
      { state: "running", stage: "copying", completedBytes: 1, totalBytes: 2 },
      { state: "running", stage: "downloading", completedBytes: -1, totalBytes: 2 },
      { state: "running", stage: "downloading", completedBytes: 1.5, totalBytes: 2 },
      { state: "running", stage: "downloading", completedBytes: 1, totalBytes: 2, url: "https://private.invalid" },
      { state: "failed", code: "download failed at C:\\private" }, { state: "failed" }]) {
      expect(() => validateRuntimeSetupStatus(invalid)).toThrow("INVALID_RUNTIME_SETUP_STATUS");
    }
  }, { before: [], after: [] });
  await assertUICase("ADR-404/NFR-SEC-001: the design view's screen reports carry only the project, the session and a screen id", () => {
    expect(validateDesignViewScreen({ projectId: "project-1", sessionGeneration: 3, screen: "cart" })).toEqual({ projectId: "project-1", sessionGeneration: 3, screen: "cart" });
    expect(validateDesignViewScreen({ projectId: "project-1", sessionGeneration: 3, screen: null })).toEqual({ projectId: "project-1", sessionGeneration: 3 });
    for (const invalid of [null, [], "cart", { projectId: "project-1", sessionGeneration: 0, screen: "cart" }, { projectId: "../x", sessionGeneration: 1, screen: "cart" },
      { projectId: "project-1", sessionGeneration: 1.5 }, { projectId: "project-1", sessionGeneration: 1, screen: "Cart" },
      { projectId: "project-1", sessionGeneration: 1, screen: "x".repeat(41) },
      { projectId: "project-1", sessionGeneration: 1, screen: "cart", url: `http://127.0.0.1:43210/d/${"t".repeat(43)}/` }]) {
      expect(validateDesignViewScreen(invalid)).toBeUndefined();
    }
  }, { before: [], after: [] });
  await assertUICase("UI-106/157: titlebar receipts are bounded and actions cannot select another window", async () => {
    const state = { supported: true, development: true, decorated: false, maximized: true };
    expect(validateWindowChromeState(state)).toEqual(state);
    for (const value of [null, [], {}, { ...state, window: "preview" }, { ...state, supported: 1 },
      { ...state, decorated: "false" }, { ...state, maximized: undefined }]) {

      expect(() => validateWindowChromeState(value)).toThrow("WINDOW_CHROME_RESPONSE_INVALID");
    }
    const nativeInvoke = vi.fn().mockResolvedValue(state);
    const chrome = createWindowChromePort(nativeInvoke);
    await expect(chrome.observe()).resolves.toEqual(state);
    expect(nativeInvoke).toHaveBeenLastCalledWith("window_chrome_observe");
    for (const action of ["activate", "restore", "drag", "minimize", "toggleMaximize", "close"] as const) {
      await chrome.request(action);
      expect(nativeInvoke).toHaveBeenLastCalledWith("window_chrome_request", { request: { action } });
    }
    const diagnosticId = "diagnostic-00000000-0000-4000-8000-000000000001";
    nativeInvoke.mockRejectedValueOnce(new Error("canary-secret C:\\private https://private.invalid"))
      .mockResolvedValueOnce({ diagnosticId });
    await expect(chrome.request("close")).rejects.toMatchObject({ message: "WINDOW_CHROME_ACTION_FAILED", diagnosticId });
    expect(nativeInvoke).toHaveBeenLastCalledWith("diagnostics_record", { request: {
      code: "APP_WINDOW_CHROME_FAILED", severity: "error", reasonCode: "WINDOW_CHROME_ACTION_FAILED",
    } });
    expect(JSON.stringify(nativeInvoke.mock.calls)).not.toContain("canary-secret");
    nativeInvoke.mockRejectedValueOnce(new Error("canary-secret")).mockRejectedValueOnce(new Error("sink unavailable"));
    await expect(chrome.observe()).rejects.toThrow("WINDOW_CHROME_OBSERVE_FAILED");
  }, { before: [], after: [] });
  {
    await assertUICase("FR-GIT-001/UI-106: native workspace selection accepts only an opaque receipt and matching mode", async () => {
        const selected = { status: "selected", selectionId: "workspace-selection:123", label: "Example", mode: "useFolder" };
        expect(validateProjectWorkspaceSelectionOutcome(selected)).toEqual(selected);
        const inspection = { observedAt: "2026-09-12T00:00:00.000Z", hasFiles: true, git: "dirty", branch: "feature/source", headCommit: "a".repeat(40) };
        expect(validateProjectWorkspaceSelectionOutcome({ ...selected, inspection })).toEqual({ ...selected, inspection });
        const metadataOnly = { ...inspection, git: "unchecked" };
        expect(validateProjectWorkspaceSelectionOutcome({ ...selected, inspection: metadataOnly })).toEqual({ ...selected, inspection: metadataOnly });
        for (const invalid of [{ ...inspection, branch: "../source" }, { ...inspection, git: "guessed" },
          { ...inspection, selectedPath: "private" }, { ...inspection, headCommit: "short" }]) {

          expect(() => validateProjectWorkspaceSelectionOutcome({ ...selected, inspection: invalid })).toThrow();
        }
        expect(validateProjectWorkspaceSelectionOutcome({ status: "cancelled" })).toEqual({ status: "cancelled" });
        for (const value of [null, [], { ...selected, selectedPath: "C:\\Example" },
          { ...selected, label: "C:\\Example" }, { ...selected, label: "../Example" },
          { ...selected, label: "bad\nname" }, { ...selected, label: "" },
          { ...selected, selectionId: "../selection" }, { ...selected, selectionId: "a".repeat(129) },
          { ...selected, mode: ["useFolder"] }, { status: "cancelled", path: "hidden" }]) {

          expect(() => validateProjectWorkspaceSelectionOutcome(value)).toThrow("PROJECT_WORKSPACE_SELECTION_RESPONSE_INVALID");
        }
        const nativeInvoke = vi.fn();
        nativeInvoke.mockResolvedValueOnce(selected);
        await expect(selectProjectWorkspace("useFolder", nativeInvoke)).resolves.toEqual(selected);
        expect(nativeInvoke).toHaveBeenLastCalledWith("project_workspace_select", { mode: "useFolder" });
        nativeInvoke.mockResolvedValueOnce(selected);
        await expect(selectProjectWorkspace("importFolder", nativeInvoke)).rejects.toThrow("PROJECT_WORKSPACE_SELECTION_RESPONSE_INVALID");
        nativeInvoke.mockResolvedValueOnce({ status: "cancelled" });
        await expect(selectProjectWorkspace("importFolder", nativeInvoke)).resolves.toEqual({ status: "cancelled" });
        nativeInvoke.mockReset();
      }, { before: [], after: [] });

    await assertUICase("ADR-353/UI-106: a picked project file reaches the renderer only as a grant and its file name, for the mode asked", async () => {
        const selected = { status: "selected", selectionId: "archive-selection:7", label: "Moving day.orchestra-project", mode: "exportArchive" };
        expect(validateProjectArchiveSelectionOutcome(selected)).toEqual(selected);
        expect(validateProjectArchiveSelectionOutcome({ status: "cancelled" })).toEqual({ status: "cancelled" });
        for (const value of [null, [], "selected", { ...selected, selectedPath: "C:\\Moving day.orchestra-project" },
          { ...selected, label: "C:\\Moving day.orchestra-project" }, { ...selected, label: "../x.orchestra-project" }, { ...selected, label: "" },
          { ...selected, selectionId: "workspace-selection:7" }, { ...selected, mode: "useFolder" }, { status: "cancelled", path: "hidden" },
          { ...selected, status: "unknown" }]) {
          expect(() => validateProjectArchiveSelectionOutcome(value)).toThrow("PROJECT_ARCHIVE_SELECTION_RESPONSE_INVALID");
        }
        const nativeInvoke = vi.fn();
        nativeInvoke.mockResolvedValueOnce(selected);
        await expect(selectProjectArchive("exportArchive", "Moving day", nativeInvoke)).resolves.toEqual(selected);
        expect(nativeInvoke).toHaveBeenLastCalledWith("project_archive_select", { mode: "exportArchive", suggestedName: "Moving day" });
        nativeInvoke.mockResolvedValueOnce(selected);
        await expect(selectProjectArchive("importArchive", undefined, nativeInvoke)).rejects.toThrow("PROJECT_ARCHIVE_SELECTION_RESPONSE_INVALID");
        expect(nativeInvoke).toHaveBeenLastCalledWith("project_archive_select", { mode: "importArchive" });
        await expect(selectProjectArchive("useFolder" as never, undefined, nativeInvoke)).rejects.toThrow("PROJECT_ARCHIVE_SELECTION_REQUEST_INVALID");
        await expect(selectProjectArchive("exportArchive", "x".repeat(257), nativeInvoke)).rejects.toThrow("PROJECT_ARCHIVE_SELECTION_REQUEST_INVALID");
        expect(nativeInvoke).toHaveBeenCalledTimes(2);
      }, { before: [], after: [] });

    await assertUICase("accepts only a bounded observed lifecycle state and generation", () => {
        expect(
          validateLifecycleObservation({
            state: "migrating",
            generation: 8,
            operationId: "upgrade-operation-0001",
            reason: "UPGRADE_RECOVERING",
          }),
        ).toEqual({
          state: "migrating",
          generation: 8,
          operationId: "upgrade-operation-0001",
          reason: "UPGRADE_RECOVERING",
        });
        for (const value of [
          null,
          { state: "made_up", generation: 8 },
          { state: "ready", generation: -1 },
          { state: "ready", generation: 1.5 },
          { state: "ready", generation: 8, operationId: "../bad-operation" },
          { state: "ready", generation: 8, reason: "raw exception text" },
        ]) {

          expect(() => validateLifecycleObservation(value)).toThrow(
            "INVALID_LIFECYCLE_OBSERVATION",
          );
        }
      }, { before: [], after: [] });

    await assertUICase("rejects malformed helper operation identities", () => {
        expect(
          validateOperationAccepted({
            operationId: "upgrade-operation-0001",
          }),
        ).toEqual({ operationId: "upgrade-operation-0001" });
        for (const value of [
          {},
          { operationId: "short" },
          { operationId: "../operation-identity" },
          { operationId: "x".repeat(129) },
        ]) {

          expect(() => validateOperationAccepted(value)).toThrow(
            "INVALID_LIFECYCLE_OPERATION",
          );
        }
      }, { before: [], after: [] });
  }
}, 120_000);
