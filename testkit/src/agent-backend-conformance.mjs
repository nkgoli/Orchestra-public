/** Reusable backend conformance checks exercise capabilities, bound events, completion, cancellation, and closed-session errors. */

import assert from "node:assert/strict";

/**
 * Reusable black-box contract suite. Adapter tests provide deterministic
 * completion and cancellation fixtures; the assertions contain no provider
 * or harness branches.
 */
export async function assertAgentBackendConformance(createFixture) {
  const completion = await createFixture("completion");
  const health = await completion.backend.health();
  assert.equal(health.status, "ready");
  assert.equal(typeof health.backendId, "string");

  const capabilities = await completion.backend.capabilities();
  const capability = capabilities.find(
    ({ capabilityId }) => capabilityId === completion.request.capabilityId,
  );
  assert.ok(capability, "requested capability must be discoverable");
  assert.equal(capability.backendId, health.backendId);

  const session = await completion.backend.start(completion.request);
  assert.equal(session.backendId, health.backendId);
  assert.equal(session.capabilityId, capability.capabilityId);
  assert.deepEqual(session.binding, completion.request.binding);
  assert.deepEqual(session.initialReceipt, completion.request.receipt);
  assert.equal(session.lifecycle, "active");

  if (capability.supports.resume) {
    const resumed = await completion.backend.resume(session.sessionId);
    assert.deepEqual(resumed, session);
  } else {
    await assertBackendError(
      completion.backend.resume(session.sessionId),
      "RESUME_UNSUPPORTED",
      "resume",
      false,
    );
  }

  await completion.readyToSend;
  if (capability.supports.send) {
    await completion.backend.send(session.sessionId, completion.input);
  }
  await completion.releaseCompletion?.();
  const terminal = await drain(completion.backend.events(session.sessionId));
  assert.deepEqual(
    terminal.map(({ type }) => type),
    expectedCompletionEvents(capability),
  );
  assertBound(
    terminal.slice(0, 1),
    session,
    completion.request.receipt,
    1,
  );
  assertBound(
    terminal.slice(1),
    session,
    capability.supports.send
      ? completion.input.receipt
      : completion.request.receipt,
    2,
  );
  const completed = terminal.at(-1);
  assert.equal(completed.type, "TaskCompleted");
  assert.equal(
    completed.result.manifestDigest,
    completion.request.manifest.manifestDigest,
  );
  assert.equal(
    completed.result.workspace.worktreePath,
    completion.request.manifest.workspace.worktreePath,
  );

  await completion.backend.close(session.sessionId);
  await assertBackendError(
    completion.backend.resume(session.sessionId),
    "SESSION_CLOSED",
    "resume",
    false,
  );

  const cancellation = await createFixture("cancellation");
  const cancelledSession = await cancellation.backend.start(
    cancellation.request,
  );
  await cancellation.readyToCancel;
  await cancellation.backend.cancel(cancelledSession.sessionId);
  await cancellation.releaseCancellation?.();
  const cancelled = await drain(
    cancellation.backend.events(cancelledSession.sessionId),
  );
  assert.deepEqual(cancelled.map(({ type }) => type), [
    "SessionStarted",
    "TaskFailed",
  ]);
  assert.equal(cancelled[1].code, "CANCELLED");
  assert.equal(cancelled[1].retryable, false);
  assertBound(cancelled, cancelledSession, cancellation.request.receipt, 1);
  await cancellation.backend.close(cancelledSession.sessionId);

  await assertBackendError(
    drain(cancellation.backend.events("missing-session")),
    "SESSION_NOT_FOUND",
    "events",
    false,
  );
}

/** Build the fixture event sequence from the backend's advertised optional observations. */
function expectedCompletionEvents(capability) {
  return [
    "SessionStarted",
    "MessageDelta",
    ...(capability.supports.toolEvents
      ? ["ToolStarted", "ToolCompleted"]
      : []),
    ...(capability.supports.approvals ? ["ApprovalRequested"] : []),
    ...(capability.supports.usage ? ["UsageReported"] : []),
    ...(capability.supports.artifacts ? ["ArtifactProduced"] : []),
    "TaskCompleted",
  ];
}

/** Require the typed backend error name, stable code, operation, and retryability. */
async function assertBackendError(promise, code, operation, retryable) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.name, "AgentBackendError");
    assert.equal(error?.code, code);
    assert.equal(error?.operation, operation);
    assert.equal(error?.retryable, retryable);
    return true;
  });
}

/** Check consecutive event sequencing and exact backend/session/binding/receipt coordinates. */
function assertBound(events, session, receipt, firstSequence) {
  events.forEach((event, index) => {
    assert.equal(event.schemaVersion, "orchestra.agent-backend.v1");
    assert.equal(event.backendId, session.backendId);
    assert.equal(event.sessionId, session.sessionId);
    assert.equal(event.sequence, firstSequence + index);
    assert.deepEqual(event.binding, session.binding);
    assert.deepEqual(event.receipt, receipt);
  });
}

/** Collect a finite backend event stream in delivery order. */
async function drain(iterable) {
  const events = [];
  for await (const event of iterable) events.push(event);
  return events;
}
