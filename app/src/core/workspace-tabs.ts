/** Define central-pane tab identity and bounded navigation state. File tabs retain exact output or repository revisions so reopening cannot silently change their source. */
import type { CanvasViewKind } from "./canvas.js";
import { type SubmittedOutputReference } from "./project-output.js";
import { validateSubmittedOutputReference } from "@orchestra/schemas/wire/records";
import { projectRelativePath, projectWorkspaceRevision, type ProjectWorkspaceFileLocation } from "./project-workspace-files.js";
import { gitChangePath, type GitChangeReference, type GitCommitHistoryEntry } from "./project-git-changes.js";
import { validateGitChangeReferences } from "@orchestra/schemas/wire/records";

export interface ProjectArtifactCitation {
  readonly id: string;
  readonly path?: string;
}

export type LinkedDocumentTarget = ({ readonly kind: "artifact" } & ProjectArtifactCitation)
  | { readonly kind: "savedFile"; readonly reference: string };

export type WorkspaceTab =
  | {
      readonly id: string;
      readonly kind: "search";
      readonly title: string;
    }
  | {
      readonly id: string;
      readonly kind: "file";
      readonly title: string;
      readonly relativePath: string;
      readonly agentAttemptId?: string;
      readonly source?: "output";
      readonly output?: SubmittedOutputReference;
      readonly workspaceRevision?: never;
    }
  | {
      readonly id: string;
      readonly kind: "file";
      readonly title: string;
      readonly relativePath: string;
      readonly source: "projectWorkspace";
      readonly workspaceRevision: string;
      readonly location?: ProjectWorkspaceFileLocation;
      readonly agentAttemptId?: never;
    }
  | {
      readonly id: string;
      readonly kind: "diff" | "evidence";
      readonly title: string;
      readonly coordinate: string;
      readonly source?: never;
    }
  | {
      readonly id: string;
      readonly kind: "diff";
      readonly source: "projectGit";
      readonly title: string;
      readonly candidateId: string;
      readonly baseCommit: string;
      readonly commitSha: string;
      readonly path?: string;
    }
  | {
      readonly id: string;
      readonly kind: "historyDiff";
      readonly title: string;
      readonly revision: string;
      readonly entry: GitCommitHistoryEntry;
      readonly path?: string;
    }
  | {
      readonly id: string;
      readonly kind: "preview";
      readonly title: string;
    }
  | {
      readonly id: string;
      readonly kind: "browser";
      readonly title: string;
      readonly url?: string;
    }
  | {
      readonly id: string;
      readonly kind: "canvas";
      readonly title: string;
      readonly viewKind: CanvasViewKind;
    }
  | {
      readonly id: string;
      readonly kind: "work" | "memory" | "usage";
      readonly title: string;
    }
  | {
      readonly id: string;
      readonly kind: "workItem";
      readonly title: string;
      readonly workItemId: string;
    }
  | {
      readonly id: string;
      readonly kind: "memoryRecord";
      readonly title: string;
      readonly recordId: string;
    }
  | {
      readonly id: string;
      readonly kind: "document";
      readonly title: string;
      readonly target: LinkedDocumentTarget;
    };

/** One contextual tab for each distinct project-local citation. */
export function linkedDocumentTab(target: LinkedDocumentTarget): WorkspaceTab {
  const reference = target.kind === "savedFile" ? target.reference : target.path;
  const coordinate = target.kind === "savedFile" ? [target.kind, target.reference] : [target.kind, target.id, target.path];
  return { id: `document:${JSON.stringify(coordinate)}`, kind: "document",
    title: reference?.split("/").at(-1) ?? "Artifact", target };
}

export const DELIVERY_PREVIEW_TAB: WorkspaceTab = {
  id: "preview:delivery",
  kind: "preview",
  title: "Preview",
};

export const WORK_HIERARCHY_TAB: WorkspaceTab = {
  id: "work:hierarchy",
  kind: "work",
  title: "Work",
};

export const MEMORY_INSPECTOR_TAB: WorkspaceTab = {
  id: "memory:inspector",
  kind: "memory",
  title: "Memory",
};

/** REQ-1/FR-COST-003: one stable usage dashboard tab reachable from the top toolbar. */
export const USAGE_DASHBOARD_TAB: WorkspaceTab = {
  id: "usage:dashboard",
  kind: "usage",
  title: "Usage",
};

/** UI-159/160: Code search is a single, stable central-pane tab. */
export const PROJECT_CODE_SEARCH_TAB: WorkspaceTab = {
  id: "project-code:search",
  kind: "search",
  title: "Search",
};

export interface OutputFileContent {
  readonly relativePath: string;
  readonly content: string;
  readonly mediaType: string;
  readonly language: string;
  readonly byteLength: number;
  readonly truncated: boolean;
}

export interface OutputFileClientPort {
  read(
    projectId: string,
    relativePath: string,
    signal?: AbortSignal,
    agentAttemptId?: string,
    output?: SubmittedOutputReference,
  ): Promise<OutputFileContent | OutputMediaContent>;
}

export interface OutputMediaContent {
  readonly kind: "media";
  readonly relativePath: string;
  readonly mediaType: "image/png" | "image/jpeg" | "image/gif" | "application/pdf" | "video/mp4" | "model/stl";
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly byteLength: number;
  readonly truncated: false;
}

/**
 * UI-133/UI-159: one detail tab per opened Work item. The id is derived from the
 * item id so re-opening the same item focuses its existing tab instead of
 * stacking a duplicate, matching fileTab and browserTab.
 */
export function workItemTab(workItemId: string, key: string, title?: string): WorkspaceTab {
  return {
    id: `work-item:${workItemId}`,
    kind: "workItem",
    // A Task's tab reads as its title; the key remains when no title is known.
    title: title === undefined || title.trim() === "" ? key : title,
    workItemId,
  };
}

/**
 * MEM-110/111: one detail tab per opened memory record. The id deliberately omits
 * the record version. A curation verb bumps that version, so a version-keyed tab
 * would orphan itself the moment it was used; keying on the record alone lets the
 * detail re-read the current version out of the live projection instead.
 */
export function memoryRecordTab(recordId: string, title: string): WorkspaceTab {
  return {
    id: `memory-record:${recordId}`,
    kind: "memoryRecord",
    title,
    recordId,
  };
}

/** Bind a file tab to either an immutable submitted output or an attempt; reject mixed coordinates. */
export function fileTab(path: string, agentAttemptId?: string, output?: SubmittedOutputReference): WorkspaceTab {
  const relativePath = outputRelativePath(path);
  if (output !== undefined) {
    validateSubmittedOutputReference(output);
    if (agentAttemptId !== undefined) throw new Error("PROJECT_OUTPUT_REFERENCE_INVALID");
  }
  return {
    id: output !== undefined ? `output-file:${JSON.stringify([output.workItemId, output.submissionId, output.outputRevision, relativePath])}` : agentAttemptId === undefined
      ? `file:${relativePath.toLocaleLowerCase()}`
      : `file:${agentAttemptId}:${relativePath.toLocaleLowerCase()}`,
    kind: "file",
    title: relativePath.split("/").at(-1) ?? relativePath,
    relativePath,
    ...(agentAttemptId === undefined ? {} : { agentAttemptId }),
    ...(output === undefined ? {} : { output: { ...output } }),
  };
}

/** Validate a repository path, revision and optional location before constructing a revision-specific tab. */
export function projectWorkspaceFileTab(path: string, revision: string, location?: ProjectWorkspaceFileLocation): WorkspaceTab {
  const relativePath = projectRelativePath(path);
  const workspaceRevision = projectWorkspaceRevision(revision);
  if (location !== undefined && (!Number.isSafeInteger(location.line) || location.line < 1 || location.line > 1_000_000 ||
      !Number.isSafeInteger(location.column) || location.column < 1 || location.column > 1_000_000)) {
    throw new Error("PROJECT_WORKSPACE_LOCATION_INVALID");
  }
  return {
    // ADR-387: a current-file tab names the file, so saves and other files changing never orphan its editor;
    // its folder revision stays a read hint. A Git snapshot keeps its exact immutable coordinate.
    id: `project-file:${JSON.stringify([workspaceRevision.startsWith("folder:") ? "folder" : workspaceRevision, relativePath])}`,
    kind: "file",
    source: "projectWorkspace",
    title: relativePath.split("/").at(-1)!,
    relativePath,
    workspaceRevision,
    ...(location === undefined ? {} : { location: { ...location } }),
  };
}

/** Key a diff by candidate and exact base/head commits, optionally narrowing it to one validated file. */
export function gitChangesTab(change: GitChangeReference, path?: string): WorkspaceTab {
  validateGitChangeReferences([change]);
  if (path !== undefined) gitChangePath(path);
  return {
    id: `git-diff:${JSON.stringify([change.candidateId, change.baseCommit, change.commitSha, path ?? null])}`,
    kind: "diff", source: "projectGit", title: path === undefined ? `Changes ${change.commitSha.slice(0, 8)}` : `Diff: ${path.split("/").at(-1)}`,
    candidateId: change.candidateId, baseCommit: change.baseCommit, commitSha: change.commitSha,
    ...(path === undefined ? {} : { path }),
  };
}

/** Accept credential-free HTTPS URLs and ignore fragments when deduplicating browser tabs. */
export function browserTab(href: string): WorkspaceTab {
  const url = new URL(href);
  if (
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new Error("WORKSPACE_BROWSER_URL_INVALID");
  }
  url.hash = "";
  return {
    id: `browser:${url.href}`,
    kind: "browser",
    title: url.hostname,
    url: url.href,
  };
}

/** UI-159/161: a blank presentation tab has no remote destination or native page. */
export function newBrowserTab(ordinal: number): WorkspaceTab {
  return { id: `browser:new:${ordinal}`, kind: "browser", title: "New tab" };
}

/** Reuse one tab per canvas view kind with its corresponding display title. */
export function canvasTab(viewKind: CanvasViewKind): WorkspaceTab {
  return {
    id: `canvas:${viewKind}`,
    kind: "canvas",
    title: viewKind === "vision" ? "Vision" : viewKind === "blueprint" ? "Blueprint" : "Project view",
    viewKind,
  };
}

/** Translate supported managed-output paths into bounded relative references, rejecting rooted paths and traversal. */
export function outputRelativePath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+/gu, "/");
  const lower = normalized.toLocaleLowerCase();
  const sealed = /(?:^|\/)project-output\/revisions\/[a-f0-9]{64}\/(.+)$/u.exec(normalized);
  const managedOutputMarker = "project-output/current/";
  const managedOutputBoundary = lower.lastIndexOf(`/${managedOutputMarker}`);
  const legacyOutputBoundary = lower.lastIndexOf("/output/");
  const relative = sealed !== null ? sealed[1]! : managedOutputBoundary >= 0
    ? normalized.slice(managedOutputBoundary + managedOutputMarker.length + 1)
    : lower.startsWith(managedOutputMarker)
      ? normalized.slice(managedOutputMarker.length)
      : legacyOutputBoundary >= 0
        ? normalized.slice(legacyOutputBoundary + "/output/".length)
        : normalized;
  if (
    relative.length === 0 ||
    relative.length > 1_024 ||
    relative.startsWith("/") ||
    /^[A-Za-z]:/u.test(relative) ||
    relative.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("WORKSPACE_FILE_REFERENCE_INVALID");
  }
  return relative;
}

/**
 * Focus an existing identity, refresh its metadata if changed, or append within the 24-tab limit. ADR-387: the limit closes
 * the oldest tab that is not retained, so a tab holding unsaved edits is never dropped.
 */
export function focusOrAppendTab(
  tabs: readonly WorkspaceTab[],
  next: WorkspaceTab,
  retained: (tab: WorkspaceTab) => boolean = () => false,
): { readonly tabs: readonly WorkspaceTab[]; readonly activeTabId: string } {
  const existing = tabs.find(({ id }) => id === next.id);
  if (existing !== undefined) {
    // ADR-387: a location is a fresh request to go there, even to the place it last went.
    const unchanged = JSON.stringify(existing) === JSON.stringify(next) && !("location" in next && next.location !== undefined);
    return { tabs: unchanged ? tabs : tabs.map((tab) => tab.id === next.id ? next : tab), activeTabId: next.id };
  }
  const appended = [...tabs, next];
  while (appended.length > 24) {
    const oldest = appended.findIndex((tab) => tab !== next && !retained(tab));
    if (oldest < 0) break;
    appended.splice(oldest, 1);
  }
  return { tabs: appended, activeTabId: next.id };
}

/** Preserve the active tab unless it closes; then focus the next tab or the final remaining neighbor. */
export function closeWorkspaceTab(
  tabs: readonly WorkspaceTab[],
  activeTabId: string | undefined,
  closingId: string,
): { readonly tabs: readonly WorkspaceTab[]; readonly activeTabId?: string } {
  const index = tabs.findIndex(({ id }) => id === closingId);
  if (index < 0) return { tabs, ...(activeTabId === undefined ? {} : { activeTabId }) };
  const remaining = tabs.filter(({ id }) => id !== closingId);
  if (activeTabId !== closingId) {
    return {
      tabs: remaining,
      ...(activeTabId === undefined ? {} : { activeTabId }),
    };
  }
  const replacement = remaining[Math.min(index, remaining.length - 1)];
  return {
    tabs: remaining,
    ...(replacement === undefined ? {} : { activeTabId: replacement.id }),
  };
}
