/** Connects human memory-inspector commands to collaboration-owned preview and curation, with process-local presentation state. */
import type {
  CollaborationAuthority,
  CollaborationService,
} from "../../application/index.js";
import type { CurationVerb, JsonObject } from "../../domain/index.js";
import type { CockpitCommandPort } from "../../ports/index.js";

const CURATION_VERBS = new Set<CurationVerb>([
  "verify",
  "contradict",
  "supersede",
  "promote",
  "redact",
  "declassify",
  "tombstone",
  "restore",
]);

interface MemoryPresentationState {
  readonly preview?: JsonObject;
  readonly pendingActionHash?: string;
}

export interface CockpitMemoryCommandDependencies {
  readonly collaboration: Pick<
    CollaborationService,
    "previewCuration" | "curateMemory" | "readMemory"
  >;
  readonly authorize: (input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly projectId: string;
    readonly authorizationGeneration: string;
  }) => Promise<CollaborationAuthority | undefined>;
  readonly invalidate: (projectId: string) => void;
}

/**
 * ADR-044's cockpit adapter carries an exact human preview/commit pair to the memory
 * aggregate. It never chooses a verb, record, recovery, or fallback. Transient preview and
 * pending state are presentation facts only; durable memory remains collaboration-owned.
 */
export class CockpitMemoryCommandPort implements CockpitCommandPort {
  readonly #dependencies: CockpitMemoryCommandDependencies;
  readonly #presentations = new Map<string, MemoryPresentationState>();

  /** Inject memory authority checks and projection invalidation without taking ownership of durable records. */
  constructor(dependencies: CockpitMemoryCommandDependencies) {
    this.#dependencies = dependencies;
  }

  /** Overlay current preview/pending state while removing stale presentation fields from the supplied inspector. */
  decorate(projectId: string, projection: JsonObject): JsonObject {
    const inspector = projection["memoryInspector"];
    if (!isObject(inspector)) return projection;
    const presentation = this.#presentations.get(projectId);
    if (presentation === undefined) return projection;
    const {
      preview: _stalePreview,
      pendingActionHash: _stalePending,
      ...baseInspector
    } = inspector;
    return {
      ...projection,
      memoryInspector: {
        ...baseInspector,
        ...(presentation.preview === undefined ? {} : { preview: presentation.preview }),
        ...(presentation.pendingActionHash === undefined
          ? {}
          : { pendingActionHash: presentation.pendingActionHash }),
      },
    };
  }

  /** Authorize the human, bind previews to record versions, and submit the exact curation token to the aggregate. */
  async dispatch(
    request: Parameters<CockpitCommandPort["dispatch"]>[0],
  ): Promise<{ readonly commandId: string }> {
    const command = request.command;
    if (command.kind !== "memoryPreview" && command.kind !== "memoryCuration") {
      throw failure(410, "COCKPIT_COMMAND_NOT_AVAILABLE");
    }
    const authority = await this.#dependencies.authorize({
      tenantId: request.tenantId,
      subjectId: request.subjectId,
      projectId: command.projectId,
      authorizationGeneration: command.authorizationGeneration,
    });
    if (authority === undefined || authority.actorKind !== "human") {
      throw failure(404, "RESOURCE_NOT_FOUND");
    }
    const verb = curationVerb(command.verb);
    if (command.kind === "memoryPreview") {
      const preview = await this.#dependencies.collaboration.previewCuration(
        { recordId: command.recordId, verb },
        authority,
      );
      if (preview.atVersion !== command.expectedVersion) {
        throw failure(409, "MEMORY_VERSION_CHANGED");
      }
      if (!preview.permitted) {
        throw failure(409, "MEMORY_CURATION_NOT_PERMITTED");
      }
      this.#presentations.set(command.projectId, {
        preview: {
          recordId: preview.recordId,
          recordVersion: preview.atVersion,
          verb: preview.verb,
          actionHash: preview.previewToken,
          eventPosition: preview.eventPosition,
          policyVersion: preview.policyVersion,
          snapshotIds: preview.invalidation.snapshots,
          cacheKeys: preview.invalidation.caches,
          handoffIds: preview.invalidation.handoffs,
          nextTurnAgentIds: preview.invalidation.agents,
          extendsBeyondViewerAuthority: false,
        },
      });
      this.#dependencies.invalidate(command.projectId);
      return { commandId: command.idempotencyKey };
    }

    const prior = this.#presentations.get(command.projectId);
    const head = await this.#dependencies.collaboration.readMemory(
      command.recordId,
      authority,
    );
    if (head === undefined) throw failure(404, "RESOURCE_NOT_FOUND");
    // A changed head still reaches the aggregate, which owns durable replay and version-conflict decisions.
    if (
      head.version === command.expectedVersion &&
      !matchesPreview(prior?.preview, command)
    ) {
      throw failure(409, "MEMORY_PREVIEW_CHANGED");
    }
    this.#presentations.set(command.projectId, {
      ...(prior?.preview === undefined ? {} : { preview: prior.preview }),
      pendingActionHash: command.actionHash,
    });
    this.#dependencies.invalidate(command.projectId);
    try {
      await this.#dependencies.collaboration.curateMemory(
        {
          recordId: command.recordId,
          verb,
          expectedHeadVersion: command.expectedVersion,
          idempotencyKey: command.idempotencyKey,
          previewToken: command.actionHash,
        },
        authority,
      );
      this.#presentations.delete(command.projectId);
      this.#dependencies.invalidate(command.projectId);
      return { commandId: command.idempotencyKey };
    } catch (error) {
      this.#presentations.set(
        command.projectId,
        prior?.preview === undefined ? {} : { preview: prior.preview },
      );
      this.#dependencies.invalidate(command.projectId);
      throw error;
    }
  }
}

/** Match all displayed preview coordinates, including the policy and event position the human reviewed. */
function matchesPreview(
  preview: JsonObject | undefined,
  command: Extract<
    Parameters<CockpitCommandPort["dispatch"]>[0]["command"],
    { readonly kind: "memoryCuration" }
  >,
): boolean {
  return preview !== undefined &&
    preview["recordId"] === command.recordId &&
    preview["recordVersion"] === command.expectedVersion &&
    preview["verb"] === command.verb &&
    preview["actionHash"] === command.actionHash &&
    preview["eventPosition"] === command.eventPosition &&
    preview["policyVersion"] === command.policyVersion;
}

/** Reject verbs outside the supported curation vocabulary before calling collaboration services. */
function curationVerb(value: string): CurationVerb {
  if (!CURATION_VERBS.has(value as CurationVerb)) {
    throw failure(400, "MEMORY_CURATION_VERB_INVALID");
  }
  return value as CurationVerb;
}

/** Recognize a JSON record that can carry inspector fields, excluding arrays and null. */
function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Attach the HTTP status and stable reason code expected by the cockpit command route. */
function failure(statusCode: number, code: string): Error {
  return Object.assign(new Error(code), {
    statusCode,
    orchestraReasonCode: code,
  });
}
