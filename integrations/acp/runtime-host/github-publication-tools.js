/** Declare exact GitHub publication, reconciliation and retry commands for sealed revisions. Discovery describes grants; the attempt bridge enforces them when called. */
const identifier = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$",
};
const oid = { type: "string", pattern: "^(?:[a-f0-9]{40}|[a-f0-9]{64})$" };
const command = {
  type: "object",
  additionalProperties: false,
  required: [
    "operationId",
    "expectedConnectionVersion",
    "repositoryId",
    "repositoryGeneration",
    "source",
    "branch",
    "expectedRemoteCommit",
  ],
  properties: {
    operationId: identifier,
    expectedConnectionVersion: { type: "integer", minimum: 1 },
    repositoryId: identifier,
    repositoryGeneration: { type: "integer", minimum: 1 },
    source: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "candidateId", "commitSha"],
          properties: {
            kind: { const: "candidate" },
            candidateId: identifier,
            commitSha: oid,
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "commitSha"],
          properties: { kind: { const: "integrated" }, commitSha: oid },
        },
      ],
    },
    branch: { type: "string", minLength: 1, maxLength: 200 },
    expectedRemoteCommit: { anyOf: [oid, { type: "null" }] },
  },
};
const recovery = {
  type: "object",
  additionalProperties: false,
  required: ["command", "expectedJournalVersion", "idempotencyKey"],
  properties: {
    command,
    expectedJournalVersion: { type: "integer", minimum: 1 },
    idempotencyKey: identifier,
  },
};
export const githubConnectionTool = {
  name: "orchestra_github_connection",
  description:
    "Read this project's current GitHub owner/repository, connection version and exact Task operation grants. No credential is returned. Use these coordinates; never infer repository targets or authorization.",
  inputSchema: { type: "object", additionalProperties: false, properties: {} },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
};
export const githubPublicationTools = [
  {
    name: "orchestra_publish_revision",
    description:
      "Publish an existing sealed candidate or integrated Git revision to one explicitly named non-default GitHub branch, with an exact expected remote commit (null means expected absent). Requires explicit Task repositoryPublish grant. Preserves existing history; never uploads files or synthesizes commits. Unknown/reconciliationRequired is not success and forbids blind retry; actualRemoteCommit is not a current confirmed observation in those states.",
    inputSchema: command,
  },
  {
    name: "orchestra_reconcile_publication",
    description:
      "Observe remote state for the exact immutable publication command and journal version after an unknown result. Does not push. Requires repositoryPublish Task grant. Unknown/reconciliationRequired is not a current confirmed remote observation; keep the same command and do not infer success.",
    inputSchema: recovery,
  },
  {
    name: "orchestra_retry_publication",
    description:
      "Explicitly retry only the exact same Task-attempt publication after reconciliation returned notApplied, naming its latest journal version. No automatic retry or changed operation ID bypass is allowed. Requires repositoryPublish grant and exact remote compare-and-swap.",
    inputSchema: recovery,
  },
].map((tool) => ({
  ...tool,
  annotations: {
    readOnlyHint: tool.name === "orchestra_reconcile_publication",
    destructiveHint: false,
    openWorldHint: true,
  },
}));

/** Map an admitted publication tool name to its exact bridge route and retain the supplied operation or retry identity. */
export function githubPublicationRequest(name, input) {
  if (name === "orchestra_publish_revision")
    return {
      path: "/agent/v1/github/publications",
      body: input,
      key: input.operationId,
    };
  const operation =
    name === "orchestra_reconcile_publication"
      ? "reconcile"
      : name === "orchestra_retry_publication"
        ? "retry"
        : undefined;
  if (
    !operation ||
    typeof input?.command?.operationId !== "string" ||
    !new RegExp(identifier.pattern).test(input.command.operationId)
  )
    throw new Error("GITHUB_PUBLICATION_REQUEST_INVALID");
  return {
    path: `/agent/v1/github/publications/${encodeURIComponent(input.command.operationId)}/${operation}`,
    body: input,
    key: input.idempotencyKey,
  };
}
