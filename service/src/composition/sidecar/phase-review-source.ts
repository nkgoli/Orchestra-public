/** UI-131: identify a web build from the current phase review without reading a checkout or guessing from HEAD. */
import { projectWorkPlan } from "../../application/index.js";
import {
  latestProjectPlan, projectJira, projectPlanReviews, projectPlanTaskDelivered,
  type CommittedDomainEvent, type ProjectJiraSource,
} from "../../domain/index.js";
import { gitCandidateResults } from "./project-git-changes.js";

const STATIC_ENTRIES = new Set(["index.html", "./index.html", "dist/index.html", "public/index.html", "build/index.html"]);

/** Only the exact delivered submission of a single Task under the open review can supply its static files. */
export function phaseReviewSource(events: readonly CommittedDomainEvent[], scope: {
  readonly tenantId: string;
  readonly projectId: string;
  readonly approvalId: string;
  readonly now: string;
  readonly sources: readonly ProjectJiraSource[];
}): { workItemId: string; candidateId: string; commitSha: string; entryPoint: string } | undefined {
  const { tenantId, projectId, approvalId, now } = scope;
  const scoped = events.filter(event => event.tenantId === tenantId && event.projectFeed?.projectId === projectId);
  const plan = latestProjectPlan(scoped, projectId);
  if (plan === undefined || plan.tenantId !== tenantId) return undefined;
  const reviews = projectPlanReviews(plan).filter(review => review.approvalId === approvalId);
  const review = reviews[0];
  if (reviews.length !== 1 || !review || !(Date.parse(review.submittedAt) <= Date.parse(now))) return undefined;
  const entries = new Set(review.artifacts.filter(path => STATIC_ENTRIES.has(path)).map(path => path === "./index.html" ? "index.html" : path));
  const [entryPoint] = entries;
  if (entries.size !== 1 || entryPoint === undefined) return undefined;

  // Use the same phase membership as Work, including moved plan tasks and their latest round.
  const sources = scope.sources.filter(({ state }) => state.tenantId === tenantId && state.projectId === projectId);
  const jira = projectJira(sources, { asOfPosition: scoped.at(-1)?.projectFeed?.position ?? "0", asOf: now });
  const phase = projectWorkPlan(plan, jira)?.phases.find(item => item.id === review.stageId);
  if (phase?.status !== "inReview") return undefined;
  const ids = new Set(phase.nodes.map(node => node.workItemId));
  const workItemIds = new Set(jira.items.filter(item => ids.has(item.id) && projectPlanTaskDelivered(item)).map(item => item.id));

  // A seal alone is insufficient. A retry can leave older seals on the same Task, and an undo can
  // retire the submitted result even after the review was filed. Never fall back to an older attempt.
  const results = gitCandidateResults(scoped, { tenantId, projectId, workItemIds, excludeReverted: true });
  const submissions = sources.flatMap(({ state }) => {
    const submission = state.submissions.at(-1);
    if (!workItemIds.has(state.id) || !submission) return [];
    const refs = submission.artifactRefs.filter(ref => ref.startsWith("artifact:git-candidate:"));
    return refs.length ? [{ state, submission, refs }] : [];
  });
  const source = submissions[0];
  if (submissions.length !== 1 || !source || source.refs.length !== 1) return undefined;
  const { state, submission, refs } = source;
  const candidate = results.find(result => result.workItemId === state.id && refs[0] === "artifact:git-candidate:" + result.candidateId);
  const resolvedAt = state.resolutions.at(-1)?.resolvedAt ?? submission.submittedAt;
  if (!candidate || !(Date.parse(candidate.sealedAt) <= Date.parse(submission.submittedAt) &&
    Date.parse(submission.submittedAt) <= Date.parse(resolvedAt) && Date.parse(resolvedAt) <= Date.parse(review.submittedAt))) return undefined;
  // gitCandidateResults validates the seal's actor and attempt against the bound repository.
  const seal = scoped.find(event => event.schema === "orchestra.projectGit.candidateSealed.v1" &&
    event.aggregate.type === "project_git_candidate" && event.aggregate.id === candidate.candidateId && event.aggregate.sequence === 1);
  if (!seal || !seal.actor.agentAttemptId || seal.actor.agentAttemptId !== submission.submittedBy.agentAttemptId ||
      seal.actor.id !== submission.submittedBy.id || !(Date.parse(seal.recordedAt) <= Date.parse(review.submittedAt))) return undefined;
  return { workItemId: state.id, candidateId: candidate.candidateId, commitSha: candidate.commitSha, entryPoint };
}
