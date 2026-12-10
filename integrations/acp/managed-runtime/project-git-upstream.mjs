/** FR-GIT-001/004/006, PM-125: one explicit local-source admission; never fetch, merge or retry. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const REASON = /^[A-Z][A-Z0-9_]{0,127}$/u;
const RESPONSE_BYTE_LIMIT = 16 * 1_024;

/** ADR-327: wait thirty seconds longer than the service's Git timeout, which the person sets (90 seconds by default). */
function upstreamTimeoutMs() {
  try {
    const value = JSON.parse(process.env.ORCHESTRA_RUNTIME_LIMITS ?? "{}").gitUpstreamToolMs;
    return Number.isSafeInteger(value) && value >= 40_000 && value <= 1_830_000 ? value : 90_000;
  } catch { return 90_000; }
}

/** Validate and send one exact local-source admission command, refusing redirects and checking the bounded receipt against its requested fence. */
export async function refreshGitUpstream(input, options = {}) {
  const command = parseCommand(input);
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const response = await (options.fetchImpl ?? fetch)(new URL("/agent/v1/git-upstream/refresh", base), {
    method: "POST",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}`,
      "Content-Type": "application/json", "Idempotency-Key": command.refreshKey },
    body: JSON.stringify(command),
    signal: options.signal ?? AbortSignal.timeout(upstreamTimeoutMs()),
    redirect: "error",
  });
  const body = await boundedJson(response);
  if (!response.ok) throw new Error(typeof body?.code === "string" && REASON.test(body.code)
    ? body.code : `AGENT_BRIDGE_HTTP_${response.status}`);
  return parseReceipt(body, command);
}

/** Return the upstream admission receipt as MCP text or a stable failure code, without retries. */
export async function gitUpstreamRefreshToolResult(input, options = {}) {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await refreshGitUpstream(input, options)) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { isError: true, content: [{ type: "text", text: REASON.test(message)
      ? message : "PROJECT_GIT_UPSTREAM_REFRESH_FAILED" }] };
  }
}

/** Require precisely the repository generation, local ref, observed commit/version and explicit refresh identity. */
function parseCommand(value) {
  const code = "PROJECT_GIT_UPSTREAM_COMMAND_INVALID";
  keys(value, ["repositoryId", "repositoryGeneration", "sourceRef", "expectedSourceCommit", "expectedSourceVersion", "refreshKey"], code);
  if (!matches(value.repositoryId, REPOSITORY_ID) || !version(value.repositoryGeneration, 1) ||
    !sourceRef(value.sourceRef) || !matches(value.expectedSourceCommit, COMMIT) ||
    !version(value.expectedSourceVersion, 0) || !matches(value.refreshKey, ID)) throw new Error(code);
  return { repositoryId: value.repositoryId, repositoryGeneration: value.repositoryGeneration,
    sourceRef: value.sourceRef, expectedSourceCommit: value.expectedSourceCommit,
    expectedSourceVersion: value.expectedSourceVersion, refreshKey: value.refreshKey };
}

/** Require exact command identity, the next source version and a canonical timestamp in the admission receipt. */
function parseReceipt(value, command) {
  const code = "PROJECT_GIT_UPSTREAM_RECEIPT_INVALID";
  keys(value, ["receiptId", "projectId", "repositoryId", "repositoryGeneration", "sourceRef", "commitSha", "importedAt", "sourceVersion"], code);
  if (!matches(value.receiptId, ID) || !matches(value.projectId, ID) || !matches(value.repositoryId, REPOSITORY_ID) ||
    !version(value.repositoryGeneration, 1) || !sourceRef(value.sourceRef) || !matches(value.commitSha, COMMIT) ||
    !version(value.sourceVersion, 1) || typeof value.importedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value.importedAt) ||
    !Number.isFinite(Date.parse(value.importedAt)) || new Date(value.importedAt).toISOString() !== value.importedAt ||
    value.repositoryId !== command.repositoryId || value.repositoryGeneration !== command.repositoryGeneration ||
    value.sourceRef !== command.sourceRef || value.commitSha !== command.expectedSourceCommit ||
    value.sourceVersion !== command.expectedSourceVersion + 1) throw new Error(code);
  return value;
}

/** Read at most 16 KiB of response bytes, cancelling oversized streams before decoding JSON. */
async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("PROJECT_GIT_UPSTREAM_RESPONSE_INVALID");
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > RESPONSE_BYTE_LIMIT) {
        await reader.cancel();
        throw new Error("PROJECT_GIT_UPSTREAM_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("PROJECT_GIT_UPSTREAM_RESPONSE_INVALID"); }
}

/** Accept a bounded heads/remotes ref with no empty, traversal, hidden or lock-suffixed segments. */
function sourceRef(value) {
  return typeof value === "string" && value.length <= 256 &&
    /^refs\/(?:heads|remotes)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value) &&
    !value.includes("..") && value.split("/").every((part) =>
      part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}

/** Require a nonarray object containing exactly the expected own property names. */
function keys(value, names, code) {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).length !== names.length || names.some((name) => !Object.hasOwn(value, name))) throw new Error(code);
}

/** Accept safe integer versions at or above the operation’s required minimum. */
function version(value, minimum) { return Number.isSafeInteger(value) && value >= minimum; }

/** Apply a field’s fixed pattern only to string inputs. */
function matches(value, pattern) { return typeof value === "string" && pattern.test(value); }
