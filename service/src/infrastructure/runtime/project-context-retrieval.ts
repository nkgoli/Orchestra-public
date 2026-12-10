/** Expose canonical project-context sections as stable retrieval fragments. Presentation-only clock labels are removed so routine projection refreshes do not churn source content. */
import { canonicalize, type CanonicalValue, type JsonObject } from "../../domain/index.js";
import type { ManagerProjectContext } from "../../ports/index.js";
import { managerVisibleTurnFailures } from "../../application/index.js";

export const PROJECT_CONTEXT_FRAGMENT_CHARACTERS = 4_000;

/** Read-only projection documents, not new aggregates. Derived wall-clock labels are excluded. */
export function projectContextSections(source: ManagerProjectContext): Readonly<Record<string, CanonicalValue>> {
  const { asOfPosition: _position, ...jira } = source.jira;
  const chatrooms = source.chatrooms?.map((room) => ({ ...room,
    rounds: Array.isArray(room["rounds"]) ? room["rounds"].map((round) => {
      const { statusLabel: _label, ...stable } = round as JsonObject;
      return stable;
    }) : [],
  })) ?? [];
  const technical = source.technicalCollaboration;
  const sections = {
    ...(source.projectRepository === undefined ? {} : { projectRepository: source.projectRepository }),
    jira: { ...jira, items: jira.items.map((item) => ({ ...item,
      ...(item.overlay === undefined ? {} : { overlay: {
        kind: item.overlay.kind, reason: item.overlay.reason, startedAt: item.overlay.startedAt,
      } }),
    })) },
    projectPlans: source.projectPlans,
    requirementSets: source.requirementSets,
    planVersions: source.planVersions,
    consultations: source.consultations,
    materialUpdates: source.materialUpdates,
    commandReceipts: source.commandReceipts,
    consultantResponseFailures: source.consultantResponseFailures,
    managerTurnFailures: managerVisibleTurnFailures(source.managerTurnFailures),
    workActivationFailures: source.workActivationFailures ?? [],
    outputFiles: source.outputFiles,
    ...(source.projectOutputs === undefined ? {} : { projectOutputs: source.projectOutputs }),
    statusAnswers: source.statusAnswers ?? [],
    // Work claim keys/value refs are stable across corpus-search receipt writes.
    // The turn's root statusView retains the authoritative as-of boundary and
    // project capacity/budget claims; this is a directory, not a replacement view.
    statusClaims: (source.statusView?.claims ?? []).filter(({ key }) => !key.startsWith("project:"))
      .map(({ asOf: _asOf, ...claim }) => claim),
    chatrooms,
    technicalCollaboration: technical === undefined ? {} : { ...technical,
      items: Array.isArray(technical["items"]) ? technical["items"].map((item) => {
        const { statusLabel: _label, ...stable } = item as JsonObject;
        return stable;
      }) : [],
    },
  };
  return JSON.parse(JSON.stringify(sections)) as Record<string, CanonicalValue>;
}

/** Split canonical section JSON into indexed fragments while retaining its complete body for source identity. */
export function projectContextFragments(source: ManagerProjectContext) {
  return Object.entries(projectContextSections(source)).flatMap(([section, value]) => {
    const body = canonicalize(value);
    const partCount = Math.max(1, Math.ceil(body.length / PROJECT_CONTEXT_FRAGMENT_CHARACTERS));
    return Array.from({ length: partCount }, (_, part) => ({
      section, part, partCount, canonicalObjectId: `context:${section}:part:${part}`,
      completeBody: body,
      fragment: body.slice(part * PROJECT_CONTEXT_FRAGMENT_CHARACTERS, (part + 1) * PROJECT_CONTEXT_FRAGMENT_CHARACTERS),
    }));
  });
}
