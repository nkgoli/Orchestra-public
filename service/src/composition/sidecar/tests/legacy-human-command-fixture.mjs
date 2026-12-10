/** ADR-427: seed already-accepted messages/commands directly through their stored services, then exercise genuine HTTP receipt/replay.
 * New admission is tested separately. This helper never alters a route, parser, production method or real project data.
 */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { v5 as uuidv5 } from "uuid";
import { CollaborationService, ManagerHierarchyCommandJournalService } from "../../../../dist/application/index.js";
import { parseManagerTurnDecision } from "../../../../dist/infrastructure/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";

const digest = value => createHash("sha256").update(value).digest("hex");
const dependencies = events => ({ events, clock: { now: () => new Date().toISOString() }, eventIds: { nextId: () => randomUUID() }, digest });

/** Store the old accepted command, then let its actual authenticated HTTP retry deliver the saved receipt. */
export async function fetchLegacyHumanCommand(dataRoot, url, init) {
  const body = JSON.parse(init.body);
  const command = body.humanCommand;
  if (command !== undefined && !((command.kind === "question" || command.kind === "followup") && command.taskReference !== undefined)) {
    const events = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    try {
      const collaboration = new CollaborationService({ ...dependencies(events), sourceRefsResolve: async ({ sourceRefs }) => new Set(sourceRefs) });
      const channelId = decodeURIComponent(new URL(url).pathname.split("/").at(-2));
      await collaboration.postChannel({ channelId, expectedVersion: body.expectedVersion, content: body.content,
        idempotencyKey: body.idempotencyKey, humanCommand: command },
      { tenantId: "local", projectId: body.projectId, actorId: "local-user", actorKind: "human", correlationId: body.idempotencyKey, classification: ["internal"] });
    } finally { events.close(); }
  } else if (body.decision?.kind === "projectWork") {
    const events = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    try {
      const projectId = decodeURIComponent(new URL(url).pathname.split("/").at(-2));
      const commandId = "human-command:" + uuidv5(projectId + "\0" + body.idempotencyKey, uuidv5.URL);
      const decision = parseManagerTurnDecision(JSON.stringify(body.decision));
      const command = { commandKind: "humanProjectDecision", projectId, projectRevision: body.projectRevision,
        idempotencyKey: body.idempotencyKey, actorId: "local-user", decision, wireDecision: body.decision,
        ...(body.replyToMessageId === undefined ? {} : { replyToMessageId: body.replyToMessageId }) };
      await new ManagerHierarchyCommandJournalService(dependencies(events)).accept({ commandId, sourceMessageId: commandId,
        commandFingerprint: digest(JSON.stringify(command)), command },
      { tenantId: "local", projectId, actor: { kind: "user", id: "local-user" }, correlationId: commandId, classification: ["internal"] });
    } finally { events.close(); }
  }
  return fetch(url, init);
}
