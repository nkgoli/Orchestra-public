/** Typed entry point for optional detail-view selection shared by service and app. */

export type CockpitDetailView = 'memory' | 'review' | 'output' | 'workHistory' | 'agentHistory';
export const COCKPIT_DETAIL_VIEWS: readonly CockpitDetailView[];
export const COCKPIT_HISTORY_VIEWS: readonly CockpitDetailView[];
/** Validate unique supported detail names and return them in stable sorted order. */
export function parseCockpitViews(value: unknown, allowed?: readonly CockpitDetailView[]): readonly CockpitDetailView[];

/** Closed vocabulary of independently transferable sections. */
export const COCKPIT_SECTIONS: readonly string[];
