/** Checks startup and reconnect retries, permanent refusals, and safe diagnostics through scripted lifecycle ports. */

import { it, expect, vi } from "vitest";
import {
  AutomaticStartupError,
  ensureLocalServiceReady,
  reconnectLocalService,
  startupDiagnosticContext,
  startupFailureMessage,
  type AutomaticStartupDependencies,
} from "../service-startup.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";
import { verifyWorkspaceWakeContract } from "./workspace-wake.cases.js";

const connection = {
  serviceBaseUrl: "http://127.0.0.1:49152/",
  sessionAuthorization: "x".repeat(48),
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

/** Builds a lifecycle stub whose bootstrap becomes ready after a chosen number of calls, with optional request failure. */
function dependencies(options: {
  readonly state: string;
  readonly readyAfter?: number;
  readonly requestFails?: string;
}): {
  readonly value: AutomaticStartupDependencies;
  readonly observe: ReturnType<typeof vi.fn>;
  readonly request: ReturnType<typeof vi.fn>;
} {
  let bootstrapAttempts = 0;
  /** Returns the configured lifecycle state without contacting a native helper. */
  const observe = vi.fn(async () => ({
    state: options.state,
    generation: 1,
  }));
  /** Records a lifecycle request, then returns its fixed operation identity or throws the scripted refusal. */
  const request = vi.fn(async () => {
    if (options.requestFails !== undefined) throw options.requestFails;
    return { operationId: "install-1234567890abcdef" };
  });
  return {
    observe,
    request,
    value: {

      /** Advances the scripted rendezvous attempts and returns the connection once the configured threshold is reached. */
      async bootstrap() {
        bootstrapAttempts += 1;
        if (bootstrapAttempts >= (options.readyAfter ?? 2)) return connection;
        throw "CONNECTION_RENDEZVOUS_MISSING";
      },
      observe,
      request,
    },
  };
}

/** Replaces retry delays with immediate resolution so these cases do not wait on real time. */
const immediate = async (): Promise<void> => undefined;

it("UI-157/NFR-MNT-001: service-startup scenario", async () => {
  await verifyWorkspaceWakeContract();
  await assertUICases(["bootstrap", "observe"], "P10WAKEBACKGROUND-01: expired %s read releases recovery without service repair", async stage => {
    vi.useFakeTimers();
    try {
      const request = vi.fn(); const observed = vi.fn();
      let attempts = 0; let oldSignal: AbortSignal | undefined;
      let finishOld!: (value: typeof connection) => void;
      const native = new Promise<typeof connection>(resolve => { finishOld = resolve; });
      const result = reconnectLocalService({
        bootstrap: async signal => {
          attempts++;
          if (attempts > 1) return connection;
          oldSignal = signal;
          if (stage === "observe") throw new Error("missing");
          return native;
        },
        observe: observed.mockImplementation(() => native), request,
      }, new AbortController().signal, vi.fn(), { readTimeoutMs: 100, onReadTimeout: observed });
      await vi.advanceTimersByTimeAsync(100);
      expect(oldSignal!.aborted).toBe(stage === "bootstrap");
      expect(request).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await result).connection).toEqual(connection);
      finishOld({ ...connection, instanceId: "retired-instance" });
      await Promise.resolve();
      expect(request).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  }, { before: [], after: [] });
  {
    await assertUICase("uses an already authenticated service without lifecycle mutation", async () => {
        const context = dependencies({ state: "ready", readyAfter: 1 });
        const result = await ensureLocalServiceReady(
          context.value,
          new AbortController().signal,
          vi.fn(),
        );

        expect(result).toEqual({ connection, recovered: false });
        expect(context.observe).not.toHaveBeenCalled();
        expect(context.request).not.toHaveBeenCalled();
      }, { before: [], after: [] });

    await assertUICase("installs an absent service and waits for authenticated readiness", async () => {
        const context = dependencies({ state: "absent", readyAfter: 3 });
        const progress = vi.fn();
        const result = await ensureLocalServiceReady(
          context.value,
          new AbortController().signal,
          progress,
          {
            maxBootstrapAttempts: 3,
            observationInterval: 1,
            sleep: immediate,
            confirmationId: () => "automatic-start-confirmation",
          },
        );

        expect(result).toEqual({ connection, recovered: true });
        expect(context.request).toHaveBeenCalledWith(
          "install",
          "automatic-start-confirmation",
        );
        expect(progress).toHaveBeenCalledWith(
          "Preparing the packaged local service",
        );
      }, { before: [], after: [] });

    await assertUICase("waits on an observed in-progress lifecycle without racing another operation", async () => {
        const context = dependencies({ state: "starting", readyAfter: 3 });
        const result = await ensureLocalServiceReady(
          context.value,
          new AbortController().signal,
          vi.fn(),
          {
            maxBootstrapAttempts: 3,
            observationInterval: 1,
            sleep: immediate,
          },
        );

        expect(result.recovered).toBe(true);
        expect(context.request).not.toHaveBeenCalled();
      }, { before: [], after: [] });

    await assertUICase("allows packaged runtime admission to exceed the former 30-second retry budget", async () => {
        const context = dependencies({ state: "starting", readyAfter: 200 });
        const result = await ensureLocalServiceReady(
          context.value,
          new AbortController().signal,
          vi.fn(),
          { sleep: immediate },
        );

        expect(result).toEqual({ connection, recovered: true });
        expect(context.request).not.toHaveBeenCalled();
      }, { before: [], after: [] });

    await assertUICase("NFR-REL-001/003: retries temporary reconnect failures with bounded backoff until authenticated readiness", async () => {
      const delays: number[] = [];
      const context = dependencies({ state: "starting", readyAfter: 8 });
      context.observe.mockRejectedValue(new Error("temporarily unavailable"));
      const result = await reconnectLocalService(context.value, new AbortController().signal, vi.fn(), {
        sleep: async (ms) => { delays.push(ms); },
      });
      expect(result.connection).toEqual(connection);
      expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000]);
      expect(context.request).not.toHaveBeenCalled();

      const slow = dependencies({ state: "starting", readyAfter: 6 });
      const timeoutDelays: number[] = [];
      expect((await reconnectLocalService(slow.value, new AbortController().signal, vi.fn(), {
        maxBootstrapAttempts: 1, sleep: async (ms) => { timeoutDelays.push(ms); },
      })).connection).toEqual(connection);
      expect(timeoutDelays).toEqual([1_000, 2_000]);
      expect(slow.request).not.toHaveBeenCalled();

      const published = dependencies({ state: "ready", readyAfter: 1 });
      const authenticated = vi.fn().mockRejectedValueOnce(new AutomaticStartupError("SERVICE_READINESS_UNAVAILABLE"))
        .mockRejectedValueOnce(new AutomaticStartupError("SERVICE_READINESS_UNAVAILABLE")).mockResolvedValue(undefined);
      const authenticatedDelays: number[] = [];
      expect((await reconnectLocalService({ ...published.value, verifyConnection: authenticated }, new AbortController().signal, vi.fn(), {
        sleep: async (ms) => { authenticatedDelays.push(ms); },
      })).connection).toEqual(connection);
      expect(authenticatedDelays).toEqual([1_000, 2_000]);
      expect(authenticated).toHaveBeenCalledTimes(3);
      expect(published.observe).not.toHaveBeenCalled(); expect(published.request).not.toHaveBeenCalled();

      const abort = new AbortController(), stopped = dependencies({ state: "starting", readyAfter: 99 });
      await expect(reconnectLocalService(stopped.value, abort.signal, vi.fn(), {
        maxBootstrapAttempts: 1, sleep: async () => { abort.abort(); },
      })).rejects.toMatchObject({ name: "AbortError" });
      expect(stopped.observe).toHaveBeenCalledTimes(2);
    }, { before: [], after: [] });

    await assertUICase("NFR-SEC-001: reconnect never retries trust or compatibility refusals", async () => {
      for (const state of ["incompatible", "recovery_required"]) {
        const context = dependencies({ state, readyAfter: 99 }), sleep = vi.fn(immediate);
        await expect(reconnectLocalService(context.value, new AbortController().signal, vi.fn(), { sleep })).rejects.toBeInstanceOf(AutomaticStartupError);
        expect(sleep).not.toHaveBeenCalled(); expect(context.request).not.toHaveBeenCalled();
      }
      const context = dependencies({ state: "stopped", readyAfter: 99, requestFails: "SERVICE_HELPER_UNTRUSTED" });
      const sleep = vi.fn(immediate);
      await expect(reconnectLocalService(context.value, new AbortController().signal, vi.fn(), { sleep })).rejects.toMatchObject({ reasonCode: "SERVICE_HELPER_UNTRUSTED" });
      expect(context.request).toHaveBeenCalledTimes(1); expect(sleep).not.toHaveBeenCalled();
    }, { before: [], after: [] });

    await assertUICases([
        [
          "incompatible",
          "SERVICE_CONTRACT_INCOMPATIBLE",
          "not compatible",
        ],
        [
          "recovery_required",
          "SERVICE_RECOVERY_REQUIRED",
          "needs recovery",
        ],
      ], "fails closed on permanent %s state without requesting a retry loop", async (state, reasonCode, message) => {
          const context = dependencies({ state, readyAfter: 99 });
          let failure: unknown;
          try {
            await ensureLocalServiceReady(
              context.value,
              new AbortController().signal,
              vi.fn(),
              { sleep: immediate },
            );
          } catch (error) {
            failure = error;
          }

          expect(failure).toBeInstanceOf(AutomaticStartupError);
          expect(startupDiagnosticContext(failure)).toEqual({ reasonCode });
          expect(startupFailureMessage(failure)).toContain(message);
          expect(context.request).not.toHaveBeenCalled();
        }, { before: [], after: [] });

    await assertUICase("binds a readiness timeout to the accepted lifecycle operation", async () => {
        const context = dependencies({ state: "absent", readyAfter: 99 });
        let failure: unknown;
        try {
          await ensureLocalServiceReady(
            context.value,
            new AbortController().signal,
            vi.fn(),
            {
              maxBootstrapAttempts: 2,
              observationInterval: 1,
              sleep: immediate,
              confirmationId: () => "automatic-start-confirmation",
            },
          );
        } catch (error) {
          failure = error;
        }

        expect(startupDiagnosticContext(failure)).toEqual({
          reasonCode: "SERVICE_STARTUP_TIMEOUT",
          operationId: "install-1234567890abcdef",
        });
      }, { before: [], after: [] });

    await assertUICase("retains a safe lifecycle refusal code without copying arbitrary errors", async () => {
        const safe = dependencies({
          state: "absent",
          readyAfter: 99,
          requestFails: "SERVICE_HELPER_UNTRUSTED",
        });
        await expect(
          ensureLocalServiceReady(
            safe.value,
            new AbortController().signal,
            vi.fn(),
            { sleep: immediate },
          ),
        ).rejects.toMatchObject({ reasonCode: "SERVICE_HELPER_UNTRUSTED" });

        const unsafe = dependencies({
          state: "absent",
          readyAfter: 99,
          requestFails: "C:\\secret\\sidecar.exe failed",
        });
        await expect(
          ensureLocalServiceReady(
            unsafe.value,
            new AbortController().signal,
            vi.fn(),
            { sleep: immediate },
          ),
        ).rejects.toMatchObject({
          reasonCode: "SERVICE_LIFECYCLE_REQUEST_FAILED",
        });
      }, { before: [], after: [] });
  }
}, 120_000);
