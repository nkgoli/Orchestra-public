/** Resolve relevant providers from saved settings without starting MCPs or trusting server prose. */
import { isMcpComponentProvider, type CreativeKind, type McpComponentId, type McpConfiguration } from "../domain/index.js";
import type { ManagedWorkTaskContext } from "../ports/index.js";

/** Map a creative discipline to the matching Settings slot. */
export function creationComponent(kind: CreativeKind): McpComponentId {
  return kind === "3d" || kind === "art" || kind === "audio" || kind === "video" ? `${kind}-creation` : "studio-creation";
}

/** Rebuild hints on each owner turn. Only advertised local owners can use the live MCP bridge. */
export async function taskToolGuide(task: ManagedWorkTaskContext, load: () => Promise<McpConfiguration>,
  slots: readonly { readonly id: McpComponentId; readonly bundledId?: string }[], followup?: string) {
  const contract = task.executionContract ?? task.managerTask;
  if (contract?.action !== "work" || contract.artifactPolicy === "evidenceOnly" || contract.reviewTask ||
      task.executionContract?.remoteExecution || task.executionContract?.deliberation || task.executionContract?.research) return [];
  const relevant = new Set<McpComponentId>();
  if (contract.artifactPolicy === "projectOutput")
    for (const kind of task.creativeKinds ?? []) relevant.add(creationComponent(kind));
  const text = [task.outcomeRef, task.managerTask?.summary, ...(contract.acceptanceCriteria ?? []), ...(contract.evidenceRequirements ?? []),
    contract.humanDirection?.followup?.instructions, followup].join("\n");
  if (/\b(?:browser|web app|web page|website|responsive|playable|playtest|playwright|user interface|end.to.end|webgl|three\.js|html)\b/iu.test(text))
    relevant.add("browser-automation");
  if (/\b(?:devtools|lighthouse|network trace|performance trace|frame time)\b/iu.test(text)) relevant.add("browser-debugging");
  if (/\b(?:semgrep|static analysis|security scan)\b/iu.test(text)) relevant.add("code-scanning");
  if (/\b(?:serena|find references|go to definition|refactor|rename symbol)\b/iu.test(text)) relevant.add("code-navigation");
  if (!relevant.size) return [];
  // Settings may be briefly unavailable. Ordinary discovery remains authoritative.
  const settings = await load().catch(() => undefined);
  if (!settings) return [];
  return slots.filter(slot => relevant.has(slot.id)).map(({ id: component, bundledId }) => {
    const selected = settings.componentProviders?.[component];
    if (selected !== undefined) {
      const connection = settings.connections.find(entry => entry.id === selected);
      return connection && isMcpComponentProvider(connection)
        ? { component, provider: "selected" as const, connectionId: connection.id, revision: connection.revision }
        : { component, provider: "unavailable" as const };
    }
    return bundledId && settings.bundledServers?.some(entry => entry.id === bundledId && entry.enabled)
      ? { component, provider: "builtin" as const, connectionId: bundledId }
      : { component, provider: "unavailable" as const };
  });
}
