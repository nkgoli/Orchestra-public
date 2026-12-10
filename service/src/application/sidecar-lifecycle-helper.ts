/** Fixed upgrade-helper command parsing and confirmation consumption. Trusted staged metadata supplies executable targets; command-line input supplies only operation identity and generation fences. */
import type { SidecarUpgradeTarget } from "../ports/index.js";
import type {
  SidecarUpgradeResult,
  SidecarUpgradeService,
} from "./sidecar-upgrade-service.js";

export interface LifecycleConfirmationPort {
  consume(request: {
    readonly confirmationId: string;
    readonly operation: "upgrade";
    readonly operationId: string;
    readonly expectedGeneration: number;
  }): Promise<"authorized" | "denied" | "alreadyConsumed">;
}

export interface StagedUpgradeCatalogPort {
  resolve(request: {
    readonly operationId: string;
    readonly expectedGeneration: number;
    readonly currentServiceVersion: string;
  }): Promise<SidecarUpgradeTarget | undefined>;
}

export interface SidecarLifecycleHelperDependencies {
  readonly confirmations: LifecycleConfirmationPort;
  readonly stagedUpgrades: StagedUpgradeCatalogPort;
  readonly upgrades: Pick<SidecarUpgradeService, "upgrade">;
}

export interface UpgradeHelperCommand {
  readonly operation: "upgrade";
  readonly operationId: string;
  readonly confirmationId: string;
  readonly expectedGeneration: number;
  readonly currentServiceVersion: string;
}

/**
 * Fixed command protocol consumed by the release-pinned native helper.
 *
 * Paths, target versions, schema versions, and executables are deliberately absent.
 * The helper resolves a previously staged target from its trusted local catalog and
 * consumes the exact in-app confirmation before invoking P2-28.
 */
export class SidecarLifecycleHelper {
  readonly #dependencies: SidecarLifecycleHelperDependencies;

  /** Bind the staged-target catalog, one-use confirmation store and upgrade service. */
  constructor(dependencies: SidecarLifecycleHelperDependencies) {
    this.#dependencies = dependencies;
  }

  /** Resolve and fence the staged target before consuming confirmation, then invoke the authorized upgrade. */
  async run(argv: readonly string[]): Promise<SidecarUpgradeResult> {
    const command = parseUpgradeHelperCommand(argv);
    const target = await this.#dependencies.stagedUpgrades.resolve({
      operationId: command.operationId,
      expectedGeneration: command.expectedGeneration,
      currentServiceVersion: command.currentServiceVersion,
    });
    if (target === undefined) {
      throw new Error("STAGED_UPGRADE_NOT_FOUND");
    }
    if (
      target.operationId !== command.operationId ||
      target.oldGeneration !== command.expectedGeneration
    ) {
      throw new Error("STAGED_UPGRADE_FENCE_MISMATCH");
    }

    // Resolve and validate the staged target first. Consume the one-use permission at
    // the last boundary before effects so a missing/tampered stage cannot burn an
    // otherwise valid user confirmation.
    const confirmation = await this.#dependencies.confirmations.consume({
      confirmationId: command.confirmationId,
      operation: command.operation,
      operationId: command.operationId,
      expectedGeneration: command.expectedGeneration,
    });
    if (confirmation !== "authorized") {
      throw new Error(
        confirmation === "alreadyConsumed"
          ? "LIFECYCLE_CONFIRMATION_REPLAYED"
          : "LIFECYCLE_CONFIRMATION_DENIED",
      );
    }
    return this.#dependencies.upgrades.upgrade(target);
  }
}

/** Accept only the lifecycle upgrade command with bounded identities, service version and nonnegative generation. */
export function parseUpgradeHelperCommand(
  argv: readonly string[],
): UpgradeHelperCommand {
  if (argv[0] !== "lifecycle") {
    throw new Error("INVALID_LIFECYCLE_HELPER_COMMAND");
  }
  const values = parseFixedOptions(argv.slice(1));
  const operation = required(values, "operation");
  if (operation !== "upgrade") {
    throw new Error("LIFECYCLE_OPERATION_UNAVAILABLE");
  }
  const operationId = required(values, "operation-id");
  const confirmationId = required(values, "confirmation-id");
  const expectedGenerationText = required(values, "expected-generation");
  const currentServiceVersion = required(values, "service-version");
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(operationId) ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{15,127}$/.test(confirmationId) ||
    !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(currentServiceVersion)
  ) {
    throw new Error("INVALID_LIFECYCLE_HELPER_COMMAND");
  }
  const expectedGeneration = Number(expectedGenerationText);
  if (
    !/^[0-9]{1,16}$/.test(expectedGenerationText) ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0
  ) {
    throw new Error("INVALID_LIFECYCLE_HELPER_COMMAND");
  }
  return {
    operation,
    operationId,
    confirmationId,
    expectedGeneration,
    currentServiceVersion,
  };
}

/** Require exactly the five allowed option/value pairs, rejecting duplicate, unknown or missing options. */
function parseFixedOptions(args: readonly string[]): ReadonlyMap<string, string> {
  if (args.length !== 10) {
    throw new Error("INVALID_LIFECYCLE_HELPER_COMMAND");
  }
  const allowed = new Set([
    "operation",
    "operation-id",
    "confirmation-id",
    "expected-generation",
    "service-version",
  ]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (
      option === undefined ||
      value === undefined ||
      !option.startsWith("--") ||
      !allowed.has(option.slice(2)) ||
      values.has(option.slice(2)) ||
      value.startsWith("--")
    ) {
      throw new Error("INVALID_LIFECYCLE_HELPER_COMMAND");
    }
    values.set(option.slice(2), value);
  }
  return values;
}

/** Extract a nonempty required option after the fixed command shape has been validated. */
function required(values: ReadonlyMap<string, string>, key: string): string {
  const value = values.get(key);
  if (value === undefined || value.length === 0) {
    throw new Error("INVALID_LIFECYCLE_HELPER_COMMAND");
  }
  return value;
}
