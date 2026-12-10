/** Local unsent text is observed by the input, never by the whole project workspace. */
import { useLayoutEffect, useSyncExternalStore, type RefObject } from "react";
import type { AgentMention } from "../core/human-chat-command.js";

export interface HumanChatDraftSnapshot {
  readonly draft: string;
  readonly draftMentions: readonly AgentMention[];
}

/** Stable per-workspace input ownership; this is transient human intent, not service history. */
export interface HumanChatDraftSource {
  readonly getSnapshot: () => HumanChatDraftSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly change: (draft: string, mentions?: readonly AgentMention[]) => void;
}

const NO_MENTIONS: readonly AgentMention[] = [];
const noSubscription = () => () => undefined;
const noSnapshot = () => undefined;
const openingCarets = new WeakMap<HumanChatDraftSource, { start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"] }>();

/** Carry an actively edited selection through the opening shells to the same project's real input. */
export function useOpeningDraftFocus(source: HumanChatDraftSource | undefined, inputRef: RefObject<HTMLTextAreaElement | null>, captureOnUnmount = false): void {
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!source || !input) return;
    const caret = openingCarets.get(source);
    openingCarets.delete(source);
    if (caret && document.activeElement === document.body && !input.disabled) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(caret.start, caret.end, caret.direction);
    }
    return () => {
      if (captureOnUnmount && document.activeElement === input) {
        openingCarets.set(source, { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection });
      }
    };
  }, [source, inputRef, captureOnUnmount]);
}

/** Publish an exact text/identity snapshot synchronously so Enter never waits for a parent render. */
export function createHumanChatDraft(): HumanChatDraftSource {
  let snapshot: HumanChatDraftSnapshot = { draft: "", draftMentions: NO_MENTIONS };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    change: (draft, draftMentions = NO_MENTIONS) => {
      if (snapshot.draft === draft && snapshot.draftMentions === draftMentions) return;
      snapshot = { draft, draftMentions };
      for (const listener of listeners) listener();
    },
  };
}

/** Only the small input surface subscribes to text; controlled component callers remain supported. */
export function useHumanChatDraft(source: HumanChatDraftSource | undefined, draft: string, draftMentions = NO_MENTIONS): HumanChatDraftSnapshot {
  const observed = useSyncExternalStore(source?.subscribe ?? noSubscription, source?.getSnapshot ?? noSnapshot);
  return observed ?? { draft, draftMentions };
}

/** A room's draft buttons need only emptiness, not a subscription of the project tree to every character. */
export function useHumanChatDraftEmpty(source: HumanChatDraftSource | undefined): boolean {
  return useSyncExternalStore(source?.subscribe ?? noSubscription,
    source === undefined ? () => true : () => source.getSnapshot().draft.trim().length === 0);
}
