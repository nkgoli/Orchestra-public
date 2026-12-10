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
export const ROUTE_KINDS = [
    "dashboard",
    "project",
    "channel",
    "workItem",
    "attempt",
    "evidence",
    "section",
];
/** Named sections within a project, from Amendment A2.2 item 3. */
export const SECTION_NAMES = [
    "workItems",
    "agents",
    "repositories",
    "memory",
    "settings",
];
/**
 * Bounded so a hostile deep link cannot force unbounded work. Deep links arrive from the
 * OS and are attacker-influenceable.
 */
const MAX_ROUTE_LENGTH = 2048;
const MAX_IDENTIFIER_LENGTH = 128;
/**
 * Identifiers are opaque server-issued tokens. The client never parses meaning out of
 * them; it only checks they cannot smuggle path structure or control characters.
 */
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Check a decoded route segment against the opaque identifier alphabet and length bound. */
function isIdentifier(value) {
    return (value.length > 0 &&
        value.length <= MAX_IDENTIFIER_LENGTH &&
        IDENTIFIER_PATTERN.test(value));
}

/** Recognize a supported project section without resolving access or content. */
function isSection(value) {
    return SECTION_NAMES.includes(value);
}
/**
 * Parse an internal route path. Total: returns a typed failure rather than throwing, so a
 * malformed deep link is a fail-closed navigation (§7) and never an unhandled rejection.
 */
export function parseRoute(input) {
    if (typeof input !== "string" || input.length === 0) {
        return { ok: false, reason: "empty" };
    }
    if (input.length > MAX_ROUTE_LENGTH) {
        return { ok: false, reason: "tooLong" };
    }
    // Reject anything carrying query/fragment/scheme; routes are paths, and credentials must
    // never ride in a URL (ADR-022 §8).
    if (input.includes("?") || input.includes("#") || input.includes("://")) {
        return { ok: false, reason: "malformedSegment" };
    }
    // A doubled slash is structurally malformed. Checked before the leading/trailing strip
    // below, which would otherwise collapse "//" into the empty (dashboard) path.
    if (input.includes("//")) {
        return { ok: false, reason: "malformedSegment" };
    }
    const withoutLeadingSlash = input.startsWith("/") ? input.slice(1) : input;
    const trimmed = withoutLeadingSlash.endsWith("/")
        ? withoutLeadingSlash.slice(0, -1)
        : withoutLeadingSlash;
    if (trimmed.length === 0) {
        return { ok: true, route: { kind: "dashboard" } };
    }
    const rawSegments = trimmed.split("/");
    const segments = [];
    for (const raw of rawSegments) {
        if (raw.length === 0) {
            // An empty segment means a doubled slash: structurally malformed.
            return { ok: false, reason: "malformedSegment" };
        }
        let decoded;
        try {
            decoded = decodeURIComponent(raw);
        }
        catch {
            return { ok: false, reason: "malformedSegment" };
        }
        // Traversal and separators must not survive decoding.
        if (decoded === "." ||
            decoded === ".." ||
            decoded.includes("/") ||
            decoded.includes("\\") ||
            /[\u0000-\u001f\u007f]/u.test(decoded)) {
            return { ok: false, reason: "malformedSegment" };
        }
        segments.push(decoded);
    }
    const [head, ...rest] = segments;
    if (head === "dashboard") {
        return rest.length === 0
            ? { ok: true, route: { kind: "dashboard" } }
            : { ok: false, reason: "trailingSegments" };
    }
    if (head !== "project") {
        return { ok: false, reason: "unknownKind" };
    }
    const projectId = rest[0];
    if (projectId === undefined) {
        return { ok: false, reason: "invalidIdentifier" };
    }
    if (!isIdentifier(projectId)) {
        return { ok: false, reason: "invalidIdentifier" };
    }
    if (rest.length === 1) {
        return { ok: true, route: { kind: "project", projectId } };
    }
    const subKind = rest[1];
    if (subKind === "section") {
        const section = rest[2];
        if (section === undefined)
            return { ok: false, reason: "unknownSection" };
        if (rest.length > 3)
            return { ok: false, reason: "trailingSegments" };
        if (!isSection(section))
            return { ok: false, reason: "unknownSection" };
        return { ok: true, route: { kind: "section", projectId, section } };
    }
    if (subKind === "channel") {
        const channelId = rest[2];
        if (channelId === undefined || !isIdentifier(channelId)) {
            return { ok: false, reason: "invalidIdentifier" };
        }
        if (rest.length > 3)
            return { ok: false, reason: "trailingSegments" };
        return { ok: true, route: { kind: "channel", projectId, channelId } };
    }
    if (subKind !== "item") {
        return { ok: false, reason: "unknownKind" };
    }
    const workItemId = rest[2];
    if (workItemId === undefined || !isIdentifier(workItemId)) {
        return { ok: false, reason: "invalidIdentifier" };
    }
    if (rest.length === 3) {
        return { ok: true, route: { kind: "workItem", projectId, workItemId } };
    }
    if (rest[3] !== "attempt") {
        return { ok: false, reason: "unknownKind" };
    }
    const attemptId = rest[4];
    if (attemptId === undefined || !isIdentifier(attemptId)) {
        return { ok: false, reason: "invalidIdentifier" };
    }
    if (rest.length === 5) {
        return { ok: true, route: { kind: "attempt", projectId, workItemId, attemptId } };
    }
    if (rest[5] !== "evidence") {
        return { ok: false, reason: "unknownKind" };
    }
    const evidenceRef = rest[6];
    if (evidenceRef === undefined || !isIdentifier(evidenceRef)) {
        return { ok: false, reason: "invalidIdentifier" };
    }
    if (rest.length > 7) {
        return { ok: false, reason: "trailingSegments" };
    }
    return {
        ok: true,
        route: { kind: "evidence", projectId, workItemId, attemptId, evidenceRef },
    };
}
/** Render a route to its canonical path. `parseRoute(formatRoute(r))` round-trips to `r`. */
export function formatRoute(route) {
    const enc = encodeURIComponent;
    switch (route.kind) {
        case "dashboard":
            return "/dashboard";
        case "project":
            return `/project/${enc(route.projectId)}`;
        case "section":
            return `/project/${enc(route.projectId)}/section/${route.section}`;
        case "channel":
            return `/project/${enc(route.projectId)}/channel/${enc(route.channelId)}`;
        case "workItem":
            return `/project/${enc(route.projectId)}/item/${enc(route.workItemId)}`;
        case "attempt":
            return `/project/${enc(route.projectId)}/item/${enc(route.workItemId)}/attempt/${enc(route.attemptId)}`;
        case "evidence":
            return `/project/${enc(route.projectId)}/item/${enc(route.workItemId)}/attempt/${enc(route.attemptId)}/evidence/${enc(route.evidenceRef)}`;
    }
}
/**
 * The project a route is scoped to, or `undefined` for cross-project surfaces.
 * Resolving a route to a project implies the §4 scope machine — a deep link into an
 * unloaded project performs a real load rather than rendering a project-shaped view
 * without a subscription.
 */
export function routeProjectId(route) {
    return route.kind === "dashboard" ? undefined : route.projectId;
}
/**
 * The safe destination for a route that failed to parse or failed authorization.
 * §7 requires falling back to the nearest safe authorized scope without disclosing
 * whether the requested target exists.
 */
export const SAFE_FALLBACK_ROUTE = { kind: "dashboard" };
