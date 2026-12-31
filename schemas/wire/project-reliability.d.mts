/** All counts are distinct Tasks or feature groups. Elapsed values are wall-clock milliseconds. */
export type ReliabilityCause = "checks" | "timeout" | "conflict" | "blocked";
export interface ProjectReliability {
  readonly projectId: string;
  readonly tasks: number;
  readonly completed: number;
  readonly affected: number;
  readonly recovered: number;
  readonly reverted: number;
  readonly causes: Readonly<Record<ReliabilityCause, number>>;
  readonly weeks: readonly {
    readonly start: string;
    readonly features: number;
    readonly medianMs: number | null;
  }[];
  readonly offset: number;
  readonly features: readonly {
    readonly title: string;
    readonly tasks: number;
    readonly completedAt: string;
    readonly elapsedMs: number | null;
  }[];
}
/** Refuse malformed, stale or cross-project summaries before exposing measurements in the desktop. */
export function parseProjectReliability(value: unknown, projectId: string, offset: number): ProjectReliability;
