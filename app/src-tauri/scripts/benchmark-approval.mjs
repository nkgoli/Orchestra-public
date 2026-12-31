/** Set the local tool policy for a newly created, isolated benchmark before its only brief. */
import { randomUUID } from "node:crypto";

/** Use normal versioned consent. A previous decision or a different project must abort the run. */
export async function prepareBenchmarkApproval(request, id, autoApprove = true) {
  if (!/^bench-[a-z][a-z0-9-]*-[a-f0-9]{8}$/u.test(id) || typeof autoApprove !== "boolean") {
    throw new Error("INVALID_BENCHMARK_APPROVAL");
  }
  const path = "/projects/" + id + "/tool-permissions";
  const { projectApproval } = await request(path + "?includeAutoApprovals=1");
  if (projectApproval?.version !== 0 || projectApproval.enabled !== false) {
    throw new Error("EXPECTED_FRESH_PROJECT_APPROVAL");
  }
  if (!autoApprove) return false;
  const grant = await request(path + "/project-approval", { enabled: true, expectedVersion: 0 }, { key: randomUUID() });
  if (grant?.version !== 1 || grant.enabled !== true) throw new Error("BENCHMARK_APPROVAL_REFUSED");
  return true;
}
