/** Restore bounded transcript coordinates and follow live content only while the reader stays near the bottom. */

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { rememberChatScrollPosition, type ChatScrollPosition } from "./chat-scroll-position.js";

export interface ChatScrollRestoration {
  readonly key: string;
  readonly positions: Map<string, ChatScrollPosition>;
}

const FOLLOW_BOTTOM_DISTANCE = 48;

/** Respect the platform motion preference when choosing how a jump scrolls. */
function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * UI-159/REQ-1: retain reading anchors across remounts and follow arrivals without pulling readers out of
 * scrollback. while the reader is away from the bottom, `awayFromLatest` is true and `jumpToLatest` takes
 * them back to the newest message and follows arrivals again.
 */
export function useChatScrollRestoration(restoration: ChatScrollRestoration | undefined) {
  const timelineRef = useRef<HTMLOListElement>(null);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const jump = useRef<() => void>(() => undefined);
  const rememberSelection = useRef<(() => void) | undefined>(undefined);
  const key = restoration?.key;
  const positions = restoration?.positions;

  useLayoutEffect(() => {
    const timeline = timelineRef.current;
    if (timeline === null || key === undefined || positions === undefined) return;
    const target = positions.get(key);
    let restoring = target !== undefined;
    let appliedScrollTop: number | undefined;
    let reachedTarget = false;
    let initialized = false;
    let following = false;
    // A jump to the latest scrolls smoothly; its own steps neither stop following nor bring the button back.
    let jumping = false;

    /** Use the reader's last position, before content growth, to decide whether arrivals should stay visible. */
    const nearBottom = (distance = FOLLOW_BOTTOM_DISTANCE) =>
      timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= distance;
    /** Tell the view whether newer messages sit below what the reader sees. */
    const report = () => setAwayFromLatest(!jumping && timeline.clientHeight > 0 && !nearBottom());

    /** Capture the first visible message anchor and current scroll offset only when the transcript has measurable height. */
    const save = () => {
      if (timeline.clientHeight <= 0) return;
      const viewportTop = timeline.getBoundingClientRect().top + timeline.clientTop;
      const anchor = [...timeline.children].find((child) =>
        child instanceof HTMLElement && child.dataset.scrollAnchor !== undefined &&
        child.getBoundingClientRect().bottom > viewportTop &&
        child.getBoundingClientRect().top < viewportTop + timeline.clientHeight,
      ) as HTMLElement | undefined;
      rememberChatScrollPosition(positions, key, {
        scrollTop: Math.max(0, timeline.scrollTop),
        ...(anchor === undefined ? {} : {
          anchorId: anchor.dataset.scrollAnchor!,
          anchorOffset: anchor.getBoundingClientRect().top - viewportTop,
        }),
      });
    };

    /** Prefer the saved message anchor over raw scrollTop and track clamping until delayed content reaches the saved point. */
    const restore = () => {
      if (!restoring || target === undefined || timeline.clientHeight <= 0) return;
      const anchor = [...timeline.children].find((child) =>
        child instanceof HTMLElement && child.dataset.scrollAnchor === target.anchorId,
      );
      const wanted = anchor === undefined || target.anchorOffset === undefined
        ? target.scrollTop
        : timeline.scrollTop + anchor.getBoundingClientRect().top -
          timeline.getBoundingClientRect().top - timeline.clientTop - target.anchorOffset;
      // A short/lazy layout must not overwrite the saved point with a clamped zero.
      timeline.scrollTop = Math.max(0, Math.min(wanted, timeline.scrollHeight - timeline.clientHeight));
      appliedScrollTop = timeline.scrollTop;
      reachedTarget = Math.abs(appliedScrollTop - wanted) < 1;
    };

    /** Yield restoration to user input; upward navigation also interrupts follow before its scroll event arrives. */
    const takeControl = (event: Event) => {
      jumping = false;
      restoring = false;
      appliedScrollTop = undefined;
      following = nearBottom();
      if ((event instanceof WheelEvent && event.deltaY < 0) ||
        (event instanceof KeyboardEvent && ["ArrowUp", "PageUp", "Home"].includes(event.key))) following = false;
    };

    /** Ignore our own scroll events, then save reader movement and resume following on return to the bottom. */
    const onScroll = () => {
      if (appliedScrollTop !== undefined && Math.abs(timeline.scrollTop - appliedScrollTop) < 1) return;
      restoring = false;
      appliedScrollTop = undefined;
      if (jumping) {
        if (nearBottom(1)) jumping = false;
      } else {
        following = nearBottom();
      }
      save();
      report();
    };
    /** A finished jump hands following back to where the reader is. */
    const onScrollEnd = () => {
      if (!jumping) return;
      jumping = false;
      following = nearBottom();
      report();
    };
    // Commit a search jump before a resize or incoming message can restore the previous anchor.
    rememberSelection.current = () => {
      jumping = false;
      appliedScrollTop = undefined;
      onScroll();
    };
    /** Back to the newest message, following arrivals again. */
    jump.current = () => {
      restoring = false;
      following = true;
      const smooth = !prefersReducedMotion() && typeof timeline.scrollTo === "function";
      jumping = smooth;
      setAwayFromLatest(false);
      if (smooth) {
        appliedScrollTop = undefined;
        timeline.scrollTo({ top: timeline.scrollHeight, behavior: "smooth" });
      } else {
        timeline.scrollTop = timeline.scrollHeight;
        appliedScrollTop = timeline.scrollTop;
        save();
      }
    };
    timeline.addEventListener("scroll", onScroll, { passive: true });
    timeline.addEventListener("scrollend", onScrollEnd);
    timeline.addEventListener("wheel", takeControl, { passive: true });
    timeline.addEventListener("pointerdown", takeControl);
    timeline.addEventListener("keydown", takeControl);

    /** Restore delayed layout or follow its new bottom using the intent captured before that layout changed. */
    const updateLayout = () => {
      if (timeline.clientHeight <= 0) return;
      if (restoring) {
        restore();
        // Preserve saved offsets, including ones just above the bottom. A clamped
        // restoration is not evidence that the reader chose to follow arrivals.
        following = reachedTarget && nearBottom(1);
        if (following) restoring = false;
      } else if (!initialized) {
        following = nearBottom();
      }
      initialized = true;
      if (following) {
        jumping = false;
        timeline.scrollTop = timeline.scrollHeight;
        appliedScrollTop = timeline.scrollTop;
        save();
      }
      report();
    };

    // Streaming text, lazy cards/images and viewport changes can grow existing
    // rows without adding a message. Observe layout rather than message counts.
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(updateLayout);
    const observed = new Set<Element>();

    /** Keep resize observation aligned with current transcript children and retry restoration after layout changes. */
    const observeChildren = () => {
      const current = new Set<Element>([timeline, ...timeline.children]);
      for (const element of observed) {
        if (!current.has(element)) { resize?.unobserve(element); observed.delete(element); }
      }
      for (const element of current) {
        if (!observed.has(element)) { resize?.observe(element); observed.add(element); }
      }
      updateLayout();
    };
    const children = new MutationObserver(observeChildren);
    children.observe(timeline, { childList: true, subtree: true, characterData: true });
    observeChildren();

    return () => {
      if (!restoring || reachedTarget) save();
      resize?.disconnect();
      children.disconnect();
      jump.current = () => undefined;
      rememberSelection.current = undefined;
      timeline.removeEventListener("scroll", onScroll);
      timeline.removeEventListener("scrollend", onScrollEnd);
      timeline.removeEventListener("wheel", takeControl);
      timeline.removeEventListener("pointerdown", takeControl);
      timeline.removeEventListener("keydown", takeControl);
    };
  }, [key, positions]);
  const jumpToLatest = useCallback(() => jump.current(), []);
  /** Center a search result inside the transcript only. Tall messages start at their first line. */
  const jumpToMessage = useCallback((row: HTMLElement) => {
    const timeline = timelineRef.current;
    if (!timeline?.contains(row)) return;
    const bounds = row.getBoundingClientRect();
    const top = timeline.scrollTop + bounds.top - timeline.getBoundingClientRect().top - timeline.clientTop;
    const wanted = top - Math.max(0, (timeline.clientHeight - bounds.height) / 2);
    timeline.scrollTop = Math.max(0, Math.min(wanted, timeline.scrollHeight - timeline.clientHeight));
    rememberSelection.current?.();
  }, []);
  return { timeline: timelineRef, awayFromLatest, jumpToLatest, jumpToMessage };
}
