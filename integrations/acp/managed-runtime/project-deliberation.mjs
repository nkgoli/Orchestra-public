/** Publish immutable deliberation contributions and read bounded room updates without spawning or waking peers. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

import { createHash } from "node:crypto";

/** Make one authenticated deliberation bridge request with the configured MCP deadline or caller cancellation. */
async function bridgeRequest(path, body, options = {}) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const response = await (options.fetchImpl ?? fetch)(new URL(path, base), {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
  });
  if (!response.ok) throw new Error(await responseFailure(response));
  return await response.json();
}

/** Publish one immutable contribution in the exact Manager-authorized session. */
export async function contributeToProjectDeliberation(input, options = {}) {
  const command = {
    sessionId: input.sessionId,
    sequence: input.sequence,
    kind: input.kind,
    content: input.content,
    ...(input.inReplyTo === undefined ? {} : { inReplyTo: input.inReplyTo }),
    ...(input.sources === undefined ? {} : { sources: input.sources }),
    ...(input.citedContributions === undefined ? {} : { citedContributions: input.citedContributions }),
  };
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL ?? "";
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN ?? "";
  const idempotencyKey = `deliberation-${createHash("sha256")
    .update(`${base}\u0000${token}\u0000${canonicalJson(command)}`, "utf8")
    .digest("hex").slice(0, 40)}`;
  return await bridgeRequest(
    "/agent/v1/deliberation/contributions",
    { ...command, idempotencyKey },
    options,
  );
}

/** Pull the current bounded shared timeline without waking another runtime. */
export async function readProjectDeliberation(input, options = {}) {
  const pause = options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + 30_000;
  let latest;
  // A bounded read wait, not a peer wake or another agent turn. Every read still
  // revalidates the live Task fence, and the server projects the absolute deadline.
  for (let reads = 0; ; reads++) {
    if (latest && now() >= deadline) return latest;
    const timeout = input.waitForPeer === true
      ? AbortSignal.timeout(Math.max(1, deadline - now())) : undefined;
    let result;
    try {
      result = await bridgeRequest("/agent/v1/deliberation/read", { sessionId: input.sessionId }, {
        ...options,
        ...(timeout === undefined ? {} : {
          signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        }),
      });
    } catch (error) {
      if (latest && timeout?.aborted && !options.signal?.aborted) return latest;
      throw error;
    }
    latest = result;
    const room = result.chatroom;
    const observed = input.seenContributions ?? [];
    const newPeer = result.contributions.some((entry) => entry.writtenBy !== room?.agentId &&
      !observed.some((ref) => ref.recordId === entry.recordId && ref.version === entry.version));
    if (input.waitForPeer !== true || !room || room.expired || reads >= 15 || now() >= deadline ||
      (input.waitForSummary === true ? room.summaryReady === true : newPeer)) return result;
    await pause(Math.min(2_000, Math.max(0, deadline - now())));
  }
}

/** Return a contribution or room-read receipt as MCP text, limiting failures to stable codes. */
export async function projectDeliberationToolResult(operation, input) {
  try {
    const result = operation === "contribute"
      ? await contributeToProjectDeliberation(input)
      : await readProjectDeliberation(input);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: stableReasonCode(error) }],
    };
  }
}

/** Sort object keys for contribution identity while preserving array order and omitting undefined object fields. */
function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === undefined) {
    throw new Error("AGENT_DELIBERATION_COMMAND_INVALID");
  }
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** Read a compact service rejection code or fall back to the bridge HTTP status. */
async function responseFailure(response) {
  try {
    const payload = await response.json();
    if (typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)) {
      return payload.code;
    }
  } catch {
    // Stable HTTP status remains sufficient.
  }
  return `AGENT_BRIDGE_HTTP_${response.status}`;
}

/** Retain a bounded typed error and replace unstructured failure messages with the deliberation fallback. */
function stableReasonCode(error) {
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(message)
    ? message
    : "AGENT_DELIBERATION_FAILED";
}
