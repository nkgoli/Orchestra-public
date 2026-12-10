/**
 * ADR-023 §7 — the shared route grammar.
 *
 * Panes are driven by routes; routes are never reconstructed from pane state. Deep links
 * delivered by the ADR-021 shell enter through this same parser and receive no additional
 * trust, so parsing is total and never throws on hostile input.
 *
 * Authorization is NOT decided here. `parseRoute` establishes only that a string is
 * well-formed; every route must still be resolved against the server before it renders.
 */
export declare const ROUTE_KINDS: readonly ["dashboard", "project", "channel", "workItem", "attempt", "evidence", "section"];
export type RouteKind = (typeof ROUTE_KINDS)[number];
/** Named sections within a project, from Amendment A2.2 item 3. */
export declare const SECTION_NAMES: readonly ["workItems", "agents", "repositories", "memory", "settings"];
export type SectionName = (typeof SECTION_NAMES)[number];
export type Route = {
    readonly kind: "dashboard";
} | {
    readonly kind: "project";
    readonly projectId: string;
} | {
    readonly kind: "section";
    readonly projectId: string;
    readonly section: SectionName;
} | {
    readonly kind: "channel";
    readonly projectId: string;
    readonly channelId: string;
} | {
    readonly kind: "workItem";
    readonly projectId: string;
    readonly workItemId: string;
} | {
    readonly kind: "attempt";
    readonly projectId: string;
    readonly workItemId: string;
    readonly attemptId: string;
} | {
    /**
     * A terminal evidence coordinate. ADR-029 §3 requires drill-down to reach one of
     * these, and ADR-026 notification targets resolve to the same shape, so there is
     * exactly one linking scheme.
     */
    readonly kind: "evidence";
    readonly projectId: string;
    readonly workItemId: string;
    readonly attemptId: string;
    readonly evidenceRef: string;
};
export type RouteParseFailure = "empty" | "tooLong" | "unknownKind" | "malformedSegment" | "invalidIdentifier" | "unknownSection" | "trailingSegments";
export type RouteParseResult = {
    readonly ok: true;
    readonly route: Route;
} | {
    readonly ok: false;
    readonly reason: RouteParseFailure;
};
/**
 * Parse an internal route path. Total: returns a typed failure rather than throwing, so a
 * malformed deep link is a fail-closed navigation (§7) and never an unhandled rejection.
 */
export declare function parseRoute(input: string): RouteParseResult;
/** Render a route to its canonical path. `parseRoute(formatRoute(r))` round-trips to `r`. */
export declare function formatRoute(route: Route): string;
/**
 * The project a route is scoped to, or `undefined` for cross-project surfaces.
 * Resolving a route to a project implies the §4 scope machine — a deep link into an
 * unloaded project performs a real load rather than rendering a project-shaped view
 * without a subscription.
 */
export declare function routeProjectId(route: Route): string | undefined;
/**
 * The safe destination for a route that failed to parse or failed authorization.
 * §7 requires falling back to the nearest safe authorized scope without disclosing
 * whether the requested target exists.
 */
export declare const SAFE_FALLBACK_ROUTE: Route;
