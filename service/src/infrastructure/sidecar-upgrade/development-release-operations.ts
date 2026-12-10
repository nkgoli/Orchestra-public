/** Persist development-only release lifecycle state and the selected helper descriptor. These methods model admission, health and generation changes; they do not themselves start or stop a native process. */
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { SidecarUpgradeTarget } from "../../ports/index.js";
import type { SidecarReleaseOperations } from "./mode-a-upgrade-backend.js";

interface DevelopmentReleaseState {
  readonly currentGeneration: number;
  readonly selectedGeneration: number;
  readonly admissionOpen: boolean;
  readonly healthy: boolean;
}

/**
 * Durable Development-only release/process adapter used by the packaged helper.
 *
 * It models the native supervisor's generation selection without accepting executable
 * paths from renderer input. Release builds continue to fail closed in the native trust
 * layer until ADR-025 signing and provenance verification are composed.
 */
export class FileDevelopmentReleaseOperations
  implements SidecarReleaseOperations
{
  readonly #installRoot: string;
  readonly #statePath: string;

  /** Bind development release state to the fixed install directory under Orchestra’s data root. */
  constructor(dataRoot: string) {
    this.#installRoot = resolve(dataRoot, "install");
    this.#statePath = join(this.#installRoot, "release-state.json");
  }

  /** Require the target executable to be accessible and load or initialize development release state. */
  async verifyRelease(target: SidecarUpgradeTarget): Promise<void> {
    await access(this.#targetExecutable(target));
    await this.#state(target);
  }

  /** Check the expected installed executable; this development adapter does not copy a release payload. */
  async stageRelease(target: SidecarUpgradeTarget): Promise<void> {
    await access(this.#targetExecutable(target));
  }

  /** Persist closed admission in development release state. */
  async quiesce(target: SidecarUpgradeTarget): Promise<void> {
    await this.#update(target, { admissionOpen: false });
  }

  /** Mark development state unhealthy; process termination belongs to the surrounding native lifecycle. */
  async stopOldGeneration(target: SidecarUpgradeTarget): Promise<void> {
    await this.#update(target, { healthy: false });
  }

  /** Persist the target generation as selected without marking it current. */
  async selectTargetGeneration(target: SidecarUpgradeTarget): Promise<void> {
    await this.#update(target, {
      selectedGeneration: target.targetGeneration,
    });
  }

  /** Check the selected target’s executable when applicable, then mark development state healthy. */
  async startSelectedGeneration(target: SidecarUpgradeTarget): Promise<void> {
    const state = await this.#state(target);
    if (state.selectedGeneration === target.targetGeneration) {
      await access(this.#targetExecutable(target));
    }
    await this.#write({ ...state, healthy: true });
  }

  /** Require recorded health and, for the target generation, an accessible executable. */
  async verifySelectedGeneration(
    target: SidecarUpgradeTarget,
  ): Promise<void> {
    const state = await this.#state(target);
    if (!state.healthy) throw new Error("SELECTED_GENERATION_UNHEALTHY");
    if (state.selectedGeneration === target.targetGeneration) {
      await access(this.#targetExecutable(target));
    }
  }

  /** Hash the target executable, publish the development helper descriptor, then update the recorded current generation. */
  async markTargetCurrent(target: SidecarUpgradeTarget): Promise<void> {
    const executable = this.#targetExecutable(target);
    const digest = createHash("sha256")
      .update(await readFile(executable))
      .digest("hex");
    await this.#writeDescriptor({
      generation: target.targetGeneration,
      serviceVersion: target.targetServiceVersion,
      helperRelativePath: `releases/${target.targetServiceVersion}/orchestra-sidecar.exe`,
      helperSha256: `sha256:${digest}`,
      trustMode: "development",
    });
    await this.#update(target, {
      currentGeneration: target.targetGeneration,
    });
  }

  /** Restore old current and selected generation coordinates in development state. */
  async selectOldGeneration(target: SidecarUpgradeTarget): Promise<void> {
    await this.#update(target, {
      currentGeneration: target.oldGeneration,
      selectedGeneration: target.oldGeneration,
    });
  }

  /** Persist reopened admission after the surrounding lifecycle operation completes. */
  async reopenAdmission(target: SidecarUpgradeTarget): Promise<void> {
    await this.#update(target, { admissionOpen: true });
  }

  /** Merge a lifecycle patch into validated current state and persist the result. */
  async #update(
    target: SidecarUpgradeTarget,
    patch: Partial<DevelopmentReleaseState>,
  ): Promise<void> {
    await this.#write({ ...(await this.#state(target)), ...patch });
  }

  /** Load release state, initializing from the target’s old generation only when the state file is absent. */
  async #state(
    target: SidecarUpgradeTarget,
  ): Promise<DevelopmentReleaseState> {
    try {
      const value = JSON.parse(await readFile(this.#statePath, "utf8")) as unknown;
      return parseState(value);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      const initial: DevelopmentReleaseState = {
        currentGeneration: target.oldGeneration,
        selectedGeneration: target.oldGeneration,
        admissionOpen: true,
        healthy: true,
      };
      await this.#write(initial);
      return initial;
    }
  }

  /** Validate and replace release state using a unique temporary file. */
  async #write(state: DevelopmentReleaseState): Promise<void> {
    const normalized = parseState(state);
    await mkdir(this.#installRoot, { recursive: true, mode: 0o700 });
    await atomicWrite(
      this.#statePath,
      join(this.#installRoot, `.release-state.${process.pid}.${randomUUID()}.tmp`),
      JSON.stringify(normalized),
    );
  }

  /** Replace the native helper’s current-release descriptor using a unique temporary file. */
  async #writeDescriptor(value: {
    readonly generation: number;
    readonly serviceVersion: string;
    readonly helperRelativePath: string;
    readonly helperSha256: string;
    readonly trustMode: "development";
  }): Promise<void> {
    await atomicWrite(
      join(this.#installRoot, "current.json"),
      join(this.#installRoot, `.current.${process.pid}.${randomUUID()}.tmp`),
      JSON.stringify(value),
    );
  }

  /** Derive the fixed sidecar executable location from the admitted target service version. */
  #targetExecutable(target: SidecarUpgradeTarget): string {
    return join(
      this.#installRoot,
      "releases",
      target.targetServiceVersion,
      "orchestra-sidecar.exe",
    );
  }
}

/** Validate stored generation coordinates and the admission/health flags before applying a transition. */
function parseState(value: unknown): DevelopmentReleaseState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("DEVELOPMENT_RELEASE_STATE_INVALID");
  }
  const state = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(state["currentGeneration"]) ||
    (state["currentGeneration"] as number) < 0 ||
    !Number.isSafeInteger(state["selectedGeneration"]) ||
    (state["selectedGeneration"] as number) < 0 ||
    typeof state["admissionOpen"] !== "boolean" ||
    typeof state["healthy"] !== "boolean"
  ) {
    throw new Error("DEVELOPMENT_RELEASE_STATE_INVALID");
  }
  return {
    currentGeneration: state["currentGeneration"] as number,
    selectedGeneration: state["selectedGeneration"] as number,
    admissionOpen: state["admissionOpen"],
    healthy: state["healthy"],
  };
}

/** Create and sync a unique temporary file, rename it over the destination, and clean up after the rename attempt. */
async function atomicWrite(
  destination: string,
  temporary: string,
  bytes: string,
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Distinguish missing state from other filesystem failures by typed error code. */
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}
