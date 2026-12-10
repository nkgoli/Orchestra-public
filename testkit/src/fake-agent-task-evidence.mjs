/** Agent evidence fixtures synthesize capture results without touching Git or running checks. */

import { snapshot } from "./script.mjs";

/** Deterministic Orchestra-side worktree/result capture for AgentBackend tests. */
export class FakeAgentTaskEvidenceCollector {
  calls = [];
  #results = [];

  /** Queue detached capture results for subsequent collection calls. */
  enqueue(...results) {
    this.#results.push(...snapshot(results));
  }

  /** Record capture input, consume a result or synthesize one, and append runtime artifacts absent from that result. */
  async collect(input) {
    this.calls.push(snapshot(input));
    const result = this.#results.shift() ?? resultForManifest(input.manifest);
    return snapshot({
      ...result,
      artifacts: [
        ...(result.artifacts ?? []),
        ...input.runtimeArtifacts.filter(
          ({ artifactRef }) =>
            !(result.artifacts ?? []).some(
              (artifact) => artifact.artifactRef === artifactRef,
            ),
        ),
      ],
    });
  }
}

/** Build passing evidence for each required check using symbolic commit/digest fixtures and caller overrides. */
export function resultForManifest(manifest, overrides = {}) {
  return {
    manifestId: manifest.manifestId,
    manifestDigest: manifest.manifestDigest,
    workspace: {
      worktreePath: manifest.workspace.worktreePath,
      branch: manifest.workspace.branch,
      baseSha: manifest.workspace.baseSha,
      initialHead: manifest.workspace.initialHead,
      headSha: "commit:result-head",
      ...(manifest.expectedEvidence.gitScope === "committedHead"
        ? { observation: "committedHead", statusPorcelainV2Digest: "not-observed" }
        : { statusPorcelainV2Digest: "sha256:clean-status" }),
    },
    commitSha: manifest.expectedEvidence.workspaceChange || manifest.expectedEvidence.gitScope === "committedHead"
      ? "commit:result-head"
      : null,
    patch: null,
    checks: manifest.requiredChecks.map(({ key }) => ({
      key,
      outcome: "passed",
      evidenceRefs: [`check:${key}:passed`],
    })),
    artifacts: [],
    ...snapshot(overrides),
  };
}

/** Build a deterministic bounded Task manifest with synthetic workspace coordinates and overridable fields. */
export function agentTaskManifest(overrides = {}) {
  return {
    schemaVersion: "orchestra.agent-task-manifest.v1",
    manifestId: "manifest-1",
    manifestDigest: "sha256:manifest-1",
    objective: "Complete the bounded Task.",
    acceptanceCriteria: ["The bounded result is reviewable."],
    contextReceiptId: "context-receipt-1",
    workspace: {
      repository: "C:\\repository",
      executionRoot: "C:\\execution",
      worktreePath: "C:\\worktrees\\attempt-1",
      attemptId: "attempt-1",
      fence: 1,
      branch: "agent/task-1/attempt-1",
      baseSha: "commit:base",
      initialHead: "commit:base",
      readPaths: ["**"],
      writePaths: ["src/**"],
    },
    allowedActions: ["workspace.read", "workspace.write", "process.execute"],
    requiredChecks: [{ key: "unit", command: "npm test" }],
    budgets: {
      wallClockMs: 900_000,
      maxOutputBytes: 1_000_000,
      maxArtifactBytes: 1_000_000,
    },
    expectedEvidence: { workspaceChange: true, artifactKinds: [] },
    ...snapshot(overrides),
  };
}
