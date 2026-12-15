/** Typed entry point for optional detail-view selection shared by service and app. */

/** Load only the shape checks needed for this snapshot, then validate cross-section relationships and return a detached record. */
export function parseCockpitSnapshot(value: unknown, signal?: AbortSignal): Promise<import('./cockpit.v1.js').ProjectCockpitProjection>;
export type CockpitDetailView = 'memory' | 'review' | 'output' | 'workHistory' | 'agentHistory';
export const COCKPIT_DETAIL_VIEWS: readonly CockpitDetailView[];
export const COCKPIT_HISTORY_VIEWS: readonly CockpitDetailView[];
/** Validate unique supported detail names and return them in stable sorted order. */
export function parseCockpitViews(value: unknown, allowed?: readonly CockpitDetailView[]): readonly CockpitDetailView[];

/** Closed vocabulary of independently transferable sections. */
export const COCKPIT_SECTIONS: readonly string[];
