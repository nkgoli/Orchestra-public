/** UI-105/106/159: bounded ergonomic coordinates only; no message bodies or authority. */
export interface ChatScrollPosition {
  readonly scrollTop: number;
  readonly anchorId?: string;
  readonly anchorOffset?: number;
}

export const MAX_CHAT_SCROLL_POSITIONS = 24;
const MAX_SCROLL_COORDINATE = 100_000_000;

/** Scope a scroll coordinate by project, authorization generation, conversation and activity filter. */
export function chatScrollKey(
  projectId: string,
  authorizationGeneration: string,
  conversation: string,
  showProvisional: boolean,
): string {
  return JSON.stringify([projectId, authorizationGeneration, conversation,
    showProvisional ? "allActivity" : "committed"]);
}

/** Refresh the coordinate’s insertion order and evict oldest entries above the twenty-four-view limit. */
export function rememberChatScrollPosition(
  positions: Map<string, ChatScrollPosition>,
  key: string,
  position: ChatScrollPosition,
): void {
  positions.delete(key);
  positions.set(key, position);
  while (positions.size > MAX_CHAT_SCROLL_POSITIONS) {
    positions.delete(positions.keys().next().value!);
  }
}

/** Retain bounded scoped scroll coordinates and valid optional anchors, rejecting malformed cache values. */
export function sanitizeChatScrollPositions(value: unknown): Readonly<Record<string, ChatScrollPosition>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).slice(-MAX_CHAT_SCROLL_POSITIONS).flatMap(([key, point]) => {
    if (key.length > 1_024 || typeof point !== "object" || point === null || Array.isArray(point)) return [];
    try {
      const scope: unknown = JSON.parse(key);
      if (!Array.isArray(scope) || scope.length !== 4 ||
        !scope.every((part) => typeof part === "string" && part.length > 0 &&
          part.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(part)) ||
        !["committed", "allActivity"].includes(scope[3])) return [];
    } catch { return []; }
    const candidate = point as Record<string, unknown>;
    if (!finiteCoordinate(candidate["scrollTop"]) || candidate["scrollTop"] < 0) return [];
    const anchorId = candidate["anchorId"];
    const anchorOffset = candidate["anchorOffset"];
    const hasAnchor = typeof anchorId === "string" && anchorId.length > 0 &&
      anchorId.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(anchorId) && finiteCoordinate(anchorOffset);
    return [[key, {
      scrollTop: candidate["scrollTop"],
      ...(hasAnchor ? { anchorId, anchorOffset } : {}),
    }]];
  }));
}

/** Accept only finite coordinates within the absolute scrolling bound. */
function finiteCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_SCROLL_COORDINATE;
}
