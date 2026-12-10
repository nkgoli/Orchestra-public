/** Launch private-Node Preview processes through runnerd’s attested sandbox. A session is exposed only after running admission; stop and exit remain bound to the exact attempt and generation. */
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";

import type { RunnerCommandOutcome } from "../../ports/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";
import {
  RunnerdClient,
  RunnerdProtocolError,
} from "../runner/index.js";
import type { StrongNodePreviewLauncherPort } from "./private-node-preview-runtime.js";

// ADR-327: the start deadline (20 seconds) and the longest session (8 hours) are the human's previewStartSeconds and previewSessionHours.
const STATUS_POLL_MS = 25;

export interface RunnerdNodePreviewLauncherOptions {
  readonly runner: RunnerdClient;
  readonly now?: () => number;
  readonly limits?: AdjustableLimitsPort;
}

/**
 * Admits one long-lived private-Node preview through runnerd.
 *
 * `status=running` is load-bearing: runnerd publishes it only after the restricted
 * identity, directory/program ACL lease, firewall rule, Job Object, and child token have
 * all been attested.  A process exit or protocol failure before that point never becomes
 * a preview session.
 */
export class RunnerdNodePreviewLauncher
  implements StrongNodePreviewLauncherPort
{
  readonly #runner: RunnerdClient;
  readonly #now: () => number;
  readonly #limits: AdjustableLimitsPort;

  /** Retain the runner and deadline clock without starting a process. */
  constructor(options: RunnerdNodePreviewLauncherOptions) {
    this.#runner = options.runner;
    this.#now = options.now ?? Date.now;
    this.#limits = options.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
  }

  /** Require native sandbox readiness, await the exact attempt’s running status and expose its terminal outcome and cancellation. */
  async start(input: Parameters<StrongNodePreviewLauncherPort["start"]>[0]) {
    const admission = await this.#runner.ping();
    if (!admission.nativeSandboxConfigured) {
      throw new Error("DELIVERY_PREVIEW_STRONG_ISOLATION_UNAVAILABLE");
    }
    const port = await reserveEphemeralLoopbackPort();
    const attemptId = `preview-${randomUUID()}`;
    const fence = input.sessionGeneration;
    if (!Number.isSafeInteger(fence) || fence <= 0) {
      throw new Error("DELIVERY_PREVIEW_SESSION_GENERATION_INVALID");
    }

    let terminal:
      | { readonly outcome: RunnerCommandOutcome }
      | { readonly error: unknown }
      | undefined;
    const outcomePromise = this.#runner
      .startPreview({
        attemptId,
        fence,
        packageRoot: input.packageRoot,
        privateNodeExecutable: input.privateNodeExecutable,
        privateNodeSha256: input.privateNodeSha256,
        entryPoint: input.entryPoint,
        port,
        environmentProfile: input.environmentProfile,
        wallClockMs: limitAmount(this.#limits, "previewSessionHours"),
      })
      .then((outcome) => {
        terminal = { outcome };
        return outcome;
      })
      .catch((error: unknown) => {
        terminal = { error };
        throw error;
      });
    // Prevent a process failure between dispatch and the first status observation from
    // becoming an unhandled rejection; `exited` below still retains the exact outcome.
    void outcomePromise.catch(() => undefined);

    const deadline = this.#now() + limitAmount(this.#limits, "previewStartSeconds");
    for (;;) {
      if (terminal !== undefined) {
        if ("error" in terminal) {
          throw stableLauncherError(terminal.error);
        }
        throw new Error("DELIVERY_PREVIEW_NODE_EXITED_BEFORE_ADMISSION");
      }
      try {
        if (
          (await this.#runner.status({ attemptId, fence })) === "running"
        ) {
          break;
        }
      } catch (error) {
        if (
          !(error instanceof RunnerdProtocolError) ||
          error.code !== "ATTEMPT_NOT_REGISTERED"
        ) {
          throw stableLauncherError(error);
        }
      }
      if (this.#now() >= deadline) {
        await this.#runner
          .cancel({
            attemptId,
            fence,
            reason: "preview admission deadline expired",
          })
          .catch(() => undefined);
        throw new Error("DELIVERY_PREVIEW_NODE_ADMISSION_TIMEOUT");
      }
      await delay(STATUS_POLL_MS);
    }

    let stopped = false;
    const exited = outcomePromise.then(
      (outcome) => ({
        reasonCode:
          outcome.termination === "cancelled"
            ? "DELIVERY_PREVIEW_NODE_STOPPED"
            : outcome.termination === "timedOut"
              ? "DELIVERY_PREVIEW_NODE_SESSION_EXPIRED"
              : outcome.statusCode === 0
                ? "DELIVERY_PREVIEW_NODE_EXITED"
                : "DELIVERY_PREVIEW_NODE_PROCESS_FAILED",
        ...(outcome.statusCode === null
          ? {}
          : { statusCode: outcome.statusCode }),
      }),
      (error: unknown) => ({
        reasonCode: stableLauncherError(error).message,
      }),
    );

    return {
      port,
      effectiveIsolationProfile: "containerStrong" as const,
      isolationMechanism: "windowsNativeRestrictedUser",
      exited,
      /** Cancel this admitted attempt once, tolerate an already-ended attempt and wait for its terminal observation. */
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await this.#runner
          .cancel({ attemptId, fence, reason: "preview session stopped" })
          .catch((error: unknown) => {
            if (
              error instanceof RunnerdProtocolError &&
              (error.code === "ATTEMPT_NOT_RUNNING" ||
                error.code === "ATTEMPT_NOT_REGISTERED")
            ) {
              return;
            }
            throw error;
          });
        await exited;
      },
    };
  }
}

/** Ask the OS for a free loopback port and release the temporary listener before runner launch. */
async function reserveEphemeralLoopbackPort(): Promise<number> {
  const server = createServer();
  try {
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (typeof address === "object" && address !== null) {
          resolve(address.port);
        } else {
          reject(new Error("DELIVERY_PREVIEW_PORT_ALLOCATION_FAILED"));
        }
      });
    });
    return port;
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

/** Translate known runner admission failures to Preview codes while preserving other Error objects. */
function stableLauncherError(error: unknown): Error {
  if (error instanceof RunnerdProtocolError) {
    switch (error.code) {
      case "SANDBOX_UNAVAILABLE":
        return new Error("DELIVERY_PREVIEW_STRONG_ISOLATION_UNAVAILABLE");
      case "PRIVATE_NODE_DIGEST_MISMATCH":
        return new Error("DELIVERY_PREVIEW_PRIVATE_NODE_DIGEST_MISMATCH");
      case "RUNNER_DISCONNECTED":
      case "RUNNER_UNAVAILABLE":
        return new Error("DELIVERY_PREVIEW_RUNNER_UNAVAILABLE");
      default:
        return new Error("DELIVERY_PREVIEW_RUNNER_ADMISSION_FAILED");
    }
  }
  return error instanceof Error
    ? error
    : new Error("DELIVERY_PREVIEW_RUNNER_ADMISSION_FAILED");
}

/** Space bounded runner status polls without blocking the event loop. */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
