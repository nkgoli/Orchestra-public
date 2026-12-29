// Verifies the workflow owners that serialize turns, commands, activations, and replies.
import assert from 'node:assert/strict';
import { ManagerTurnOwner, HumanCommandOwner, ConsultantResponseOwner, ProviderSessionWaits, SubagentTurnSlots, TaskActivationOwner,
  isTransientManagerTurnFailure, managerTurnCorrectionsExhausted, managerTurnContinuationDelayMs, supersededManagerTurnFailures,
  turnAnswersHuman, managerTurnSessionKind, steeredInputBelongsToTurn } from '../../../dist/application/index.js';
import { assertContractCase } from '../../../../testkit/scenarios/contract-case.mjs';
import { ExecutionFailureError } from '../../../dist/ports/index.js';

/** Run the workflow-owner contracts against narrow injected fakes. */
export async function verifyContract() {
  await assertContractCase('P10MANAGERLATENCY-01/NFR-SUP-001: activation measures slot wait and context preparation separately', async () => {
    const project = { id: 'p', revision: 1, team: { manager: { id: 'lead' }, consultants: [{ id: 'worker' }] } };
    const timing = [];
    const base = Date.parse('2026-11-17T12:00:00Z');
    let elapsed = 0;
    const owner = new TaskActivationOwner({
      tenantId: 't', now: () => new Date(base + elapsed).toISOString(), digest: value => value,
      commands: { automatedWorkGroups: async () => [], activate: async (_activation, before) => { await before(); } },
      slots: { run: async (_project, _task, _lane, run) => { elapsed += 500; return { status: 'ran', value: await run() }; } },
      interruptedWorkItems: {}, managedTaskActivations: {}, managerAttention: {},
      managerJiraAuthority: () => ({}), managerAttentionAuthority: () => ({}),
      refreshTaskContext: async value => { elapsed += 30; return value; },
      project: async () => project, active: () => true,
      recordHumanCommandReceipt: async () => assert.fail('start must succeed'),
      queueManagerTurn: () => assert.fail('no Manager wakeup'), safeReasonCode: error => error.message,
      diagnostic: async event => { timing.push(event); throw new Error('diagnostic unavailable'); },
    });
    owner.queue({ project, sourceMessageId: 'request', activation: { dispatch: { targetAgentId: 'worker', workItemId: 'task' },
      taskContext: { scope: { journeyId: 'journey' }, assignmentGeneration: 2, workItemVersion: 1, workItemId: 'task' } } });
    await Promise.all(owner.pending());
    assert.deepEqual(timing.map(({ code, durationMs, assignmentGeneration, workItemId }) =>
      [code, durationMs, assignmentGeneration, workItemId]), [
      ['TASK_ACTIVATION_SLOT_ACQUIRED', 500, '2', 'task'],
      ['TASK_ACTIVATION_CONTEXT_PREPARED', 30, '2', 'task'],
    ]);
    assert.equal(timing[0].counters.queuedToSlotMs, 500);
  });
  await assertContractCase('FR-RUNTIME-008: one provider reset holds sibling starts without an activation retry or Manager alert', async () => {
    const project = { id: 'p', revision: 1, team: { manager: { id: 'lead' }, consultants: [
      { id: 'owner', runtimeKind: 'claude-code-cli', configuredModel: 'opus' },
      { id: 'peer', runtimeKind: 'claude-code-cli', configuredModel: 'sonnet' },
      { id: 'other', runtimeKind: 'codex-cli' },
    ] } };
    const deadline = '2026-12-15T05:30:00.000Z';
    let now = '2026-12-15T04:30:00.000Z';
    const wake = Promise.withResolvers(), refuse = Promise.withResolvers();
    const timers = [], reconciled = [], resumed = [], starts = [], alerts = [], diagnostics = [];
    const providerWaits = new ProviderSessionWaits({ now: () => now, changed: () => {}, record: async () => {},
      waitUntil: async at => { timers.push(at); return wake.promise; } });
    const slots = new SubagentTurnSlots({ limit: 1 });
    const states = new Map();
    const owner = new TaskActivationOwner({ tenantId: 't', now: () => now, digest: value => value, providerWaits, slots,
      commands: { automatedWorkGroups: async () => [{ managerId: 'lead', sourceMessageId: 'request', workItemIds: [...states.keys()] }],
        activate: async ({ dispatch }, before) => { await before(); starts.push(dispatch.workItemId); } },
      managedTaskActivations: { run: async ({ workItemId, activate, isCurrent }) => {
        assert.equal(await isCurrent(), true);
        await activate();
        if (workItemId !== 'first') return { status: 'completed' };
        await refuse.promise;
        return { status: 'failed', failure: { version: 1, cause: 'PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED',
          stage: 'execution', effect: 'uncertain', recovery: 'reconcile', providerResetAt: deadline,
          identity: { taskId: workItemId, attemptId: 'saved' } } };
      } },
      interruptedWorkItems: { read: async id => states.get(id) },
      managerAttention: { recordPending: async () => alerts.push('attention') },
      managerJiraAuthority: () => ({}), managerAttentionAuthority: () => ({}), refreshTaskContext: async value => value,
      project: async () => project, active: () => true, recordHumanCommandReceipt: async () => alerts.push('receipt'),
      queueManagerTurn: () => alerts.push('turn'), safeReasonCode: error => error.message, diagnostic: async event => diagnostics.push(event),
      reconcileRuntime: async (selected, id) => {
        reconciled.push([id, owner.busyAgent('p', 'owner')]);
        providerWaits.defer(selected, 'owner', id, 1, async () => { resumed.push(id); });
      } });
    const queue = (workItemId, targetAgentId) => {
      states.set(workItemId, { id: workItemId, lifecycle: 'IN_PROGRESS', waitKind: 'NONE', version: 1,
        assignmentGeneration: 1, assignments: [{ active: true, owner: { kind: 'agent', id: targetAgentId } }], links: [] });
      owner.queue({ project, sourceMessageId: 'request', activation: { dispatch: { targetAgentId, workItemId }, authority: {},
        taskContext: { workItemVersion: 1, workItemId, assignmentGeneration: 1, scope: { planVersionId: 'plan', taskId: workItemId },
          requirementRefs: [], acceptanceCriteriaRefs: [], executionContract: { action: 'work' } } } });
    };
    queue('first', 'owner');
    queue('queued', 'peer');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(slots.observe('p').queued, ['queued']);
    refuse.resolve();
    await Promise.all(owner.pending());
    assert.deepEqual(reconciled, [], 'a usage stop does not queue an automatic continuation');
    queue('late', 'peer');
    queue('handed-over', 'peer');
    queue('independent', 'other');
    await Promise.all(owner.pending());
    assert.deepEqual(starts, ['first', 'independent']);
    assert.deepEqual(resumed, []);
    assert.deepEqual(timers, [deadline]);
    assert.deepEqual(slots.observe('p'), { limit: 1, running: 0, queued: [] });
    assert.equal(diagnostics.some(e => e.code === 'TASK_ACTIVATION_SLOT_ACQUIRED' && e.workItemId === 'late'), false);
    assert.deepEqual(providerWaits.decision(project, states.get('first')), { usageLimit: 'provider', providerResetAt: deadline });
    for (const id of ['queued', 'late', 'handed-over']) assert.equal(providerWaits.resetAt(project, states.get(id)), deadline);
    states.get('handed-over').assignmentGeneration++;
    now = deadline;
    wake.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(owner.pending());
    assert.deepEqual(resumed, [], 'only unstarted peers wake when the account resets');
    assert.deepEqual(starts, ['first', 'independent', 'queued', 'late']);
    assert.deepEqual(alerts, []);
    assert.equal(diagnostics.some(e => e.code.endsWith('_FAILED')), false);
  });
  await assertContractCase('FR-RUNTIME-008: runtime reconciliation starts only after the failed activation releases ownership', async () => {
    const project = { id: 'p', revision: 1, team: { manager: { id: 'lead' }, consultants: [{ id: 'worker' }] } };
    const calls = [];
    const failure = { version: 1, cause: 'PERSISTENT_BACKEND_TRANSPORT_FAILURE', stage: 'transport',
      effect: 'uncertain', recovery: 'reconcile', identity: { taskId: 'task' } };
    const owner = new TaskActivationOwner({ tenantId: 't', now: () => '2026-11-05T12:00:00Z', digest: value => value,
      commands: { automatedWorkGroups: async () => [], activate: async () => { throw new ExecutionFailureError(failure); } },
      managedTaskActivations: {}, slots: new SubagentTurnSlots(), interruptedWorkItems: {},
      managerAttention: { recordPending: async () => assert.fail('reconciliation owns this recovery') },
      managerJiraAuthority: () => ({}), managerAttentionAuthority: () => ({}), refreshTaskContext: async value => value,
      project: async () => project, active: () => true,
      recordHumanCommandReceipt: async () => assert.fail('no failed human receipt for a recoverable transport loss'),
      queueManagerTurn: () => assert.fail('no parallel Manager retry'), safeReasonCode: error => error.message, diagnostic: async () => {},
      reconcileRuntime: async (selected, id) => {
        assert.equal(owner.active('p', 'task', 1), false);
        assert.equal(owner.busyAgent('p', 'worker'), false);
        calls.push([selected.id, id]);
      } });
    owner.queue({ project, sourceMessageId: 'request', activation: { dispatch: { targetAgentId: 'worker', workItemId: 'task' },
      taskContext: { workItemVersion: 1, workItemId: 'task', executionContract: { humanDirection: {} } } } });
    await Promise.all(owner.pending());
    assert.deepEqual(calls, [['p', 'task']]);
  });
  await assertContractCase('P10DUALAGENT-02/ADR-393: a message steered into any continuation of a human turn keeps its lineage', () => {
    // Turn M1 failed (F1); its continuation, steered with S2 (parent F1), failed again (F2). The running turn's chain is {F2, M1}.
    const continues = new Map([['F1', 'M1'], ['F2', 'M1']]);
    const chain = new Set(['F2', 'M1']);
    assert.equal(steeredInputBelongsToTurn('F1', chain, id => continues.get(id)), true, 'the parent continuation\'s wake-up is in the chain');
    assert.equal(steeredInputBelongsToTurn('M1', chain, id => continues.get(id)), true);
    assert.equal(steeredInputBelongsToTurn('F2', chain, id => continues.get(id)), true);
    assert.equal(steeredInputBelongsToTurn('other-turn', chain, id => continues.get(id)), false, 'another turn\'s message is never borrowed');
    assert.equal(steeredInputBelongsToTurn(undefined, chain, id => continues.get(id)), false);
  });

  await assertContractCase('P10DUALAGENT-02/ADR-393: an older failure recovers in the session its wake-up records, so a stopped decision goes to coordination', async () => {
    const transient = { version: 1, stage: 'execution', cause: 'PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED', effect: 'uncertain', recovery: 'none', identity: {} };
    const failures = [
      { sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'decision', executionFailure: transient } },
      { sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'question', executionFailure: transient } },
    ];
    const sources = new Map([['decision', { sourceKind: 'humanMessage', sessionKind: 'project' }], ['question', { sourceKind: 'humanMessage' }]]);
    const recovered = [];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-12T09:00:00Z',
      execute: async input => { recovered.push([input.sourceMessageId, input.sessionKind]);
        failures.splice(failures.findIndex(({ managerTurnFailure }) => managerTurnFailure.sourceMessageId === input.sourceMessageId), 1); },
      attention: { pending: async () => failures, pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure),
        read: async ({ sourceId }) => sources.get(sourceId) } });
    assert.equal(await owner.recover('p', true), 2);
    assert.deepEqual(new Map(recovered), new Map([['decision', 'project'], ['question', 'human']]));
  });

  await assertContractCase('UI-120/151: exact recovery queue custody includes preparation and clears after success, failure or cancellation', async () => {
    const preparing = Promise.withResolvers(), finish = Promise.withResolvers();
    const changed = [];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-11-06T18:00:00Z',
      activityChanged: id => changed.push(id), attention: {},
      execute: async input => { if (input.sourceMessageId === 'first') { preparing.resolve(); await finish.promise; }
        else throw new Error('provider-unavailable'); } });
    const queued = source => ({ projectId: 'p', sourceMessageId: source, trigger: 'reconciliation', content: '' });
    owner.queue(queued('first'));
    assert.equal(owner.handling('p', 'first'), true);
    assert.equal(owner.handling('other-project', 'first'), false);
    await preparing.promise;
    assert.equal(owner.handling('p', 'first'), true, 'preparation has queue custody before public activity');
    owner.queue(queued('second'));
    owner.queue({ ...queued('cancelled'), trigger: 'humanMessage' });
    await owner.cancelQueued('p', 'cancelled', async () => {});
    assert.equal(owner.handling('p', 'cancelled'), false);
    finish.resolve(); await Promise.all(owner.pending());
    assert.equal(owner.handling('p', 'first'), false);
    assert.equal(owner.handling('p', 'second'), false);
    assert.ok(changed.length >= 2, 'queue acquisition and release invalidate displayed recovery');
  });

  await assertContractCase('ADR-383/UI-120: human pause holds queued Agent turns, preserves lanes and releases maintenance', async () => {
    let paused = true; const effects = [];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-08T12:00:00Z',
      paused: async () => paused, cachedPaused: () => paused,
      attention: { pending: async () => [], pendingManagerTurnFailures: async () => [] }, execute: async input => { effects.push(input.sourceMessageId); } });
    owner.queue({ projectId: 'p', sourceMessageId: 'routine', trigger: 'taskSettled', content: '' });
    owner.queue({ projectId: 'p', sourceMessageId: 'human', trigger: 'humanMessage', content: 'Continue' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(effects, []); assert.equal(owner.pending().length, 0, 'held queue is not active maintenance work');
    assert.deepEqual(owner.queued('p'), { human: 1, forYou: 0, routine: 1 });
    assert.equal(await owner.recover('p', true), 0, 'Retry cannot override the human hold');
    paused = false; owner.resume('p'); await Promise.all(owner.pending());
    assert.deepEqual(new Set(effects), new Set(['human', 'routine']), 'Resume releases both conversations');
    // A pause during preparation keeps the next wake-up queued after the current boundary settles.
    const prepared = Promise.withResolvers(), stop = Promise.withResolvers();
    const preparing = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-08T12:00:00Z', paused: async () => paused, cachedPaused: () => paused,
      attention: {}, execute: async input => { if (input.sourceMessageId === 'preparing') { prepared.resolve(); await stop.promise; } else effects.push(input.sourceMessageId); } });
    preparing.queue({ projectId: 'p', sourceMessageId: 'preparing', trigger: 'humanMessage', content: '' }); await prepared.promise;
    preparing.queue({ projectId: 'p', sourceMessageId: 'held', trigger: 'taskSettled', content: '' });
    paused = true; assert.equal(preparing.executing('p'), true); stop.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(preparing.executing('p'), false); assert.equal(preparing.pending().length, 0); assert.equal(effects.includes('held'), false);
    paused = false; preparing.resume('p'); await Promise.all(preparing.pending()); assert.equal(effects.at(-1), 'held');
  });
  await assertContractCase('ADR-383: pausing one queued subagent releases its wait without running it or holding other Tasks', async () => {
    const slots = new SubagentTurnSlots({ limit: 1 }); const stop = Promise.withResolvers(), started = Promise.withResolvers(); const effects = [];
    const active = slots.run('p', 'running', 'start', async () => { started.resolve(); await stop.promise; }); await started.promise;
    const held = slots.run('p', 'paused', 'start', async () => effects.push('paused'));
    const other = slots.run('p', 'other', 'start', async () => effects.push('other'));
    slots.pause('p', new Set(['paused'])); assert.deepEqual(await held, { status: 'closed' });
    stop.resolve(); await Promise.all([active, other]); assert.deepEqual(effects, ['other']); assert.equal(slots.observe('p').running, 0);
  });
  await assertContractCase('ADR-383/FR-RUNTIME-008: durable Resume covers only its observed Manager failure', async () => {
    const calls = [];
    const cancelled = { version: 1, cause: 'PERSISTENT_BACKEND_CANCELLED', stage: 'execution', effect: 'uncertain', recovery: 'none', identity: {} };
    const failures = ['old', 'new'].map(id => ({ sourceId: `failure:${id}`, sourceKind: 'managerTurnFailure',
      managerTurnFailure: { attentionSourceId: `failure:${id}`, sourceMessageId: `source:${id}`, executionFailure: cancelled } }));
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-08T10:00:00Z',
      resumesPausedFailure: async (_projectId, failureId) => failureId === 'failure:old', execute: async input => { calls.push(input.sourceMessageId); },
      attention: { pending: async () => failures, pendingManagerTurnFailures: async () => failures.map(value => value.managerTurnFailure) } });
    assert.equal(await owner.recover('p'), 1);
    assert.deepEqual(calls, ['source:old']);
  });
  await assertContractCase('FR-RUNTIME-003/008: signing in resumes only the captured authentication stops on an unpaused Manager', async () => {
    const auth = { version: 1, stage: 'admission', cause: 'AUTHENTICATION_REQUIRED', effect: 'notStarted', recovery: 'none', identity: {} };
    const expired = { ...auth, stage: 'execution', effect: 'uncertain', cause: 'PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED' };
    const cancelled = { ...expired, cause: 'PERSISTENT_BACKEND_USER_CANCELLED' };
    const hold = (source, failure, sourceId = source) => ({ sourceKind: 'managerTurnFailure', sourceId,
      managerTurnFailure: { sourceMessageId: source, reasonCode: failure.cause, executionFailure: failure } });
    const failures = [hold('admission', auth), hold('expired', expired), hold('later', expired), hold('ended', cancelled),
      hold('spent', { ...auth, budget: { owner: 'reporting', attemptsUsed: 2, maximumAttempts: 2 } }),
      hold('mixed', auth), hold('mixed', cancelled, 'other')];
    const selected = new Set(['admission', 'expired', 'ended', 'spent', 'mixed']);
    const calls = [];
    let paused = true;
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-09-19T12:00:00Z', cachedPaused: () => paused,
      execute: async input => { calls.push(input.sourceMessageId); },
      attention: { pending: async () => failures, pendingManagerTurnFailures: async () =>
        failures.filter(item => !calls.includes(item.managerTurnFailure.sourceMessageId)).map(item => item.managerTurnFailure) } });
    assert.equal(await owner.recover('p', false, selected), 0);
    paused = false;
    const readiness = owner.recover('p');
    const signedIn = owner.recover('p', false, selected);
    const overlap = owner.recover('p', false, selected);
    assert.equal(await readiness, 0);
    assert.equal(await signedIn, 2);
    assert.equal(await overlap, 0, 'overlapping sign-in notifications never duplicate a saved turn');
    assert.equal(await owner.recover('p', false, selected), 0);
    assert.deepEqual(calls, ['admission', 'expired']);
  });

  // Recovery joins concurrent scans; only human direction can continue terminal cancellations.
  await assertContractCase('FR-RUNTIME-003/008: recovery honors effect certainty and reporting budgets, including joined human retries', async () => {
    const uncertain = { version: 1, stage: 'transport', cause: 'CONNECTION_LOST', effect: 'uncertain', recovery: 'reconcile', identity: {} };
    const exhausted = { ...uncertain, stage: 'reporting', cause: 'AGENT_BRIDGE_UPDATE_MISSING', effect: 'completed', recovery: 'none', budget: { owner: 'reporting', attemptsUsed: 2, maximumAttempts: 2 } };
    const auth = { ...uncertain, stage: 'admission', cause: 'AUTHENTICATION_REQUIRED', effect: 'notStarted', recovery: 'none' };
    const expired = { ...uncertain, stage: 'execution', cause: 'PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED', recovery: 'none' };
    const transport = { ...uncertain, cause: 'NOT_SENT', effect: 'notStarted', recovery: 'retryTransport', budget: { owner: 'transport', attemptsUsed: 1, maximumAttempts: 3 } };
    const reporting = { ...exhausted, cause: 'REPORT_PENDING', recovery: 'continueReporting', budget: { ...exhausted.budget, attemptsUsed: 1 } };
    const cancelled = ['CANCELLED', 'USER_CANCELLED', 'ABORTED'].map(code => ({ ...uncertain,
      stage: 'execution', cause: `PERSISTENT_BACKEND_${code}`, recovery: 'none' }));
    const cancelledTransport = { ...cancelled[0], stage: 'transport' };
    const spentCancellation = { ...cancelled[0], budget: { owner: 'reporting', attemptsUsed: 2, maximumAttempts: 2 } };
    const scan = Promise.withResolvers(), started = Promise.withResolvers(), calls = [];
    const failures = [uncertain, exhausted, auth, expired, transport, reporting, ...cancelled, cancelledTransport, spentCancellation].map(executionFailure => ({ sourceKind: 'managerTurnFailure',
      managerTurnFailure: { sourceMessageId: `${executionFailure.stage}:${executionFailure.cause}:${executionFailure.budget?.owner ?? 'none'}`, executionFailure } }));
    let pause = false;
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-09-19T12:00:00Z', execute: async input => { calls.push(input.sourceMessageId); },
      attention: { pending: async () => { if (pause) { started.resolve(); await scan.promise; } return failures; },
        pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure) } });
    assert.equal(await owner.recover('p'), 0);
    assert.deepEqual(calls, []);
    pause = true;
    const automatic = owner.recover('p');
    await started.promise;
    assert.equal(owner.recover('p', true), automatic, 'human retry joins and upgrades a pending readiness scan');
    scan.resolve();
    assert.equal(await automatic, 5);
    assert.deepEqual(calls, ['admission:AUTHENTICATION_REQUIRED:none', 'execution:PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED:none', ...cancelled.map(failure => `execution:${failure.cause}:none`)],
      'human retry continues terminal cancellations; lost transport, reporting and spent budgets remain fenced');
    calls.length = 0;
    pause = false;
    assert.equal(await owner.recover('p'), 0, 'a readiness event still cannot retry a cancelled continuation that failed again');
    assert.deepEqual(calls, []);
    for (const fence of [uncertain, exhausted, transport, reporting, spentCancellation]) {
      for (const ordered of [[cancelled[0], fence], [fence, cancelled[0]]]) {
        const sameSource = ordered.map(executionFailure => ({ sourceKind: 'managerTurnFailure',
          managerTurnFailure: { sourceMessageId: 'interrupted-source', executionFailure } }));
        const guarded = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-09-30T23:00:00Z',
          execute: async () => assert.fail('stale cancellation must not bypass a pending recovery fence'),
          attention: { pending: async () => sameSource, pendingManagerTurnFailures: async () => sameSource.map(item => item.managerTurnFailure) } });
        assert.equal(await guarded.recover('p', true), 0,
          'every pending failure for one source preserves transport, reporting and spent-budget recovery ownership');
      }
    }
  });
  // ADR-373: a transient stop or spent corrections no longer leave the Agent idle; readiness still cannot continue them.
  await assertContractCase('ADR-373/FR-RUNTIME-008: your Retry continues turns a transient cause stopped and decides spent corrections afresh; readiness cannot', async () => {
    const rateLimited = { version: 1, stage: 'execution', cause: 'PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED', effect: 'uncertain', recovery: 'none', identity: {} };
    const silent = { ...rateLimited, cause: 'PERSISTENT_BACKEND_MODEL_IDLE_TIMEOUT' };
    const lost = { ...rateLimited, stage: 'transport', cause: 'PERSISTENT_BACKEND_TRANSPORT_FAILURE', recovery: 'reconcile' };
    const spentCorrections = { version: 1, stage: 'reporting', cause: 'MANAGER_TURN_DECISION_INVALID', effect: 'completed', recovery: 'none',
      identity: {}, budget: { owner: 'reporting', attemptsUsed: 3, maximumAttempts: 3 } };
    const quota = { ...rateLimited, cause: 'PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED' };
    const transportOwned = { ...lost, effect: 'notStarted', recovery: 'retryTransport' };
    const spentReporting = { ...spentCorrections, cause: 'AGENT_BRIDGE_UPDATE_MISSING' };
    assert.deepEqual([rateLimited, silent, lost, quota, transportOwned, undefined].map(isTransientManagerTurnFailure),
      [true, true, true, false, false, false], 'only causes that say nothing about the decision continue; a lower layer keeps its own retries');
    assert.deepEqual([spentCorrections, { ...spentCorrections, budget: { ...spentCorrections.budget, attemptsUsed: 2 } }, spentReporting]
      .map(managerTurnCorrectionsExhausted), [true, false, false]);
    assert.deepEqual([1, 2, 3, 4, 0].map(managerTurnContinuationDelayMs), [30_000, 120_000, 480_000, 480_000, 30_000]);
    // Only a wake-up's latest failure owns its recovery; one an interruption left pending behind it is superseded.
    const stopped = [{ attentionSourceId: 'f1', sourceMessageId: 'a' }, { attentionSourceId: 'g1', sourceMessageId: 'b' },
      { attentionSourceId: 'f2', sourceMessageId: 'a' }, { attentionSourceId: 'f3', sourceMessageId: 'a' }];
    assert.deepEqual(supersededManagerTurnFailures(stopped).map(({ attentionSourceId }) => attentionSourceId), ['f1', 'f2']);
    assert.deepEqual(supersededManagerTurnFailures([]), []);
    assert.deepEqual(supersededManagerTurnFailures([
      { attentionSourceId: 'legacy', sourceMessageId: 'source' },
      { attentionSourceId: 'human', sourceMessageId: 'source', sessionKind: 'human' },
      { attentionSourceId: 'project', sourceMessageId: 'source', sessionKind: 'project' },
    ]).map(({ attentionSourceId }) => attentionSourceId), ['legacy'], 'upgrade retires old failures while explicit session identities remain separate');
    const fixtures = [rateLimited, silent, lost, spentCorrections, quota, transportOwned, spentReporting];
    const failures = fixtures.map((executionFailure, index) => ({ sourceKind: 'managerTurnFailure',
      managerTurnFailure: { sourceMessageId: `source-${index}`, executionFailure } }));
    const calls = [];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-07T10:00:00Z', execute: async input => { calls.push([input.sourceMessageId, input.trigger]); },
      attention: { pending: async () => failures, pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure) } });
    assert.equal(await owner.recover('p'), 0, 'a readiness event continues none of them');
    assert.equal(await owner.recover('p', true), 4);
    assert.deepEqual(calls, [['source-0', 'reconciliation'], ['source-1', 'reconciliation'], ['source-2', 'reconciliation'], ['source-3', 'reconciliation']],
      'your Retry replays the stopped wake-ups; quota, lower-layer retries and other spent budgets stay fenced');
  });
  // Activation revalidates the exact human-selected runtime immediately before dispatch.
  await assertContractCase('PM-134/FR-RUNTIME-008/ADR-336: activation rechecks the human-selected runtime; the person\'s own change runs with a warning, a removed agent does not run', async () => {
    const selected = { id: 'a', runtimeKind: 'codex', configuredModel: 'original' };
    const project = { id: 'p:child', revision: 1, team: { manager: { id: 'm' }, consultants: [selected] } };
    let invoked = 0, rejected;
    const warnings = [];
    let current = { ...project, team: { ...project.team, consultants: [{ ...selected, configuredModel: 'changed by the person' }] } };
    const owner = new TaskActivationOwner({ tenantId: 't', now: () => '2026-09-19T12:00:00Z', digest: value => value,
      commands: { automatedWorkGroups: async () => [], activate: async (_input, before) => { await before(); invoked++; } },
      managedTaskActivations: { run: async () => assert.fail('human command must not adopt managed policy') }, slots: new SubagentTurnSlots(),
      interruptedWorkItems: { read: async () => undefined }, managerAttention: { recordPending: async () => assert.fail('not Manager authority') },
      managerJiraAuthority: () => ({}), managerAttentionAuthority: () => ({}), refreshTaskContext: async value => value,
      project: async () => current, active: () => true,
      recordHumanCommandReceipt: async (_p, _s, _w, status, reason) => { rejected = [status, reason]; },
      queueManagerTurn: () => {}, safeReasonCode: error => error.message, diagnostic: async (event) => { warnings.push(event); },
    });
    owner.queue({ project, sourceMessageId: 'source', activation: { dispatch: { targetAgentId: 'a', workItemId: 'task' },
      taskContext: { workItemVersion: 1, workItemId: 'task', assignmentGeneration: 2, executionContract: { humanDirection: {} } } } });
    assert.equal(owner.busyAgent('p:child', 'a'), true);
    assert.equal(owner.owns('p:child', 'task', 'a', 2), true);
    for (const args of [['p', 'task', 'a', 2], ['p:child', 'other', 'a', 2], ['p:child', 'task', 'other', 2], ['p:child', 'task', 'a', 1]]) {
      assert.equal(owner.owns(...args), false, 'another project, Task, owner or assignment cannot borrow activation progress');
    }
    assert.equal(owner.busyAgent('p', 'a'), false, 'a project ID prefix is not an execution-control scope');
    await Promise.all(owner.pending());
    assert.equal(owner.busyAgent('p:child', 'a'), false);
    assert.equal(owner.owns('p:child', 'task', 'a', 2), false);
    assert.equal(invoked, 1, "the person's own settings change runs with the current settings");
    assert.equal(rejected, undefined);
    assert.deepEqual(warnings.filter(({ severity }) => severity === 'warning').map(({ severity, code }) => [severity, code]), [['warning', 'HUMAN_COMMAND_AGENT_SELECTION_CHANGED']]);
    // An agent the person removed cannot run the command.
    current = { ...project, team: { ...project.team, consultants: [] } };
    owner.queue({ project, sourceMessageId: 'source-2', activation: { dispatch: { targetAgentId: 'a', workItemId: 'task-2' },
      taskContext: { workItemVersion: 1, workItemId: 'task-2', executionContract: { humanDirection: {} } } } });
    await Promise.all(owner.pending());
    assert.equal(invoked, 1);
    assert.deepEqual(rejected, ['rejected', 'HUMAN_COMMAND_AGENT_SELECTION_CHANGED']);
    assert.equal(owner.busy('p'), false);
  });
  await assertContractCase('P10TAKEOVERANSWER-03/PM-136/FR-RUNTIME-008: inactive project revisions defer every Task admission without failure, replay or overriding Pause', async () => {
    for (const policy of ['human', 'legacy', 'managed']) {
      for (const boundary of ['queued', 'context', 'executorEntry', 'paused']) {
        const profile = { id: 'worker', runtimeKind: 'codex-cli' };
        const project = { id: 'p', revision: 1, team: { manager: { id: 'lead' }, consultants: [profile] } };
        let current = project, active = boundary !== 'queued', paused = boundary === 'paused', drift = true;
        const effects = { executions: 0, journal: 0, failures: [], attention: [], wakes: [] };
        const contract = { action: 'work', ...(policy === 'human' ? { humanDirection: {} } : {}) };
        const state = { id: 'task', projectId: 'p', lifecycle: 'IN_PROGRESS', waitKind: 'NONE', reconciliationRequired: false,
          version: 3, assignmentGeneration: 2, assignments: [{ active: true, generation: 2, owner: { kind: 'agent', id: 'worker' } }], links: [] };
        const owner = new TaskActivationOwner({ tenantId: 't', now: () => '2026-10-18T07:54:00Z', digest: value => value,
          paused: async () => paused,
          commands: {
            automatedWorkGroups: async () => policy === 'managed' ? [{ managerId: 'lead', sourceMessageId: 'request', workItemIds: ['task'] }] : [],
            activate: async (_activation, before) => {
              if (boundary === 'executorEntry' && drift) { current = { ...project, revision: 2 }; drift = false; }
              await before('attempt');
              effects.executions++;
            },
          },
          managedTaskActivations: { run: async input => {
            effects.journal++;
            if (!await input.isCurrent()) return { status: 'inactive' };
            try { await input.activate(async () => {}); }
            catch (error) { if (!await input.isCurrent()) return { status: 'inactive' }; throw error; }
            return { status: 'completed' };
          } },
          slots: new SubagentTurnSlots(), interruptedWorkItems: { read: async () => state },
          managerAttention: { recordPending: async value => { effects.attention.push(value); } },
          managerJiraAuthority: () => ({}), managerAttentionAuthority: () => ({}),
          refreshTaskContext: async value => {
            if (boundary === 'context' && drift) { active = false; drift = false; }
            return value;
          },
          project: async () => current, active: () => active,
          recordHumanCommandReceipt: async (...args) => { effects.failures.push(args); },
          queueManagerTurn: value => { effects.wakes.push(value); }, safeReasonCode: error => error.message, diagnostic: async () => {},
        });
        const input = { project, sourceMessageId: 'takeover:decision', activation: {
          dispatch: { targetAgentId: 'worker', workItemId: 'task' }, authority: {},
          taskContext: { workItemId: 'task', workItemVersion: 3, assignmentGeneration: 2,
            scope: { planVersionId: 'plan', taskId: 'task' }, requirementRefs: [], acceptanceCriteriaRefs: [], executionContract: contract },
        } };
        owner.queue(input); await Promise.all(owner.pending());
        const label = `${policy}/${boundary}`;
        assert.equal(effects.executions, 0, label);
        assert.deepEqual([effects.failures, effects.attention, effects.wakes], [[], [], []], `${label}: holding admission is not a failed answer or an Agent wake-up`);
        assert.equal(owner.busy('p'), false, `${label}: deferred admission owns no live execution`);
        assert.equal(effects.journal <= 1, true, `${label}: inactivity cannot start a retry loop`);
        if (boundary === 'executorEntry') {
          owner.queue(input); await Promise.all(owner.pending());
          assert.equal(effects.executions, 0, `${label}: activation of revision 2 cannot admit revision 1's packet`);
        }
        active = true; paused = false;
        const resumed = { ...input, project: current };
        owner.queue(resumed); await Promise.all(owner.pending());
        assert.equal(effects.executions, 1, `${label}: the exact durable assignment can be admitted once after explicit resume`);
        owner.queue(resumed); await Promise.all(owner.pending());
        assert.equal(effects.executions, 1, `${label}: a successful admission is not replayed`);
        assert.deepEqual([effects.failures, effects.attention, effects.wakes], [[], [], []], label);
      }
    }
  });
  await assertContractCase('P10MANAGERSTATUS-01/UI-165: review activity clears before invalidation on every terminal boundary and never crosses sessions', async () => {
    const changes = [];
    const gate = Promise.withResolvers(), reviewing = Promise.withResolvers();
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-20T12:00:00Z',
      attention: { pending: async () => [], pendingManagerTurnFailures: async () => [] },
      activityChanged: projectId => { changes.push(structuredClone(owner.activities(projectId))); },
      execute: async input => {
        owner.started(input, input.sourceMessageId === 'review' ? 'reviewingCompletedWork' : undefined);
        try {
          if (input.sourceMessageId === 'review') { reviewing.resolve(); await gate.promise; }
          if (input.sourceMessageId === 'cancelled') throw new Error('MODEL_CANCELLED_WITHOUT_REPLY');
        } finally { owner.finished(input); }
      } });
    const review = { projectId: 'p', sourceMessageId: 'review', trigger: 'requestSettled', content: '' };
    owner.queue(review); await reviewing.promise;
    assert.equal(owner.activity('p').activity, 'reviewingCompletedWork');
    assert.equal(changes.at(-1)[0].activity, 'reviewingCompletedWork', 'start invalidation observes the review marker');
    const beforeStale = changes.length;
    owner.finished({ ...review, sourceMessageId: 'older-review' });
    owner.finished({ ...review, trigger: 'humanMessage', sessionKind: 'human' });
    assert.equal(changes.length, beforeStale, 'a suppressed source or another lane emits no invalidation');
    const human = { ...review, sourceMessageId: 'human', trigger: 'humanMessage' };
    owner.started(human);
    assert.equal(owner.activity('p').activity, undefined, 'the selected human conversation never inherits project review');
    owner.finished(human);
    assert.equal(owner.activity('p').activity, 'reviewingCompletedWork', 'finishing the human session reveals the still-running review');
    gate.resolve(); await Promise.all(owner.pending());
    assert.equal(owner.activity('p'), undefined);
    assert.deepEqual(changes.at(-1), [], 'success publishes only after activity clears');
    owner.queue({ ...review, sourceMessageId: 'cancelled' });
    await Promise.all(owner.pending());
    assert.equal(owner.activity('p'), undefined);
    assert.deepEqual(changes.at(-1), [], 'a failed turn without a reply also publishes only after activity clears');
    const continuation = { ...review, sourceMessageId: 'review-continuation', trigger: 'managerTurnFailure' };
    owner.started(continuation, 'reviewingCompletedWork');
    assert.equal(owner.activity('p').activity, 'reviewingCompletedWork', 'a continued review keeps its original durable purpose');
    owner.finished(continuation);
    assert.deepEqual(changes.at(-1), []);
  });

  // Manager turns serialize within a project while unrelated projects keep progressing.
  await assertContractCase('PM-124/125: Manager turns serialize per project and recovery joins the exact failed source', async () => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers(), independentStarted = Promise.withResolvers();
    const calls = [], failures = [];
    let scans = 0;
    const owner = new ManagerTurnOwner({ tenantId: 'tenant', now: () => '2026-09-19T12:00:00Z',
      attention: { pending: async () => { scans++; return failures; }, pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure) },
      execute: async input => {
        calls.push([input.projectId, input.sourceMessageId, input.trigger]);
        if (input.projectId === 'b') independentStarted.resolve();
        owner.started(input);
        if (input.sourceMessageId === 'failed' && input.trigger === 'humanMessage') {
          started.resolve(); await gate.promise;
          failures.push({ sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'failed', sessionKind: 'human' } });
        } else if (input.trigger === 'reconciliation') failures.length = 0;
        owner.finished(input);
      },
    });
    const input = { projectId: 'a', sourceMessageId: 'failed', trigger: 'humanMessage', content: '' };
    assert.equal(owner.queue(input), true);
    assert.equal(owner.queue(input), false);
    await started.promise;
    const recovery = owner.recover('a');
    assert.equal(owner.recover('a'), recovery);
    assert.equal(scans, 0, 'recovery begins asynchronously');
    owner.queue({ ...input, projectId: 'b', sourceMessageId: 'independent' });
    await independentStarted.promise;
    assert.ok(calls.some(([project]) => project === 'b'));
    gate.resolve();
    assert.equal(await recovery, 1);
    assert.deepEqual(calls.filter(([project]) => project === 'a').map(call => call.slice(1)), [['failed', 'humanMessage'], ['failed', 'reconciliation']]);
    assert.equal(await owner.recover('a'), 0);
    await Promise.allSettled(owner.pending());
    assert.equal(owner.busy('a'), false);
  });

  // Two persistent conversations can prepare or execute at the same time; each human conversation retains FIFO.
  await assertContractCase('PM-124/PM-127: human conversation proceeds during project preparation; each session keeps order, cancellation and shutdown joins', async () => {
    const gate = Promise.withResolvers(), reviewing = Promise.withResolvers(), humanGate = Promise.withResolvers(), humanStarted = Promise.withResolvers(), calls = [];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-08T09:00:00Z',
      attention: { pending: async () => [], pendingManagerTurnFailures: async () => [] },
      execute: async input => {
        calls.push(input.sourceMessageId);
        if (input.sourceMessageId === 'review') { reviewing.resolve(); await gate.promise; }
        if (input.sourceMessageId === 'question') { humanStarted.resolve(); await humanGate.promise; throw new Error('MODEL_FAILED'); }
      },
    });
    const turn = (sourceMessageId, trigger, extra = {}) => ({ projectId: 'p', sourceMessageId, trigger, content: '', ...extra });
    assert.deepEqual(['humanMessage', 'projectHandoff', 'consultantUpdate', 'managerTurnFailure'].map(trigger => turnAnswersHuman({ trigger })), [true, true, false, false]);
    assert.equal(turnAnswersHuman({ trigger: 'managerTurnFailure', answersHuman: true }), true);
    assert.deepEqual(['humanMessage', 'projectHandoff', 'taskSettled'].map(trigger => managerTurnSessionKind({ trigger })), ['human', 'project', 'project']);
    assert.equal(managerTurnSessionKind({ trigger: 'managerTurnFailure', sessionKind: 'project', answersHuman: true }), 'project');
    owner.queue(turn('review', 'consultantUpdate'));
    await reviewing.promise;
    // Wake-ups that arrive while the Agent reviews.
    owner.queue(turn('check-in', 'taskSettled'));
    owner.queue(turn('receipt', 'commandReceipt'));
    owner.queue(turn('question', 'humanMessage'));
    owner.queue(turn('question-failure', 'managerTurnFailure', { answersHuman: true, sessionKind: 'human' }));
    owner.queue(turn('withdrawn', 'humanMessage'));
    owner.queue(turn('follow-up', 'humanMessage'));
    assert.equal(owner.queue(turn('question', 'humanMessage')), false, 'a queued source still runs once');
    await humanStarted.promise;
    assert.deepEqual(calls, ['review', 'question'], 'the human starts before project preparation completes');
    assert.equal(owner.executing('p', 'human'), true);
    assert.equal(owner.executing('p', 'project'), true);
    await owner.cancelQueued('p', 'withdrawn', async () => 'cancelled');
    assert.equal(owner.busy('p'), true);
    assert.equal(owner.pending().length, 7);
    humanGate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['review', 'question', 'question-failure', 'follow-up'], 'human continuation and following messages finish while project remains held');
    assert.equal(owner.executing('p', 'human'), false);
    assert.equal(owner.executing('p', 'project'), true);
    gate.resolve();
    await Promise.all(owner.pending());
    assert.deepEqual(calls, ['review', 'question', 'question-failure', 'follow-up', 'check-in', 'receipt'],
      'each conversation keeps order and a failed human turn does not strand later messages');
    assert.equal(owner.busy('p'), false);
    assert.equal(owner.pending().length, 0);
    // Each independent session starts without waiting for the other.
    calls.length = 0;
    owner.queue(turn('settled', 'requestSettled'));
    owner.queue(turn('asked', 'humanMessage'));
    await Promise.all(owner.pending());
    assert.deepEqual(new Set(calls), new Set(['asked', 'settled']));

    // A recovery turn for a wake-up that was the human's message runs before the others it was queued with.
    const transient = { version: 1, stage: 'execution', cause: 'PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED', effect: 'uncertain', recovery: 'none', identity: {} };
    const failures = ['reviewed', 'asked'].map(sourceMessageId => ({ sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId, executionFailure: transient } }));
    const recovered = [];
    const recovering = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-08T09:00:00Z',
      execute: async input => { recovered.push([input.sourceMessageId, input.trigger, input.answersHuman]); failures.length = 0; },
      attention: { pending: async () => failures, pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure),
        read: async ({ sourceId }) => ({ sourceId, sourceKind: sourceId === 'asked' ? 'humanMessage' : 'consultantUpdate' }) } });
    assert.equal(await recovering.recover('p', true), 2);
    assert.deepEqual(recovered, [['asked', 'reconciliation', true], ['reviewed', 'reconciliation', undefined]]);
  });

  await assertContractCase('ADR-377/391/PM-124: queued project handoffs and human-wait continuations precede routine wake-ups without interrupting the running turn', async () => {
    const running = Promise.withResolvers(), release = Promise.withResolvers(), calls = [];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-11T12:00:00Z', supportsConcurrentSessions: true,
      attention: { pending: async () => [], pendingManagerTurnFailures: async () => [] },
      execute: async input => {
        calls.push(input.sourceMessageId);
        if (input.sourceMessageId === 'active') { running.resolve(); await release.promise; }
      } });
    const turn = (sourceMessageId, trigger, extra = {}) => ({ projectId: 'p', sourceMessageId, trigger, content: '', sessionKind: 'project', ...extra });
    owner.queue(turn('active', 'consultantUpdate')); await running.promise;
    owner.queue(turn('routine-first', 'taskSettled'));
    // Startup reconstructs this durable handoff without an explicit answersHuman flag.
    owner.queue(turn('handoff-first', 'projectHandoff'));
    owner.queue(turn('routine-second', 'commandReceipt'));
    owner.queue(turn('handoff-second', 'projectHandoff', { answersHuman: true }));
    owner.queue(turn('human-continuation', 'managerTurnFailure', { answersHuman: true }));
    assert.deepEqual(calls, ['active'], 'priority does not interrupt or overlap the running coordinator');
    release.resolve(); await Promise.all(owner.pending());
    assert.deepEqual(calls, ['active', 'handoff-first', 'handoff-second', 'human-continuation', 'routine-first', 'routine-second'],
      'both priority classes retain arrival order and every queued turn eventually runs');
    assert.equal(owner.busy('p'), false);
  });

  // ADR-379: a stopped wake-up the human's steered message joined says so on its failure; the queue reports counts for /btw.
  await assertContractCase('ADR-379/PM-124: a failure marked answersHuman recovers in the human\'s lane without a source read; the running turn and lane counts are reported', async () => {
    const transient = { version: 1, stage: 'execution', cause: 'PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED', effect: 'uncertain', recovery: 'none', identity: {} };
    const failures = [
      { sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'reviewed', executionFailure: transient } },
      { sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'check-in', executionFailure: transient, answersHuman: true } },
    ];
    const recovered = [];
    const recovering = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-08T09:00:00Z',
      execute: async input => { recovered.push([input.sourceMessageId, input.answersHuman]); failures.length = 0; },
      attention: { pending: async () => failures, pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure) } });
    assert.equal(await recovering.recover('p', true), 2);
    assert.deepEqual(recovered, [['check-in', true], ['reviewed', undefined]], 'the check-in the human joined runs first');

    const gate = Promise.withResolvers(), running = Promise.withResolvers();
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-08T09:00:00Z',
      attention: { pending: async () => [], pendingManagerTurnFailures: async () => [] },
      execute: async input => { owner.started(input); if (input.sourceMessageId === 'check-in') { running.resolve(); await gate.promise; } owner.finished(input); } });
    const turn = (sourceMessageId, trigger) => ({ projectId: 'p', sourceMessageId, trigger, content: '' });
    assert.deepEqual(owner.queued('p'), { human: 0, forYou: 0, routine: 0 });
    owner.queue(turn('check-in', 'taskSettled'));
    await running.promise;
    owner.queue(turn('receipt', 'commandReceipt'));
    owner.queue(turn('asked', 'humanMessage'));
    owner.queue(turn('settled', 'requestSettled'));
    assert.deepEqual(owner.queued('p'), { human: 1, forYou: 0, routine: 2 }, 'the running turn is not queued');
    assert.deepEqual(owner.activity('p'), { sourceMessageId: 'check-in', sessionKind: 'project', startedAt: '2026-10-08T09:00:00Z', sequence: 1, trigger: 'taskSettled', answersHuman: false });
    owner.humanJoined('p', 'other-source');
    assert.equal(owner.activity('p').answersHuman, false, 'only the running wake-up is joined');
    owner.humanJoined('p', 'check-in');
    assert.equal(owner.activity('p').answersHuman, true, 'a steered message makes the running turn answer the human');
    gate.resolve();
    await Promise.all(owner.pending());
    assert.deepEqual(owner.queued('p'), { human: 0, forYou: 0, routine: 0 });
    assert.equal(owner.activity('p'), undefined);
  });

  await assertContractCase('PM-124/PM-127/NFR-REL-001: session recovery and activities stay independent while both conversations are active', async () => {
    const humanGate = Promise.withResolvers(), projectGate = Promise.withResolvers();
    const humanStarted = Promise.withResolvers(), projectStarted = Promise.withResolvers(), projectRetried = Promise.withResolvers();
    const calls = [], failures = [
      { sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'human-failure', sessionKind: 'human', answersHuman: true } },
      { sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'project-failure', sessionKind: 'project', answersHuman: true } },
      { sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'legacy-handoff', answersHuman: true } },
    ];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-11T12:00:00Z',
      attention: { pending: async () => [...failures], pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure),
        read: async ({ sourceId }) => ({ sourceId, sourceKind: 'projectHandoff' }) },
      execute: async input => {
        calls.push([input.sourceMessageId, input.sessionKind]); owner.started(input);
        if (input.sourceMessageId === 'human-running') { humanStarted.resolve(); await humanGate.promise; }
        else if (input.sourceMessageId === 'project-running') { projectStarted.resolve(); await projectGate.promise; }
        else {
          const index = failures.findIndex(item => item.managerTurnFailure.sourceMessageId === input.sourceMessageId);
          failures.splice(index, 1);
          if (input.sourceMessageId === 'legacy-handoff') projectRetried.resolve();
        }
        owner.finished(input);
      } });
    owner.queue({ projectId: 'p', sourceMessageId: 'human-running', trigger: 'humanMessage', content: '' });
    owner.queue({ projectId: 'p', sourceMessageId: 'project-running', trigger: 'projectHandoff', content: '' });
    await Promise.all([humanStarted.promise, projectStarted.promise]);
    assert.deepEqual(owner.activities('p').map(activity => activity.sessionKind), ['human', 'project']);
    assert.equal(owner.activity('p').sessionKind, 'human');
    assert.equal(owner.activity('p', 'project').sourceMessageId, 'project-running');
    owner.finished({ projectId: 'p', sourceMessageId: 'human-running', trigger: 'projectHandoff' });
    assert.equal(owner.activities('p').length, 2, 'finishing another conversation never clears the current activity');
    const recovery = owner.recover('p', true);
    projectGate.resolve(); await projectRetried.promise;
    assert.equal(owner.executing('p', 'human'), true, 'project recovery does not wait for the human session');
    assert.deepEqual(calls.filter(([, kind]) => kind === 'project').map(([source]) => source), ['project-running', 'project-failure', 'legacy-handoff']);
    assert.equal(calls.some(([source]) => source === 'human-failure'), false, 'the human retry waits for its own in-flight turn');
    humanGate.resolve();
    assert.equal(await recovery, 3);
    await Promise.all(owner.pending());
    assert.deepEqual(calls.at(-1), ['human-failure', 'human']);
    assert.deepEqual(owner.activities('p'), []);
    assert.equal(owner.busy('p'), false);
    assert.equal(await owner.recover('p', true), 0, 'settled failures cannot replay');
  });

  await assertContractCase('PM-124/PM-127/UI-120: a pause holds both sessions and a failed queued cancellation until explicit resume', async () => {
    let paused = false;
    const projectGate = Promise.withResolvers(), projectStarted = Promise.withResolvers(), cancellationGate = Promise.withResolvers(), calls = [];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-11T12:00:00Z', paused: async () => paused, cachedPaused: () => paused,
      attention: { pending: async () => [], pendingManagerTurnFailures: async () => [] }, execute: async input => {
        calls.push(input.sourceMessageId);
        if (input.sourceMessageId === 'project-active') { projectStarted.resolve(); await projectGate.promise; }
      } });
    owner.queue({ projectId: 'p', sourceMessageId: 'project-active', trigger: 'taskSettled', content: '' });
    await projectStarted.promise;
    owner.queue({ projectId: 'p', sourceMessageId: 'project-held', trigger: 'projectHandoff', content: '' });
    owner.queue({ projectId: 'p', sourceMessageId: 'human-held', trigger: 'humanMessage', content: '' });
    const cancelled = owner.cancelQueued('p', 'human-held', () => cancellationGate.promise);
    const cancellationRejected = assert.rejects(cancelled, /STORAGE_FAILED/u);
    await new Promise(resolve => setImmediate(resolve));
    paused = true; cancellationGate.reject(new Error('STORAGE_FAILED')); projectGate.resolve();
    await cancellationRejected; await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['project-active']);
    assert.deepEqual(owner.queued('p'), { human: 1, forYou: 1, routine: 0 }, 'ADR-393: a forwarded request is the human\'s, never a routine wake-up');
    assert.equal(owner.pending().length, 0, 'paused pending messages do not keep service shutdown busy');
    paused = false; owner.resume('p'); await Promise.all(owner.pending());
    assert.deepEqual(new Set(calls), new Set(['project-active', 'human-held', 'project-held']));
    assert.equal(owner.busy('p'), false);
  });

  await assertContractCase('PM-124/FR-RUNTIME-008: a legacy executor serializes both roles, cancels queued human input and recovers tagged failures', async () => {
    const held = Promise.withResolvers(), started = Promise.withResolvers(), calls = [];
    const failures = [{ sourceKind: 'managerTurnFailure', managerTurnFailure: { sourceMessageId: 'retry-human', sessionKind: 'human', answersHuman: true } }];
    const owner = new ManagerTurnOwner({ tenantId: 't', now: () => '2026-10-11T12:00:00Z', supportsConcurrentSessions: false,
      attention: { pending: async () => [...failures], pendingManagerTurnFailures: async () => failures.map(item => item.managerTurnFailure) },
      execute: async input => {
        calls.push([input.sourceMessageId, input.sessionKind]); owner.started(input);
        if (input.sourceMessageId === 'coordinating') { started.resolve(); await held.promise; }
        if (input.sourceMessageId === 'retry-human') failures.length = 0;
        owner.finished(input);
      } });
    owner.queue({ projectId: 'p', sourceMessageId: 'coordinating', trigger: 'projectHandoff', sessionKind: 'project', content: '' });
    await started.promise;
    owner.queue({ projectId: 'p', sourceMessageId: 'routine-first', trigger: 'taskSettled', content: '' });
    owner.queue({ projectId: 'p', sourceMessageId: 'human', trigger: 'humanMessage', sessionKind: 'human', content: '' });
    owner.queue({ projectId: 'p', sourceMessageId: 'routine-second', trigger: 'commandReceipt', content: '' });
    owner.queue({ projectId: 'p', sourceMessageId: 'human-second', trigger: 'humanMessage', sessionKind: 'human', content: '' });
    owner.queue({ projectId: 'p', sourceMessageId: 'cancelled', trigger: 'humanMessage', sessionKind: 'human', content: '' });
    await owner.cancelQueued('p', 'cancelled', async () => 'cancelled');
    const recovery = owner.recover('p', true);
    assert.deepEqual(calls, [['coordinating', 'project']], 'the unsupported executor receives no overlapping prompt');
    assert.equal(owner.activities('p').length, 1);
    assert.equal(owner.activity('p').sessionKind, 'project');
    held.resolve();
    assert.equal(await recovery, 1);
    await Promise.all(owner.pending());
    assert.deepEqual(calls, [['coordinating', 'project'], ['human', 'project'], ['human-second', 'project'],
      ['routine-first', 'project'], ['routine-second', 'project'], ['retry-human', 'project']],
      'a legacy executor keeps the human-wait priority and FIFO within each class before recovery begins');
    assert.equal(owner.busy('p'), false);
  });

  // Duplicate human commands share one execution and commit their receipt before activation.
  await assertContractCase('PM-134: human commands coalesce and commit receipts before activating exact assignments', async () => {
    const gate = Promise.withResolvers(), order = [];
    const project = { id: 'p', revision: 1, team: { manager: { id: 'm' } } };
    const owner = new HumanCommandOwner({ tenantId: 't', subjectId: 'human', active: () => true,
      attention: { recentCommandReceipts: async () => { await gate.promise; return []; } },
      commands: { dispatch: async input => { assert.equal(input.authority.actor.id, 'human'); order.push('dispatch'); return { work: { taskIds: ['task'], activations: ['exact'] }, consultations: [] }; } },
      validateQuestion: async () => {}, prepareFollowup: async () => {}, repository: async () => undefined,
      authority: () => ({ actor: { id: 'human' } }), receipt: async (_p, _s, task, status) => { order.push(status); assert.equal(task, 'task'); },
      activateWork: (_p, _s, target) => order.push(target), activateConsultation: () => assert.fail('wrong assignment'), reason: () => 'FAILED',
    });
    const message = { messageId: 'source', authorKind: 'human', authorId: 'human', humanCommand: { kind: 'task' } };
    const run = owner.dispatch(project, message);
    assert.equal(owner.dispatch(project, message), run);
    assert.equal(owner.busy('p'), true);
    await owner.dispatch(project, { ...message, messageId: 'foreign', authorId: 'other' });
    gate.resolve(); await run;
    assert.deepEqual(order, ['dispatch', 'committed', 'exact']);
    assert.equal(owner.busy('p'), false);
  });

  await assertContractCase('FR-RUNTIME-008/PM-124: a refused follow-up uses saved Task recovery and never redelivers an uncertain reply', async () => {
    const project = { id: 'p', team: { consultants: [{ id: 'worker', runtimeKind: 'claude-code-cli' }] } };
    const agent = 'worker.sub-0123456789ab';
    const state = { id: 'task', lifecycle: 'IN_PROGRESS', waitKind: 'NONE', assignmentGeneration: 3,
      assignments: [{ active: true, owner: { kind: 'agent', id: agent } }] };
    const deadline = '2026-12-15T05:30:00.000Z';
    const cause = 'PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED';
    for (const human of [false, true]) {
      const wake = Promise.withResolvers(), receipts = new Map(), alerts = [], resumed = [], calls = [];
      let now = '2026-12-15T04:30:00.000Z';
      const providerWaits = new ProviderSessionWaits({ now: () => now, changed: () => {}, record: async () => {},
        waitUntil: async () => wake.promise });
      const owner = new ConsultantResponseOwner({ tenantId: 't', subjectId: 'u', active: () => true,
        providerWaits, slots: new SubagentTurnSlots(),
        workExecutor: { continue: async ({ targetAgentId }) => {
          calls.push(targetAgentId);
          throw new ExecutionFailureError({ version: 1, cause, stage: 'execution', effect: 'uncertain', recovery: 'reconcile',
            providerResetAt: deadline, identity: { taskId: 'task', attemptId: 'existing' } });
        } },
        consultantResponseDeliveries: { read: async id => receipts.get(id),
          settle: async (receipt, authority) => receipts.set(receipt.sourceMessageId, { ...receipt, actor: authority.actor }) },
        interruptedWorkItems: { read: async () => state }, managerAttention: { recordPending: async () => alerts.push('attention') },
        managerJiraAuthority: () => ({}), consultantResponseDeliveryAuthority: () => ({ actor: { kind: 'agent', id: 'lead' } }),
        managerAttentionAuthority: () => ({}), validateManagerConsultantResponse: async () => state,
        recordHumanCommandReceipt: async () => alerts.push('rejected'),
        queueManagerTurn: () => alerts.push('retry'), safeReasonCode: error => error.message, diagnostic: async () => {},
        reconcileRuntime: async (selected, id) => {
          assert.equal(owner.busy('p'), false);
          providerWaits.defer(selected, agent, id, 3, async () => { resumed.push(id); });
        } });
      const input = { project, ...(human ? { decisionAuthority: 'human' } : {}), sourceMessageId: 'source',
        responseMessageId: 'reply', content: 'Continue.', response: { agentId: 'worker', workItemId: 'task', clientRef: 'ref', expectedVersion: 1 } };
      owner.queue(input);
      await Promise.all(owner.pending());
      assert.equal(receipts.get('reply').status, 'failed', 'the original uncertain attempt never claims a successful delivery');
      assert.equal(receipts.get('reply').reasonCode, cause);
      assert.equal(receipts.get('reply').actor.kind, human ? 'user' : 'agent');
      assert.deepEqual(providerWaits.decision(project, state), { usageLimit: 'provider', providerResetAt: deadline });
      owner.queue(input);
      await Promise.all(owner.pending());
      assert.deepEqual(resumed, []);
      now = deadline;
      wake.resolve(true);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(calls, [agent]);
      assert.deepEqual(resumed, [], 'an invoked answer cannot be retried on the timer');
      assert.deepEqual(alerts, []);
    }
  });

  await assertContractCase('FR-RUNTIME-008: a new reply waits outside slots and preserves its own delivery receipt', async () => {
    const project = { id: 'p', team: { consultants: [{ id: 'worker', runtimeKind: 'claude-code-cli' }] } };
    const agent = 'worker.sub-0123456789ab';
    const state = { id: 'task', lifecycle: 'IN_PROGRESS', waitKind: 'NONE', assignmentGeneration: 3,
      assignments: [{ active: true, owner: { kind: 'agent', id: agent } }] };
    const deadline = '2026-12-15T05:30:00.000Z';
    const wake = Promise.withResolvers(), receipts = new Map(), calls = [];
    let now = '2026-12-15T04:30:00.000Z';
    const providerWaits = new ProviderSessionWaits({ now: () => now, changed: () => {}, record: async () => {},
      waitUntil: async () => wake.promise });
    providerWaits.observe(project, agent, deadline);
    const slots = new SubagentTurnSlots();
    const owner = new ConsultantResponseOwner({ tenantId: 't', subjectId: 'u', active: () => true,
      managerJiraAuthority: () => ({}),
      interruptedWorkItems: { read: async () => ({ ...state, titleRef: "task:Render the scene in Blender" }) },
      providerWaits, slots: { run: (...args) => {
        assert.deepEqual(args[4], ["host-work:gpu"], "resumed turns retain the saved assignment's resource fence");
        calls.push('slot');
        return slots.run(...args);
      } },
      workExecutor: { continue: async ({ sourceMessageId }) => { calls.push(sourceMessageId); } },
      consultantResponseDeliveries: { read: async id => receipts.get(id),
        settle: async receipt => receipts.set(receipt.sourceMessageId, receipt.status) },
      consultantResponseDeliveryAuthority: () => ({}), validateManagerConsultantResponse: async () => state,
      safeReasonCode: error => error.message, diagnostic: async () => {} });
    for (const id of ['one', 'two', 'two', 'three']) {
      owner.queue({ project, sourceMessageId: 'source', responseMessageId: id, content: 'Continue.',
        response: { agentId: 'worker', workItemId: 'task', clientRef: id, expectedVersion: 1 } });
    }
    await Promise.all(owner.pending());
    assert.equal(providerWaits.resetAt(project, state), deadline);
    assert.deepEqual(calls, []);
    receipts.set('three', 'superseded');
    now = deadline;
    wake.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(owner.pending());
    assert.deepEqual(calls, ['slot', 'one', 'slot', 'two']);
    assert.equal(receipts.get('one'), 'delivered');
    assert.equal(receipts.get('two'), 'delivered');
    assert.equal(receipts.get('three'), 'superseded');
  });

  // Consultant follow-ups consult the delivery receipt before repeating an effect.
  await assertContractCase('PM-124: consultant delivery uses the durable receipt before repeating a queued follow-up', async () => {
    const gate = Promise.withResolvers(), invoked = Promise.withResolvers(), receipts = new Map();
    let executions = 0;
    const owner = new ConsultantResponseOwner({ tenantId: 't', subjectId: 'u',
      workExecutor: { continue: async () => { executions++; invoked.resolve(); await gate.promise; } }, slots: new SubagentTurnSlots(),
      consultantResponseDeliveries: { read: async id => receipts.get(id), settle: async receipt => { receipts.set(receipt.sourceMessageId, receipt); } },
      interruptedWorkItems: { read: async () => undefined }, managerAttention: { recordPending: async () => assert.fail('unexpected failure') },
      managerJiraAuthority: () => ({}), consultantResponseDeliveryAuthority: () => ({}), managerAttentionAuthority: () => ({}),
      validateManagerConsultantResponse: async () => ({ id: 'task' }), recordHumanCommandReceipt: async () => {},
      queueManagerTurn: () => {}, safeReasonCode: () => 'FAILED', diagnostic: async () => {},
    });
    const input = { project: { id: 'p' }, sourceMessageId: 'source', responseMessageId: 'reply', content: 'continue',
      response: { agentId: 'a', workItemId: 'task', clientRef: 'ref', expectedVersion: 1 } };
    owner.queue(input); owner.queue(input);
    await invoked.promise;
    assert.equal(owner.busy('p'), true);
    gate.resolve(); await Promise.all(owner.pending());
    assert.equal(executions, 1);
    assert.equal(receipts.get('reply').status, 'delivered');
    assert.equal(owner.busy('p'), false);
  });

  await assertContractCase('P10QUEUES-01/ADR-382/PM-124: a start waiting for its slot goes ahead after bookkeeping changes, not after a handover or a redefined Task', async () => {
    const project = { id: 'p', revision: 1, team: { manager: { id: 'm' }, consultants: [{ id: 'a' }] } };
    const subagent = 'a.sub-000000000001';
    const queued = { id: 'task', projectId: 'p', lifecycle: 'IN_PROGRESS', waitKind: 'NONE', attention: 'NORMAL', reconciliationRequired: false,
      version: 3, assignmentGeneration: 1, assignments: [{ active: true, generation: 1, owner: { kind: 'agent', id: subagent } }], links: [],
      executionContract: { action: 'work', acceptanceCriteria: ['Works'] }, descriptionRef: 'description:task', titleRef: 'title:task',
      kind: 'implementation', planTask: { planVersionId: 'plan', taskId: 'task' }, classification: ['internal'], aclSnapshotId: 'acl', priority: 'P2' };
    let current = queued;
    let isCurrent;
    const replays = [];
    const fixture = (readAtVersion) => new TaskActivationOwner({ tenantId: 't', now: () => '2026-10-08T12:00:00Z', digest: value => value,
      commands: { automatedWorkGroups: async () => [{ managerId: 'm', sourceMessageId: 'request', workItemIds: ['task'] }],
        activate: async () => assert.fail('the fake activation journal owns execution') },
      managedTaskActivations: { run: async (input) => { isCurrent = input.isCurrent; return { status: 'inactive' }; } },
      slots: new SubagentTurnSlots(), interruptedWorkItems: { read: async () => current, ...(readAtVersion === undefined ? {} : { readAtVersion }) },
      managerAttention: { recordPending: async () => assert.fail('an inactive start tells nobody') },
      managerJiraAuthority: () => ({}), managerAttentionAuthority: () => ({}), refreshTaskContext: async value => value,
      project: async () => project, active: () => true, recordHumanCommandReceipt: async () => assert.fail('not a human command'),
      queueManagerTurn: () => {}, safeReasonCode: error => error.message, diagnostic: async () => {},
    });
    const start = async (activationOwner) => {
      activationOwner.queue({ project, sourceMessageId: 'request', activation: { dispatch: { targetAgentId: subagent, workItemId: 'task' }, authority: {},
        taskContext: { workItemVersion: 3, workItemId: 'task', assignmentGeneration: 1, scope: { planVersionId: 'plan', taskId: 'task' },
          requirementRefs: [], acceptanceCriteriaRefs: [], executionContract: { action: 'work' } } } });
      await Promise.all(activationOwner.pending());
    };
    await start(fixture(async (_id, version) => { replays.push(version); return version === 3 ? queued : undefined; }));
    assert.equal(await isCurrent(), true, 'the Task at the version its start was queued for');
    current = { ...queued, version: 4, priority: 'P0' };
    assert.equal(await isCurrent(), true, "a new priority is Orchestra's bookkeeping and no longer drops the start");
    current = { ...queued, version: 5, priority: 'P1', links: [{ kind: 'relates_to', hard: false, sourceId: 'task', targetId: 'other' }] };
    assert.equal(await isCurrent(), true);
    assert.deepEqual(replays, [3], 'the queued version is replayed once per start');
    current = { ...queued, version: 5, executionContract: { ...queued.executionContract, acceptanceCriteria: ['Something else'] } };
    assert.equal(await isCurrent(), false, 'a Task the Agent redefined stops the start');
    current = { ...queued, version: 5, assignmentGeneration: 2, assignments: [{ active: true, generation: 2, owner: { kind: 'agent', id: subagent } }] };
    assert.equal(await isCurrent(), false, 'a handover stops it; the new assignment has its own start');
    current = { ...queued, version: 4, waitKind: 'APPROVAL', attention: 'NEEDS_INPUT', waitReasonRef: 'reason:wait' };
    assert.equal(await isCurrent(), false, 'a wait still holds it');
    // Without a way to replay the queued version, a changed version still stops the start, as before.
    current = queued;
    await start(fixture(undefined));
    current = { ...queued, version: 4, priority: 'P0' };
    assert.equal(await isCurrent(), false);
  });
}
