/** Cockpit view-cache contracts for revision isolation, coalescing and bounded eviction. */

import assert from 'node:assert/strict';
import { CockpitReadModels, cockpitInvalidatedViews } from '../../../dist/application/cockpit-read-models.js';
import { assertContractCase } from '../../../../testkit/scenarios/contract-case.mjs';

/** Verify independent view revisions and failure-safe concurrent rebuilds using in-memory builders. */
export async function verifyContract() {
  await assertContractCase('NFR-PERF-001/UI-106: unrelated chat revisions do not rebuild project work or dashboard views', async () => {
    const models = new CockpitReadModels(8);
    const built = new Map();
    /** Read or construct one project/view revision while counting actual builds. */
    const load = (project, view, revision) => models.read(project, view, revision, () => {
      const key = `${project}:${view}`;
      built.set(key, (built.get(key) ?? 0) + 1);
      return { revision, project };
    });
    for (let chat = 0; chat < 20; chat += 1) {
      await load('current', 'chat', String(chat));
      await load('current', 'work', 'work-1');
      await load('other', 'dashboard', 'work-2');
    }
    assert.equal(built.get('current:chat'), 20);
    assert.equal(built.get('current:work'), 1);
    assert.equal(built.get('other:dashboard'), 1);
    assert.equal(built.has('current:memory'), false);
    await load('other', 'dashboard', 'work-3');
    assert.equal(built.get('other:dashboard'), 2);
    models.forget('current');
    await load('current', 'work', 'work-1');
    assert.equal(built.get('current:work'), 2);
    assert.deepEqual(cockpitInvalidatedViews('memory_record'), ['memory']);
    assert.deepEqual(cockpitInvalidatedViews('unknown'), ['summary', 'memory', 'review', 'output']);
  });
  await assertContractCase('UI-106: concurrent reads coalesce and an older failure cannot evict a newer revision', async () => {
    const models = new CockpitReadModels(1);
    const pending = Promise.withResolvers();
    const old = models.read('p', 'work', 'one', () => pending.promise);
    const same = models.read('p', 'work', 'one', () => assert.fail('duplicate build'));
    assert.equal(old, same);
    const newest = await models.read('p', 'work', 'two', () => 'new');
    pending.reject(new Error('read failed'));
    await assert.rejects(old);
    assert.equal(await models.read('p', 'work', 'two', () => assert.fail('lost current revision')), newest);
    await models.read('q', 'work', 'one', () => 'bounded eviction');
    assert.equal(await models.read('p', 'work', 'two', () => 'rebuilt'), 'rebuilt');
  });
}
