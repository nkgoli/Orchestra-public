/** UI-157, FR-GIT-001: versioned human-authored records. They neither start work nor change Git receipts. */
import type { LibraryCollections, LibraryKind, LibraryView } from "@orchestra/schemas/wire";
import type { JsonObject } from "../domain/index.js";
import type { EventStorePort } from "../ports/index.js";

const TYPE = "project_library";
const SCHEMA = "orchestra.project-library.v1";
function refuse(code: string, statusCode: number): never {
  throw Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

export class ProjectLibrary {
  constructor(private readonly deps: { tenantId: string; events: EventStorePort; now(): string;
    createId(): string; digest(input: string): string;
    parseLibraryItems<K extends LibraryKind>(kind: K, value: unknown): LibraryCollections[K] }) {}

  private id(project: string, kind: LibraryKind): string {
    return this.deps.digest(JSON.stringify([this.deps.tenantId, project, kind]));
  }

  async read<K extends LibraryKind>(projectId: string, collection: K): Promise<LibraryView<K>> {
    const aggregateId = this.id(projectId, collection);
    const [latest] = await this.deps.events.loadAggregate({ tenantId: this.deps.tenantId, aggregateType: TYPE, aggregateId, limit: 1 });
    if (latest && (latest.schema !== SCHEMA || latest.aggregate.id !== aggregateId || latest.aggregate.type !== TYPE ||
        latest.actor.kind !== "human" || latest.tenantId !== this.deps.tenantId || latest.payload["collection"] !== collection ||
        latest.projectFeed?.projectId !== projectId)) refuse("PROJECT_LIBRARY_UNAVAILABLE", 409);
    return { projectId, collection, version: latest?.aggregate.sequence ?? 0,
      items: this.deps.parseLibraryItems(collection, latest ? latest.payload["items"] : []) };
  }

  async save<K extends LibraryKind>(projectId: string, collection: K, command: {
    expectedVersion: number; items: unknown; idempotencyKey: string; subjectId: string; correlationId: string;
  }): Promise<LibraryView<K>> {
    const { expectedVersion, subjectId } = command;
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER) {
      refuse("PROJECT_LIBRARY_INVALID", 400);
    }
    const items = (() => {
      try { return this.deps.parseLibraryItems(collection, command.items); }
      catch { return refuse("PROJECT_LIBRARY_INVALID", 400); }
    })();
    const aggregateId = this.id(projectId, collection);
    const result = await this.deps.events.append({
      expectedVersion, idempotencyKey: JSON.stringify([TYPE, aggregateId, command.idempotencyKey]),
      idempotencyFingerprint: this.deps.digest(JSON.stringify([aggregateId, subjectId, expectedVersion, items])),
      event: { id: this.deps.createId(), schema: SCHEMA, tenantId: this.deps.tenantId, aggregateType: TYPE, aggregateId,
        projectId, occurredAt: this.deps.now(), actor: { kind: "human", id: subjectId }, correlationId: command.correlationId,
        classification: ["internal"], payload: { collection, items } as unknown as JsonObject },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") refuse("PROJECT_LIBRARY_CHANGED", 409);
    return this.read(projectId, collection);
  }
}
