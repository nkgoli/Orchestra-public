/** ADR-344/P10CHECKS-01: the human's check commands for a project, and the record of one run on a submitted result. */

/** The check list's bounds; the output bound protects the stored record. */
export const PROJECT_CHECK_LIMITS = Object.freeze({
  commands: 8,
  name: 60,
  command: 2000,
  timeoutMinutes: { minimum: 1, maximum: 120, default: 10 },
  outputBytes: 16_384,
});

/** One named command, run in the project's check folder. */
export interface ProjectCheckCommand {
  readonly name: string;
  readonly command: string;
  /** The human has confirmed this command is independent of the preceding group. */
  readonly parallelWithPrevious?: true;
  /** Only these named earlier checks must pass. An explicit empty list allows immediate start. */
  readonly after?: readonly string[];
  /** Human assertion that the check is read-only, deterministic and depends only on these tracked files. */
  readonly fileScope?: { readonly feature: string; readonly inputs: readonly string[] };
}

/** Project instructions for coding work. Switching them off preserves each individual preference. */
export const DEFAULT_ENGINEERING_STANDARDS = Object.freeze({
  enabled: true, documentation: true, observability: true, regressionTests: true, autoFormat: true, selfReview: true,
});

export type ProjectEngineeringStandards = Readonly<Record<keyof typeof DEFAULT_ENGINEERING_STANDARDS, boolean>>;

/** The human's checks, in display order on every submitted result with changes. */
export interface ProjectCheckSettings {
  readonly commands: readonly ProjectCheckCommand[];
  /** A failing check keeps the result from merging. */
  readonly holdMerge: boolean;
  /** Each command is stopped after this many minutes. */
  readonly timeoutMinutes: number;
  /** Absent on older records and new projects, which use DEFAULT_ENGINEERING_STANDARDS. */
  readonly engineering?: ProjectEngineeringStandards;
}

export type ProjectCheckStatus = "passed" | "failed" | "timedOut" | "skipped" | "error";

/** What one command did on one result. */
export interface ProjectCheckResult {
  readonly name: string;
  readonly command: string;
  readonly status: ProjectCheckStatus;
  readonly exitCode?: number;
  readonly durationMs?: number;
  /** The end of the command's combined output, at most PROJECT_CHECK_LIMITS.outputBytes. */
  readonly output?: string;
  /** Earlier output was left out. */
  readonly outputTruncated?: boolean;
  /** Why a command could not run; a typed code, never output. */
  readonly reasonCode?: string;
}

/** A typed refusal of a check list. */
export class ProjectCheckError extends Error {
  constructor(readonly code: string) { super(code); }
}

/** No checks: every result merges as before. */
export const EMPTY_PROJECT_CHECKS: ProjectCheckSettings = Object.freeze({
  commands: Object.freeze([]), holdMerge: false, timeoutMinutes: PROJECT_CHECK_LIMITS.timeoutMinutes.default,
});

/** Require a complete set of switches and keep a stable field order for the command fingerprint. */
function parseEngineeringStandards(value: unknown): ProjectEngineeringStandards {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
  const input = value as Record<string, unknown>;
  const fields = Object.keys(DEFAULT_ENGINEERING_STANDARDS);
  if (Object.keys(input).length !== fields.length ||
      fields.some(key => !Object.hasOwn(input, key) || typeof input[key] !== "boolean")) throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
  return { ...DEFAULT_ENGINEERING_STANDARDS, ...input };
}

/** File scopes are exact portable paths. Wildcards, aliases and empty sets cannot authorize reuse. */
function parseFileScope(value: unknown): NonNullable<ProjectCheckCommand["fileScope"]> {
  const refuse = (): never => { throw new ProjectCheckError("PROJECT_CHECKS_SCOPE_INVALID"); };
  if (!value || typeof value !== "object" || Object.keys(value).some(key => key !== "feature" && key !== "inputs")) return refuse();
  const { feature, inputs } = value as Record<string, unknown>;
  if (typeof feature !== "string" || !feature.trim() || feature.length > PROJECT_CHECK_LIMITS.name || /[\u0000-\u001f\u007f]/u.test(feature) ||
      !Array.isArray(inputs) || !inputs.length || inputs.length > 64) return refuse();
  const seen = new Set<string>();
  for (const path of inputs) {
    if (typeof path !== "string" || !path || path.length > 1024 || path !== path.trim() || /[\u0000-\u001f\u007f\\:<>"|?*]/u.test(path) ||
        path.split("/").some(part => !part || /[. ]$/u.test(part) || part.toLowerCase() === ".git") ||
        seen.has(path.toLowerCase())) return refuse();
    seen.add(path.toLowerCase());
  }
  return { feature: feature.trim(), inputs: [...inputs] };
}

/** Validate the human's check list: bounded names and commands, unique names, and a timeout within its range. */
export function parseProjectCheckSettings(value: unknown): ProjectCheckSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["commands", "holdMerge", "timeoutMinutes", "engineering"].includes(key))) throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
  if (!Array.isArray(input["commands"]) || input["commands"].length > PROJECT_CHECK_LIMITS.commands) throw new ProjectCheckError("PROJECT_CHECKS_TOO_MANY");
  if (typeof input["holdMerge"] !== "boolean") throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
  const timeout = input["timeoutMinutes"] ?? PROJECT_CHECK_LIMITS.timeoutMinutes.default;
  if (!Number.isSafeInteger(timeout) || Number(timeout) < PROJECT_CHECK_LIMITS.timeoutMinutes.minimum ||
    Number(timeout) > PROJECT_CHECK_LIMITS.timeoutMinutes.maximum) throw new ProjectCheckError("PROJECT_CHECKS_TIMEOUT_INVALID");
  const names = new Set<string>();
  const commands = input["commands"].map((entry): ProjectCheckCommand => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).some(key => !["name", "command", "parallelWithPrevious", "after", "fileScope"].includes(key))) throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
    if ("parallelWithPrevious" in entry && entry.parallelWithPrevious !== true) throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
    if ("after" in entry && (!Array.isArray(entry.after) || entry.after.length > PROJECT_CHECK_LIMITS.commands)) {
      throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
    }
    const { name: rawName, command: rawCommand } = entry as Record<string, unknown>;
    if (typeof rawName !== "string" || typeof rawCommand !== "string") throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
    const name = rawName.replace(/\s+/gu, " ").trim(), command = rawCommand.trim();
    if (!name || name.length > PROJECT_CHECK_LIMITS.name || /[\u0000-\u001f\u007f]/u.test(name)) throw new ProjectCheckError("PROJECT_CHECKS_NAME_INVALID");
    if (!command || command.length > PROJECT_CHECK_LIMITS.command || command.includes("\0")) throw new ProjectCheckError("PROJECT_CHECKS_COMMAND_INVALID");
    if (names.has(name.toLowerCase())) throw new ProjectCheckError("PROJECT_CHECKS_NAME_REPEATED");
    names.add(name.toLowerCase());
    return { name, command, ...(entry.parallelWithPrevious === true ? { parallelWithPrevious: true } : {}),
      ...("fileScope" in entry ? { fileScope: parseFileScope(entry.fileScope) } : {}),
      ...(entry.after === undefined ? {} : { after: [...entry.after] }) };
  });
  projectCheckPrerequisites(commands);
  return { commands, holdMerge: input["holdMerge"], timeoutMinutes: Number(timeout),
    ...("engineering" in input ? { engineering: parseEngineeringStandards(input["engineering"]) } : {}) };
}

/**
 * Resolve the entire plan before launching a command. References only point backward, so cycles,
 * misspellings and self-references cannot loosen a schedule. A plain row remains a barrier across
 * all earlier work. A linked row has exactly the prerequisites of the group it joins.
 */
export function projectCheckPrerequisites(commands: readonly ProjectCheckCommand[]): readonly (readonly number[])[] {
  if (commands.length > PROJECT_CHECK_LIMITS.commands) throw new ProjectCheckError("PROJECT_CHECKS_TOO_MANY");
  const earlier = new Map<string, number>();
  const plan: (readonly number[])[] = [];
  for (const [index, row] of commands.entries()) {
    if (row.parallelWithPrevious) {
      if (!index || row.after !== undefined) throw new ProjectCheckError("PROJECT_CHECKS_INVALID");
      plan.push(plan[index - 1]!);
    } else if (row.after !== undefined) {
      if (row.after.length > index || new Set(row.after).size !== row.after.length) throw new ProjectCheckError("PROJECT_CHECKS_DEPENDENCY_INVALID");
      plan.push(row.after.map(name => {
        const position = earlier.get(name);
        if (position === undefined) throw new ProjectCheckError("PROJECT_CHECKS_DEPENDENCY_INVALID");
        return position;
      }));
    } else {
      plan.push([...earlier.values()]);
    }
    if (earlier.has(row.name)) throw new ProjectCheckError("PROJECT_CHECKS_NAME_REPEATED");
    earlier.set(row.name, index);
  }
  return plan;
}

/** A run fails when any check failed, timed out or could not run. */
export function projectChecksPassed(results: readonly ProjectCheckResult[]): boolean {
  return results.every(result => result.status === "passed" || result.status === "skipped");
}
