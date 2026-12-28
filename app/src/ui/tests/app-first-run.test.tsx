/** Checks automatic service startup and serialized reconnect preserve the mounted workspace and drafts while reporting bounded failures. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { ShellPorts } from "../../shell/ports.js";
import { App, requiresServicePolicyReload } from "../App.js";
import { ProjectRegistryClient } from "../../client/project-registry.js";
import { ServiceRequestError } from "../../client/service-request-error.js";
import { ProjectResumeStore } from "../project-resume-store.js";
import type { HumanChatDraftSource } from "../human-chat-draft.js";
import { checkFirstStartAgents } from "./first-start-agents.checks.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";

vi.mock("../LiveProjectCockpit.js", () => ({
  LiveProjectCockpit: ({
    bootstrap,
    onServiceDisconnected,
    serviceRecovering,
    openingDraft,
  }: {
    bootstrap: { readonly instanceId: string };
    onServiceDisconnected?: () => void;
    serviceRecovering?: boolean;
    openingDraft?: { projectId: string; source: HumanChatDraftSource };
  }) => (
    <section>
    <textarea aria-label="Workspace draft" defaultValue={openingDraft?.source.getSnapshot().draft || "Keep my draft"} />
    <button type="button" onClick={onServiceDisconnected}>
      Connected {bootstrap.instanceId} {serviceRecovering ? "recovering" : "ready"}
    </button>
    </section>
  ),
}));

let container: HTMLDivElement;

let root: Root;

/** Stubs the project registry with an empty account and creates the App mount. */
const scenarioFixture0 = () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  vi.spyOn(ProjectRegistryClient.prototype, "load").mockResolvedValue({ id: "projects:user-owner",
    tenantId: "tenant-local", subjectId: "user-owner", version: 1, projects: [] });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Waits for App cleanup, removes the mount, and restores timers and spies. */
const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
};

/** Builds scripted lifecycle ports with recoverable startup, optional failure, and an explicitly triggered disconnect. */
function shell(options: {
  readonly recoveryFails?: boolean;
  readonly stallAfterDisconnect?: boolean;
} = {}): {
  readonly value: ShellPorts;
  readonly install: ReturnType<typeof vi.fn>;
  readonly observeLifecycle: ReturnType<typeof vi.fn>;
  readonly recordDiagnostic: ReturnType<typeof vi.fn>;
  readonly revealDiagnostics: ReturnType<typeof vi.fn>;
  readonly disconnect: () => void;
} {
  let bootstraps = 0;
  let disconnected = false;
  let disconnectListener: (() => void) | undefined;
  const install = vi.fn(async () => {
    if (options.recoveryFails) throw new Error("helper failed");
    return { operationId: "install-operation-1" };
  });
  const observeLifecycle = vi.fn(async () => ({
    state: "absent",
    generation: 0,
  }));
  const recordDiagnostic = vi.fn(async () => ({
    diagnosticId: "diagnostic-00000000-0000-4000-8000-000000000001",
  }));
  const revealDiagnostics = vi.fn(async () => undefined);
  return {
    install,
    observeLifecycle,
    recordDiagnostic,
    revealDiagnostics,
    disconnect: () => {
      disconnected = true;
      disconnectListener?.();
    },
    value: {
      connection: {

        /** Fails the initial rendezvous, then supplies a new instance identity or waits for cancellation after a scripted disconnect. */
        async bootstrap(signal) {
          bootstraps += 1;
          if (options.stallAfterDisconnect && disconnected) {
            return await new Promise((_, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          if (options.recoveryFails || bootstraps === 1) {
            throw new Error("not running");
          }
          return {
            serviceBaseUrl: "http://127.0.0.1:49152/",
            sessionAuthorization: "x".repeat(48),
            contractVersion: "1.0.0",
            serviceVersion: "0.0.1",
            instanceId: bootstraps >= 3 ? "instance-2" : "instance-1",
          };
        },
      },
      serviceLifecycle: {
        observe: observeLifecycle,
        request: install,

        /** Registers the current disconnect callback and returns a matching-listener cleanup. */
        subscribeDisconnected(listener) {
          disconnectListener = listener;

          return () => {
            if (disconnectListener === listener) disconnectListener = undefined;
          };
        },
      },
      diagnostics: {
        record: recordDiagnostic,
        reveal: revealDiagnostics,
      },
      keychain: {
        beginSecureEntry: vi.fn(),
        rotateSecureEntry: vi.fn(),
        delete: vi.fn(),
        metadata: vi.fn(),
      },
      notifications: { presentAttention: vi.fn() },
      deepLinks: { takePending: vi.fn(), subscribe: vi.fn(() => () => {}) },
      fileReveal: { revealAuthorizedExport: vi.fn() },
      updates: {
        observe: vi.fn(),
        requestCheck: vi.fn(),
        requestInstall: vi.fn(),
      },
      deliveryPreview: {
        open: vi.fn(),
        layout: vi.fn(),
        setShellObscured: vi.fn(),
        close: vi.fn(),
        probeReadiness: vi.fn(),
      },
    },
  };
}

it("UI-157/NFR-MNT-001/FR-RUNTIME-002: app-first-run scenario", async () => {
  await checkFirstStartAgents();
  {
    await assertUICases(["legacy", "named", "native"], "UI-105/120: %s project frame precedes native bootstrap and carries only its editable draft forward", async fixture => {
      const store = new ProjectResumeStore(localStorage);
      store.selectProject("project-one", fixture === "legacy" ? undefined : "Field Notes");
      if (fixture === "native") Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
      try {
        const context = shell();
        let release!: (connection: Awaited<ReturnType<ShellPorts["connection"]["bootstrap"]>>) => void;
        vi.spyOn(context.value.connection, "bootstrap").mockImplementation(() => new Promise(resolve => { release = resolve; }));
        await act(async () => root.render(<App shell={context.value} />));
        const project = container.querySelector('[aria-label="Workspace controls"] .workspace-toolbar__breadcrumb');
        expect(project?.textContent).toBe(fixture === "legacy" ? "Project" : "Field Notes");
        expect(container.querySelectorAll('[role="tablist"] [role="tab"]')).toHaveLength(5);
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(true);
        const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Project Chat"]')!;
        expect(input.disabled).toBe(fixture === "native");
        if (fixture !== "native") {
          await act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Unsaved draft");
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          expect(localStorage.getItem("orchestra.project-resume.v1")).not.toContain("Unsaved draft");
        }
        await act(async () => release({ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "x".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-3" }));
        if (fixture !== "native") expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Workspace draft"]')?.value).toBe("Unsaved draft");
        expect(context.install).not.toHaveBeenCalled();
      } finally {
        localStorage.removeItem("orchestra.project-resume.v1");
        if (fixture === "native") Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    await assertUICases(["startup", "reconnect"], "P10WAKEBACKGROUND-01: %s stays quiet until timeout and Retry connection replaces only reads", async phase => {
      vi.useFakeTimers();
      const context = shell();
      if (phase === "reconnect") await act(async () => root.render(<App shell={context.value} />));
      const draft = container.querySelector<HTMLTextAreaElement>("textarea");
      if (draft) draft.value = "Keep this draft through a slow connection";
      const signals: AbortSignal[] = [];
      const bootstrap = vi.spyOn(context.value.connection, "bootstrap").mockImplementation(async signal => {
        signals.push(signal);
        return new Promise(() => undefined);
      });
      const writesBefore = context.install.mock.calls.length;
      await act(async () => phase === "startup" ? root.render(<App shell={context.value} />) : context.disconnect());
      await act(async () => vi.advanceTimersByTimeAsync(29_999));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).not.toContain("Retry connection");
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Connecting is taking longer than usual");
      expect(container.textContent).toContain("We’ll keep trying automatically");
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(bootstrap).toHaveBeenCalledTimes(2); // automatic recovery continues after the warning
      const pending = signals.at(-1)!;
      bootstrap.mockResolvedValue({ serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "z".repeat(48),
        contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-3" });
      await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Retry connection")!.click());
      expect(pending.aborted).toBe(true);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).toContain("Connected instance-3 ready");
      expect(context.install).toHaveBeenCalledTimes(writesBefore);
      if (draft) {
        expect(container.querySelector("textarea")).toBe(draft);
        expect(draft.value).toBe("Keep this draft through a slow connection");
      }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10WAKEBACKGROUND-01: sleep does not consume the connection warning allowance", async () => {
      vi.useFakeTimers();
      const context = shell();
      vi.spyOn(context.value.connection, "bootstrap").mockImplementation(async () => new Promise(() => undefined));
      await act(async () => root.render(<App shell={context.value} />));
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      await act(async () => { vi.setSystemTime(Date.now() + 3_600_000); await vi.advanceTimersByTimeAsync(5_000); });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(29_999));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Connecting is taking longer than usual");
      expect(context.install).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    await assertUICase("P10WAKEBACKGROUND-01: the UI frame opens before an uncancellable native bootstrap and survives wake", async () => {
      vi.useFakeTimers();
      const context = shell();
      let calls = 0;
      vi.spyOn(context.value.connection, "bootstrap").mockImplementation(async () => {
        if (++calls === 1) return new Promise(() => undefined); // native IPC ignores AbortSignal
        return { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "y".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-2" };
      });
      await act(async () => root.render(<App shell={context.value} />));
      expect(container.querySelector('[aria-label="Workspace"]')?.textContent).toContain("Orchestra");
      expect(container.textContent).toContain("Connecting in the background");
      expect(context.install).not.toHaveBeenCalled();
      await act(async () => { vi.setSystemTime(Date.now() + 60_000); await vi.advanceTimersByTimeAsync(5_000); });
      expect(container.textContent).toContain("Connected instance-2 ready");
      expect(context.install).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    await assertUICase("FR-RUNTIME-006: opening a running service and waking signal it once each without waiting for providers", async () => {
      const context = shell();
      const ready = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "x".repeat(48),
        contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-1" };
      vi.spyOn(context.value.connection, "bootstrap").mockResolvedValueOnce(ready)
        .mockResolvedValue({ ...ready, sessionAuthorization: "y".repeat(48) });
      const requests = vi.mocked(globalThis.fetch)
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValueOnce(new Response(null, { status: 404, headers: { "x-request-id": "missing-route" } }));
      await act(async () => root.render(<App shell={context.value} />));
      await vi.dynamicImportSettled();
      expect(container.textContent).toContain("Connected instance-1 ready");
      expect(requests).toHaveBeenCalledTimes(1);
      const first = requests.mock.calls[0]![1]!;
      expect(first.signal?.aborted).toBe(false);
      await act(async () => root.render(<App shell={context.value} />));
      window.dispatchEvent(new Event("focus"));
      expect(requests).toHaveBeenCalledTimes(1);
      await act(async () => { window.dispatchEvent(new Event("online")); });
      await vi.dynamicImportSettled();
      expect(first.signal?.aborted).toBe(true);
      expect(requests).toHaveBeenCalledTimes(2);
      const [url, init] = requests.mock.calls[1]!;
      expect(String(url)).toBe("http://127.0.0.1:49152/runtime/coding-agents/reconnect");
      expect(new Headers(init?.headers).get("x-orchestra-session")).toBe("y".repeat(48));
      expect(context.recordDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        code: "APP_CODING_AGENT_READINESS_FAILED", severity: "warning", requestId: "missing-route",
      }));
      expect(container.textContent).toContain("Connected instance-1 ready");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(context.install).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("observes, installs, and starts the packaged local service without a user action", async () => {
        const context = shell();
        await act(async () => root.render(<App shell={context.value} />));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(context.observeLifecycle).toHaveBeenCalledTimes(1);
        expect(context.install).toHaveBeenCalledTimes(1);
        expect(context.install.mock.calls[0]?.[0]).toBe("install");
        expect(context.install.mock.calls[0]?.[1]).toMatch(/^automatic-start-/);
        expect(context.recordDiagnostic).not.toHaveBeenCalledWith(
          expect.objectContaining({ code: "APP_CONNECTION_BOOTSTRAP_FAILED" }),
        );
        expect(container.textContent).not.toContain("Install and start local service");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows diagnostics only after automatic recovery actually fails", async () => {
        const context = shell({ recoveryFails: true });
        await act(async () => root.render(<App shell={context.value} />));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Orchestra needs attention");
        expect(container.textContent).toContain(
          "diagnostic-00000000-0000-4000-8000-000000000001",
        );
        expect(context.recordDiagnostic).toHaveBeenCalledWith({
          code: "APP_SERVICE_START_FAILED",
          severity: "error",
          reasonCode: "SERVICE_LIFECYCLE_REQUEST_FAILED",
        });
        const diagnosticsButton = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Open diagnostics",
        );
        await act(async () => diagnosticsButton?.click());
        expect(context.revealDiagnostics).toHaveBeenCalledTimes(1);
        expect(container.textContent).not.toContain("AppData");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not turn service recovery into an agent-login or credential setup flow", async () => {
        const context = shell({ recoveryFails: true });
        await act(async () => root.render(<App shell={context.value} />));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(container.textContent).not.toContain("API key");
        expect(container.textContent).not.toContain("Install and start local service");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("records unhandled renderer failures without copying exception content", async () => {
        const context = shell();
        await act(async () => root.render(<App shell={context.value} />));
        await act(async () => await Promise.resolve());

        window.dispatchEvent(
          new ErrorEvent("error", {
            message: "secret renderer content",
          }),
        );
        await act(async () => await Promise.resolve());

        expect(context.recordDiagnostic).toHaveBeenCalledWith({
          code: "APP_UNHANDLED_ERROR",
          severity: "error",
        });
        expect(JSON.stringify(context.recordDiagnostic.mock.calls)).not.toContain(
          "secret renderer content",
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10-06/NFR-REL-001: reacquires bootstrap after an established service disconnects", async () => {
        const context = shell();
        await act(async () => root.render(<App shell={context.value} />));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(container.textContent).toContain("Connected instance-1");

        await act(async () => {
          context.disconnect();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(container.textContent).toContain("Connected instance-2");
        expect(context.install).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10-06/NFR-REL-001: keeps the established workspace mounted during recovery", async () => {
        const context = shell({ stallAfterDisconnect: true });
        await act(async () => root.render(<App shell={context.value} />));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(container.textContent).toContain("Connected instance-1 ready");

        await act(async () => {
          context.disconnect();
          await Promise.resolve();
        });

        expect(container.textContent).toContain("Connected instance-1 recovering");
        expect(container.textContent).not.toContain("Opening your workspace");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("NFR-REL-001/003: a busy registry retries only the authenticated read and releases backoff on close", async () => {
      vi.useFakeTimers();
      const context = shell();
      await act(async () => root.render(<App shell={context.value} />));
      const draft = container.querySelector("textarea")!;
      draft.value = "Keep this during recovery";
      const busy = (status: number, seconds: string) => new ServiceRequestError("PROJECT_REGISTRY_REQUEST_FAILED",
        { status, headers: new Headers({ "retry-after": seconds }) });
      const load = vi.mocked(ProjectRegistryClient.prototype.load).mockClear()
        .mockRejectedValueOnce(busy(429, "3")).mockRejectedValueOnce(busy(500, "0"));
      const bootstrap = vi.spyOn(context.value.connection, "bootstrap");
      await act(async () => context.disconnect());
      await act(async () => vi.advanceTimersByTimeAsync(2_999));
      expect(load).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toContain("Service needs attention");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(load).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(load).toHaveBeenCalledTimes(3);
      expect(bootstrap).toHaveBeenCalledOnce();
      expect(context.install).toHaveBeenCalledOnce();
      expect(container.textContent).toContain("Connected instance-2 ready");
      expect(container.querySelector("textarea")).toBe(draft);
      expect(draft.value).toBe("Keep this during recovery");
      expect(draft.closest("[inert]")).toBeNull();
      load.mockRejectedValueOnce(busy(429, "999")).mockRejectedValueOnce(busy(500, "20"));
      await act(async () => context.disconnect());
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(load).toHaveBeenCalledTimes(5);
      await act(async () => root.render(<div>Closed</div>));
      expect(vi.getTimerCount()).toBe(0);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("NFR-REL-001/003: reconnect failures retain the same workspace and recover without a manual restart", async () => {
      vi.useFakeTimers();
      const context = shell();
      await act(async () => root.render(<App shell={context.value} />));
      const draft = container.querySelector<HTMLTextAreaElement>("textarea")!;
      draft.value = "Do not lose this question";
      const ready = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "y".repeat(48),
        contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-2" };
      let available = false;
      vi.spyOn(context.value.connection, "bootstrap").mockImplementation(async () => {
        if (!available) throw new Error("not running");
        return ready;
      });
      context.observeLifecycle.mockRejectedValue(new Error("service temporarily unavailable"));
      await act(async () => { context.disconnect(); context.disconnect(); });
      await act(async () => vi.advanceTimersByTimeAsync(3_000));
      expect(container.textContent).toContain("Reconnecting…");
      expect(container.textContent).not.toContain("Orchestra needs attention");
      expect(container.querySelector("textarea")).toBe(draft);
      expect(draft.value).toBe("Do not lose this question");
      expect(draft.closest("[inert]")).not.toBeNull();
      expect(context.observeLifecycle).toHaveBeenCalledTimes(4); // startup plus one serialized retry chain
      available = true;
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      expect(container.textContent).toContain("Connected instance-2 ready");
      expect(container.textContent).not.toContain("Reconnecting…");
      expect(container.querySelector("textarea")).toBe(draft);
      expect(draft.closest("[inert]")).toBeNull();
      expect(vi.getTimerCount()).toBe(1); // the passive wake observer remains while mounted

      available = false;
      context.observeLifecycle.mockResolvedValue({ state: "incompatible", generation: 2 });
      await act(async () => context.disconnect());
      expect(container.textContent).toContain("Service needs attention");
      expect(container.textContent).toContain("not compatible");
      expect(container.querySelector("textarea")).toBe(draft);
      expect(draft.closest("[inert]")).not.toBeNull();
      expect(vi.getTimerCount()).toBe(1);
      available = true;
      await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Retry connection")!.click());
      expect(container.textContent).toContain("Connected instance-2 ready");
      expect(draft.value).toBe("Do not lose this question");

      available = false;
      context.observeLifecycle.mockRejectedValue(new Error("not available"));
      await act(async () => context.disconnect());
      expect(vi.getTimerCount()).toBe(3); // reconnect backoff, warning allowance and passive wake observer
      await act(async () => root.render(<div>Closed</div>));
      expect(vi.getTimerCount()).toBe(0);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10WAKERECONNECT-01/UI-106: wake retires a stalled reconnect without remounting the workspace or replaying commands", async () => {
      vi.useFakeTimers();
      const context = shell();
      await act(async () => root.render(<App shell={context.value} />));
      const draft = container.querySelector<HTMLTextAreaElement>("textarea")!;
      draft.value = "Keep the unsent question after sleep";
      const signals: AbortSignal[] = [];
      const ready = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "y".repeat(48),
        contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-2" };
      const bootstrap = vi.spyOn(context.value.connection, "bootstrap").mockImplementation(async signal => {
        signals.push(signal);
        if (signals.length > 1) return ready;
        return await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      });
      await act(async () => context.disconnect());
      expect(bootstrap).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.setSystemTime(Date.now() + 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(signals[0]!.aborted).toBe(true);
      expect(bootstrap).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("Connected instance-2 ready");
      expect(container.querySelector("textarea")).toBe(draft);
      expect(draft.value).toBe("Keep the unsent question after sleep");
      expect(context.install).toHaveBeenCalledTimes(1);
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(bootstrap).toHaveBeenCalledTimes(2);
      const started = context.recordDiagnostic.mock.calls.map(call => call[0]).find(record => record.code === "APP_SERVICE_RECONNECT_STARTED" && record.reasonCode === "APP_WAKE_SUSPENSION");
      expect(started?.operationId).toMatch(/^reconnect-/u);
      expect(context.recordDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
        code: "APP_SERVICE_RECONNECT_COMPLETED", operationId: started.operationId,
      }));
      expect(JSON.stringify(context.recordDiagnostic.mock.calls)).not.toContain(draft.value);
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10WAKERECONNECT-01: sleep during first open can retire the old bootstrap too", async () => {
      vi.useFakeTimers();
      const context = shell();
      const signals: AbortSignal[] = [];
      vi.spyOn(context.value.connection, "bootstrap").mockImplementation(async signal => {
        signals.push(signal);
        if (signals.length > 1) return { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "y".repeat(48),
          contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-2" };
        return await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      });
      await act(async () => root.render(<App shell={context.value} />));
      await act(async () => {
        vi.setSystemTime(Date.now() + 60_000);
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(signals[0]!.aborted).toBe(true);
      expect(container.textContent).toContain("Connected instance-2 ready");
      expect(context.install).not.toHaveBeenCalled();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10WAKERECONNECT-01: stalled diagnostics cannot hide a reconnect refusal or its retry control", async () => {
      const context = shell();
      await act(async () => root.render(<App shell={context.value} />));
      vi.spyOn(context.value.connection, "bootstrap").mockRejectedValue(new Error("not running"));
      context.observeLifecycle.mockResolvedValue({ state: "incompatible", generation: 2 });
      context.recordDiagnostic.mockImplementation(async () => await new Promise(() => undefined));
      await act(async () => context.disconnect());
      expect(container.textContent).toContain("Service needs attention");
      expect(container.textContent).toContain("Retry connection");
      expect(container.querySelector("textarea")).not.toBeNull();
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("ADR-142: reloads only when the exact document-policy origin changes", () => {
        const prior = {
          serviceBaseUrl: "http://127.0.0.1:49152/",
          sessionAuthorization: "x".repeat(48),
          contractVersion: "1.0.0",
          serviceVersion: "1.0.0",
          instanceId: "instance-1",
        };
        expect(requiresServicePolicyReload(
          prior,
          { ...prior, instanceId: "instance-2" },
          true,
          true,
        )).toBe(false);
        expect(requiresServicePolicyReload(
          prior,
          {
            ...prior,
            serviceBaseUrl: "http://127.0.0.1:49153/",
            instanceId: "instance-2",
          },
          true,
          true,
        )).toBe(true);
        expect(requiresServicePolicyReload(undefined, prior, true, true)).toBe(true);
        expect(requiresServicePolicyReload(undefined, prior, true, false)).toBe(false);
        expect(requiresServicePolicyReload(undefined, { ...prior, requiresPolicyReload: true }, false, true)).toBe(true);
        expect(requiresServicePolicyReload(undefined, { ...prior, requiresPolicyReload: false }, false, true)).toBe(false);
        expect(requiresServicePolicyReload(prior, { ...prior, requiresPolicyReload: true }, false, false)).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
