/** Cache installed agents' installation/authentication observations separately from admitted execution profiles. Refreshes share one discovery run; reading the catalog never launches discovery. */
import type {
  CodingAgentReadinessObservation,
  CodingAgentReadinessPort,
} from "../../ports/index.js";
import type { CodingAgentProfile } from "./coding-agent-profile.js";
import { discoverCodingAgentRuntimes } from "./coding-agent-discovery.js";
import {
  admitCodingAgentRuntimes,
  eligibleRuntimes,
  type CodingAgentRuntimeKind,
  type ObservedCodingAgentRuntime,
} from "./coding-agent-runtime-registry.js";

const KINDS = [
  "codex-cli",
  "claude-code-cli",
  "github-copilot-cli",
  "muse-code-cli",
] as const;
type InstalledAgentKind = (typeof KINDS)[number];

/** Own the last discovery snapshot and the profiles that passed runtime admission. */
export class CodingAgentRuntimeCatalog implements CodingAgentReadinessPort {
  readonly #discover: (kinds?: readonly CodingAgentRuntimeKind[]) => Promise<readonly ObservedCodingAgentRuntime[]>;
  readonly #selected = new Map<CodingAgentRuntimeKind, {
    current: () => boolean;
    result: Promise<readonly CodingAgentReadinessObservation[]>;
  }>();
  #observations: readonly CodingAgentReadinessObservation[] = KINDS.map(
    notInstalled,
  );
  #profiles = new Map<CodingAgentRuntimeKind, CodingAgentProfile>();
  #programs = new Map<CodingAgentRuntimeKind, string>();
  #refreshing: Promise<readonly CodingAgentReadinessObservation[]> | null = null;

  /** Allow discovery injection while defaulting to the installed-agent probe. */
  constructor(
    discover: (kinds?: readonly CodingAgentRuntimeKind[]) => Promise<readonly ObservedCodingAgentRuntime[]> =
      kinds => discoverCodingAgentRuntimes(undefined, kinds),
  ) {
    this.#discover = discover;
  }

  /** Return an isolated readiness snapshot without exposing mutable cache state. */
  snapshot(): readonly CodingAgentReadinessObservation[] {
    return structuredClone(this.#observations);
  }

  /** Coalesce overlapping refreshes and release the in-flight slot on success or failure. */
  refresh(): Promise<readonly CodingAgentReadinessObservation[]> {
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  /** Join a live provider probe only. An expired result cannot publish or evict a newer retry. */
  refreshKind(kind: CodingAgentRuntimeKind, current = () => true): Promise<readonly CodingAgentReadinessObservation[]> {
    const pending = this.#selected.get(kind);
    if (pending?.current()) return pending.result;
    const result = this.#refresh([kind], current).finally(() => {
      if (this.#selected.get(kind)?.result === result) this.#selected.delete(kind);
    });
    this.#selected.set(kind, { current, result });
    return result;
  }

  /** Look up an admitted profile from the last refresh without substituting another runtime. */
  profile(runtimeKind: CodingAgentRuntimeKind): CodingAgentProfile | undefined {
    return this.#profiles.get(runtimeKind);
  }

  /** ADR-419: the installed program the last refresh found, admitted for turns or not; a sign-in runs it while the agent is signed out. */
  installedProgram(runtimeKind: CodingAgentRuntimeKind): string | undefined {
    return this.#programs.get(runtimeKind);
  }

  /** Refresh profiles from admission results and UI observations from discovery; authenticated availability alone does not imply admission. */
  async #refresh(kinds: readonly CodingAgentRuntimeKind[] = KINDS, current = () => true): Promise<readonly CodingAgentReadinessObservation[]> {
    let discovered: readonly ObservedCodingAgentRuntime[];
    try { discovered = await this.#discover(kinds); }
    catch (error) {
      // ADR-459: a failed on-demand inventory read cannot withdraw an already usable installed route.
      if (kinds.length === 1 && this.#profiles.has(kinds[0]!)) return this.snapshot();
      throw error;
    }
    if (!current()) return this.snapshot();
    const admissions = admitCodingAgentRuntimes(discovered);
    const { eligible } = eligibleRuntimes(admissions);
    const preserved = new Set(kinds.filter(kind => this.#profiles.has(kind) &&
      discovered.some(value => value.runtimeKind === kind && value.authenticationState === "unavailable")));
    for (const kind of kinds) {
      if (preserved.has(kind)) continue;
      this.#profiles.delete(kind); this.#programs.delete(kind);
    }
    for (const { runtimeKind, profile } of eligible) if (kinds.includes(runtimeKind)) this.#profiles.set(runtimeKind, profile);
    for (const { runtimeKind, program } of discovered) if (kinds.includes(runtimeKind) && !preserved.has(runtimeKind)) this.#programs.set(runtimeKind, program);
    this.#observations = KINDS.map((runtimeKind) => {
      if (!kinds.includes(runtimeKind) || preserved.has(runtimeKind)) return this.#observations.find(value => value.runtimeKind === runtimeKind)!;
      const observed = discovered.find(
        (candidate) => candidate.runtimeKind === runtimeKind,
      );
      if (observed === undefined) return notInstalled(runtimeKind);
      return {
        runtimeKind,
        displayName: displayName(runtimeKind),
        state:
          observed.authenticationState === "authenticated"
            ? "available"
            : observed.authenticationState,
        reason: observed.authenticationReason,
        version: observed.version,
        ...(observed.configuredModel === undefined
          ? {}
          : { configuredModel: observed.configuredModel }),
        ...(observed.planUsage === undefined ? {} : { planUsage: observed.planUsage }),
      };
    });
    return this.snapshot();
  }
}

/** Represent a runtime missing from discovery in the fixed catalog of installed agents. */
function notInstalled(
  runtimeKind: InstalledAgentKind,
): CodingAgentReadinessObservation {
  return {
    runtimeKind,
    displayName: displayName(runtimeKind),
    state: "notInstalled",
    reason: "notInstalled",
  };
}

/** Map runtime identities to agent names without changing their routing keys (ADR-417). */
function displayName(runtimeKind: InstalledAgentKind): string {
  switch (runtimeKind) {
    case "codex-cli":
      return "Codex";
    case "claude-code-cli":
      return "Claude Code";
    case "github-copilot-cli":
      return "GitHub Copilot";
    case "muse-code-cli":
      return "Muse Code";
  }
}
