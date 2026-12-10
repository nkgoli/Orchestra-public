/** Define restorable workspace coordinates and sanitize sidebar cache entries. This snapshot neither caches file contents nor authorizes project execution. */
import type { ChannelSelection } from "./FactoryWorkspaceShared.js";
import type { ChatScrollPosition } from "./chat-scroll-position.js";
import { projectRelativePath, sanitizeExpandedProjectDirectories } from "../core/project-workspace-files.js";

/** Presentation-only project resume state; no project activation authority. */
export interface WorkspacePresentationSnapshot {
  readonly sidebarTab?: "chat" | "code";
  readonly expandedProjectDirectories?: readonly string[];
  readonly selectedProjectFile?: string;
  readonly screen: "setup" | "workspace";
  readonly workspaceLaunched?: boolean;
  readonly activeChannel: ChannelSelection;
  readonly activeViewFilter?: "committed" | "allActivity";
  readonly minimizedConversations?: Readonly<Record<string, number>>;
  readonly chatScrollPositions?: Readonly<Record<string, ChatScrollPosition>>;
  readonly canvasWidth?: number;
  readonly canvasCollapsed?: boolean;
}

/** Small restorable coordinates only: never cache directory payloads or file bodies. */
export function sidebarPresentation(value: Record<string, unknown>): Pick<WorkspacePresentationSnapshot,
  "sidebarTab" | "expandedProjectDirectories" | "selectedProjectFile"> {
  const sidebarTab = value["sidebarTab"];
  let selectedProjectFile: string | undefined;
  try { selectedProjectFile = projectRelativePath(value["selectedProjectFile"]); } catch { /* Ignore invalid cache coordinates. */ }
  let remainingPathCharacters = 1_024;
  const expandedProjectDirectories = sanitizeExpandedProjectDirectories(
    Array.isArray(value["expandedProjectDirectories"]) ? value["expandedProjectDirectories"] : undefined,
  ).filter((path) => {
    remainingPathCharacters -= path.length;
    return remainingPathCharacters >= 0;
  });
  return {
    ...(sidebarTab === "chat" || sidebarTab === "code" ? { sidebarTab } : {}),
    ...(expandedProjectDirectories.length === 0 ? {} : { expandedProjectDirectories }),
    ...(selectedProjectFile === undefined ? {} : { selectedProjectFile }),
  };
}
