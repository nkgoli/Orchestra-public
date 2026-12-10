/** UI-105/159: Persist presentation coordinates and flush bounded chat scroll state on exit. */
import { useLayoutEffect, useRef } from "react";
import { sanitizeChatScrollPositions } from "./chat-scroll-position.js";
import type { WorkspacePresentationSnapshot } from "./workspace-presentation.js";

/** Supply current layout coordinates and a persistence callback; scroll positions are held separately until a render or exit flush. */
interface WorkspacePresentationOptions {
  readonly sidebarSnapshot: Pick<WorkspacePresentationSnapshot, "sidebarTab" | "expandedProjectDirectories" | "selectedProjectFile">;
  readonly screen: WorkspacePresentationSnapshot["screen"];
  readonly workspaceLaunched: boolean;
  readonly activeChannel: WorkspacePresentationSnapshot["activeChannel"];
  readonly showProvisional: boolean;
  readonly canvasWidth: number;
  readonly canvasCollapsed: boolean;
  readonly initialScrollPositions: WorkspacePresentationSnapshot["chatScrollPositions"];
  readonly onPresentationChange: ((snapshot: WorkspacePresentationSnapshot) => void) | undefined;
}

/** Retain the latest committed layout and publish it before page hide or unmount. */
export function useWorkspacePresentation({ sidebarSnapshot, screen, workspaceLaunched, activeChannel,
  showProvisional, canvasWidth, canvasCollapsed, initialScrollPositions, onPresentationChange,
}: WorkspacePresentationOptions) {
  const chatScrollPositions = useRef(new Map(Object.entries(
    sanitizeChatScrollPositions(initialScrollPositions),
  )));
  const lastPresentation = useRef<{
    snapshot: WorkspacePresentationSnapshot;
    publish: typeof onPresentationChange;
  } | undefined>(undefined);
  useLayoutEffect(() => {
    const snapshot: WorkspacePresentationSnapshot = {
      ...sidebarSnapshot,
      screen,
      workspaceLaunched,
      activeChannel,
      activeViewFilter: showProvisional ? "allActivity" : "committed",
      minimizedConversations: {},
      ...(chatScrollPositions.current.size === 0 ? {} : {
        chatScrollPositions: Object.fromEntries(chatScrollPositions.current),
      }),
      canvasWidth,
      canvasCollapsed,
    };
    lastPresentation.current = { snapshot, publish: onPresentationChange };
    onPresentationChange?.(snapshot);
  }, [
    sidebarSnapshot,
    activeChannel,
    canvasCollapsed,
    canvasWidth,
    onPresentationChange,
    screen,
    showProvisional,
    workspaceLaunched,
  ]);

  useLayoutEffect(() => {
    // Flush scroll positions saved since the last committed render.
    /** Flush the latest scroll map through the callback associated with the last committed layout snapshot. */
    const publish = () => {
      const last = lastPresentation.current;
      if (last === undefined) return;
      last.publish?.({ ...last.snapshot,
        ...(chatScrollPositions.current.size === 0 ? {} : {
          chatScrollPositions: Object.fromEntries(chatScrollPositions.current),
        }),
      });
    };
    // Navigation/unmount/page hide flush the bounded scroll ref.
    window.addEventListener("pagehide", publish);
    return () => {
      publish();
      window.removeEventListener("pagehide", publish);
    };
  }, []);

  return chatScrollPositions;
}
