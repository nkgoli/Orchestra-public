/** Compile the bounded project repository index shared by consultant baselines. Omitted bodies remain in their source records. */
import { createHash } from "node:crypto";
import type { ManagerProjectRepositoryContext } from "../../ports/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";

// ADR-327: the candidates listed (32) and the index size (16 KiB) are the human's repositoryCandidates and repositoryIndexKib.


/** A bounded discovery index, never a selection of work or a replacement for canonical retrieval. */
export function compileProjectRepositoryWorkingIndex(source: ManagerProjectRepositoryContext,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): ManagerProjectRepositoryContext {
  const totalCandidates = source.candidateIndex?.totalCandidates ?? source.candidates.length;
  const sourceHash = source.candidateIndex?.sourceHash ??
    `sha256:${createHash("sha256").update(JSON.stringify(source)).digest("hex")}`;
  const candidates = [...source.candidates].sort((left, right) => {
    const leftTime = left.sealedAt ?? "";
    const rightTime = right.sealedAt ?? "";
    return leftTime === rightTime
      ? left.candidateId < right.candidateId ? -1 : left.candidateId > right.candidateId ? 1 : 0
      : leftTime > rightTime ? -1 : 1;
  });
  const selected: ManagerProjectRepositoryContext["candidates"][number][] = [];

  const index = (): ManagerProjectRepositoryContext => ({
    ...source,
    candidates: structuredClone(selected),
    candidateIndex: {
      totalCandidates, omittedCandidates: totalCandidates - selected.length,
      order: "sealedAtDescendingThenCandidateId", fullSection: "projectRepository", sourceHash,
    },
  });
  const indexBytes = limitAmount(limits, "repositoryIndexKib");
  for (const candidate of candidates.slice(0, limits.value("repositoryCandidates"))) {
    selected.push(candidate);
    if (Buffer.byteLength(JSON.stringify(JSON.stringify(index())), "utf8") > indexBytes) {
      selected.pop();
      break;
    }
  }
  return index();
}
