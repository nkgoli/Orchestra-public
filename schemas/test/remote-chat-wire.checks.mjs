/** FR-REMOTE-010/UI-174: remote envelopes carry bounded main-chat data and never caller-selected authority. */
import assert from 'node:assert/strict';
import { parseChatImageGallery, parseChatImageChunk } from '../wire/chat-images.mjs';
import {
  parseRemoteChatRequest, parseRemoteChatDelivery, parseRemoteChatSession,
  parseRemoteChatSnapshot, parseRemoteChatHistory, parseRemoteChatComputerSessions,
} from '../wire/remote-chat.mjs';
import { parseRemoteChatAccess } from '../wire/remote-chat-access.mjs';
import { assertContractCase } from '../../testkit/scenarios/contract-case.mjs';

/** Construct a service-authored main-channel entry with no tool or provider internals. */
function message(eventId = 'event-1') {
  return {
    kind: 'message', eventId, messageId: `message-${eventId}`, channelId: 'main',
    committedAt: '2026-10-03T00:00:00.000Z', reconcilesProvisionalIds: [],
    author: { kind: 'human', displayName: 'Owner' }, body: 'Continue the local work.',
  };
}

/** Supply only the paired main chat; every unrelated desktop surface is absent. */
function snapshot() {
  return {
    version: 1,
    projection: {
      loadedProjectId: 'project-a', projectName: 'Local project', projectRevision: 1, active: true,
      scope: { organization: 'local', environment: 'local', projectId: 'project-a',
        projectName: 'Local project', dataClassification: 'private', authorizationGeneration: 'grant-1' },
      selectedChannelId: 'main', selectedChannelVersion: 1,
      committed: [message()], committedHistory: { hasEarlier: false }, provisional: [],
    },
  };
}

/** Verify authority exclusion, schema bounds, detached projections and existing chat semantics. */
export async function verifyContract() {
  await assertContractCase('UI-174/NFR-COMP-001/NFR-SEC-001: image catalogs preserve counts and order while bounded chunks exclude paths and URLs', () => {
    const image = { imageId: 'image-1', position: 1, safeName: 'image-1.png', mediaType: 'image/png',
      byteLength: 3, contentDigest: 'a'.repeat(64) };
    const gallery = { galleryId: 'gallery-a', totalCount: 1, images: [image] };
    const input = { ...snapshot(), projection: { ...snapshot().projection, chatImageGallery: gallery } };
    assert.deepEqual(parseRemoteChatSnapshot(input).projection.chatImageGallery, gallery);
    assert.equal(parseRemoteChatRequest({ requestId: 'read-image', operation: 'image', payload: { imageId: 'image-1', offset: 0 } }).operation, 'image');
    assert.throws(() => parseChatImageGallery({ ...gallery, totalCount: 2 }), /CHAT_IMAGE_GALLERY_INVALID/);
    assert.throws(() => parseChatImageGallery({ ...gallery, images: [{ ...image, position: 2 }] }), /CHAT_IMAGE_GALLERY_INVALID/);
    assert.throws(() => parseChatImageGallery({ ...gallery, totalCount: 2, images: [image, { ...image, position: 2 }] }), /CHAT_IMAGE_GALLERY_INVALID/);
    for (const unsafe of ['../image.png', 'folder/image.png', 'C:\\image.png', '\u0000image.png']) {
      assert.throws(() => parseChatImageGallery({ ...gallery, images: [{ ...image, safeName: unsafe }] }), /CHAT_IMAGE_GALLERY_INVALID/);
    }
    assert.throws(() => parseChatImageGallery({ ...gallery, images: [{ ...image, url: 'https://example.test/image.png' }] }), /CHAT_IMAGE_GALLERY_INVALID/);
    assert.deepEqual(parseChatImageGallery({ ...gallery, totalCount: 0, images: [] }).images, []);
    const chunk = { imageId: image.imageId, mediaType: image.mediaType, byteLength: 3,
      contentDigest: image.contentDigest, offset: 0, nextOffset: 3, complete: true, base64: 'AQID' };
    assert.deepEqual(parseChatImageChunk(chunk), chunk);
    assert.equal(parseChatImageChunk({ ...chunk, byteLength: 4, complete: false }).nextOffset, 3);
    for (const change of [{ nextOffset: 2 }, { complete: false }, { offset: 3 }, { base64: 'invalid' },
      { base64: 'AQID'.repeat(262145) }, { mediaType: 'image/svg+xml' }, { path: '../image.png' }]) {
      assert.throws(() => parseChatImageChunk({ ...chunk, ...change }), /CHAT_IMAGE_CHUNK_INVALID/);
    }
    assert.equal(parseChatImageChunk({ ...chunk, byteLength: 1, nextOffset: 1, base64: 'AQ==' }).complete, true);
  });
  await assertContractCase('FR-REMOTE-010/NFR-SEC-001: remote operations preserve command fences and reject authority injection', () => {
    const request = { requestId: 'request-1', operation: 'send',
      payload: { expectedVersion: 1, idempotencyKey: 'original-command-key', content: 'Hello' } };
    assert.deepEqual(parseRemoteChatRequest(request), request);
    for (const field of ['projectId', 'sessionId', 'url', 'path', 'headers', 'localSessionToken']) {
      assert.throws(() => parseRemoteChatRequest({ ...request, [field]: 'forbidden' }), /REMOTE_CHAT_WIRE_INVALID/u);
    }
    assert.throws(() => parseRemoteChatRequest({ ...request, operation: 'shell' }), /REMOTE_CHAT_WIRE_INVALID/u);
    assert.throws(() => parseRemoteChatRequest({ ...request, requestId: '../escape' }), /REMOTE_CHAT_WIRE_INVALID/u);
    assert.throws(() => parseRemoteChatDelivery({ ...request, sessionId: 'session-1', projectId: 'project-a', expiresAt: -1 }), /REMOTE_CHAT_WIRE_INVALID/u);
    assert.throws(() => parseRemoteChatSession({ sessionId: 'session-1', sessionToken: 'short',
      computerId: 'computer-1', installationId: 'installation-1', projectId: 'project-a', expiresAt: 1000 }), /REMOTE_CHAT_WIRE_INVALID/u);
  });
  await assertContractCase('UI-174/UI-152/NFR-SEC-001: remote snapshot publishes only the scoped main chat', () => {
    const input = snapshot();
    const parsed = parseRemoteChatSnapshot(input);
    parsed.projection.committed[0].body = 'detached';
    assert.equal(input.projection.committed[0].body, 'Continue the local work.');
    for (const field of ['memoryInspector', 'workspaceTeam', 'providerAccounts', 'workHierarchy', 'gitChanges']) {
      const invalid = snapshot(); invalid.projection[field] = {};
      assert.throws(() => parseRemoteChatSnapshot(invalid), /REMOTE_CHAT_WIRE_INVALID/u);
    }
    const crossProject = snapshot(); crossProject.projection.scope.projectId = 'other';
    assert.throws(() => parseRemoteChatSnapshot(crossProject), /REMOTE_CHAT_SCOPE_INVALID/u);
    const crossChannel = snapshot(); crossChannel.projection.committed[0].channelId = 'other';
    assert.throws(() => parseRemoteChatSnapshot(crossChannel), /REMOTE_CHAT_SCOPE_INVALID/u);
    const duplicate = snapshot(); duplicate.projection.committed.push(message());
    assert.throws(() => parseRemoteChatSnapshot(duplicate));
  });
  await assertContractCase('UI-120/NFR-COMP-001: remote history reuses committed entry and cursor semantics', () => {
    const page = { requestId: 'history-1', correlationId: 'correlation-1',
      messages: [message()], history: { hasEarlier: true, before: 'cursor-1' } };
    assert.deepEqual(parseRemoteChatHistory(page), page);
    assert.throws(() => parseRemoteChatHistory({ ...page, history: { hasEarlier: true } }));
    assert.throws(() => parseRemoteChatHistory({ ...page, messages: [message(), message()] }));
    const invalid = message(); delete invalid.author;
    assert.throws(() => parseRemoteChatHistory({ ...page, messages: [invalid] }), /REMOTE_CHAT_WIRE_INVALID/u);
  });
  await assertContractCase('UI-174/UI-165/NFR-COMP-001: optional progress carries only public profile and Task fields', () => {
    const input = snapshot();
    assert.equal(parseRemoteChatSnapshot(input).projection.agentProgress, undefined);
    input.projection.agentProgress = { asOfPosition: '7', rosterCount: 1, activeAgentCount: 1, agents: [{
      id: 'builder', name: 'Builder', role: 'Developer', responsibility: 'consultant', status: 'working', activeTaskCount: 1,
      tasks: [{ id: 'task-1', key: 'TASK-1', title: 'Build', state: 'IN_PROGRESS', attention: 'NORMAL', execution: 'running' }],
      narrative: [], narrativeTruncated: false,
      liveStream: [{ streamId: 'stream-1', committedAt: '2026-10-03T00:00:00.000Z', kind: 'publicCommentary', body: 'Checking the view.' }],
      liveStreamTruncated: false,
    }] };
    assert.deepEqual(parseRemoteChatSnapshot(input), input);
    input.projection.agentProgress.agents[0].color = '#7ea8ee';
    assert.equal(parseRemoteChatSnapshot(input).projection.agentProgress.agents[0].color, '#7ea8ee');
    const wrongCount = structuredClone(input); wrongCount.projection.agentProgress.rosterCount = 2;
    assert.throws(() => parseRemoteChatSnapshot(wrongCount), /REMOTE_CHAT_PROGRESS_INVALID/u);
    const duplicateTask = structuredClone(input); duplicateTask.projection.agentProgress.agents[0].tasks.push(duplicateTask.projection.agentProgress.agents[0].tasks[0]);
    duplicateTask.projection.agentProgress.agents[0].activeTaskCount = 2;
    assert.throws(() => parseRemoteChatSnapshot(duplicateTask), /REMOTE_CHAT_PROGRESS_INVALID/u);
    const invalidExecution = structuredClone(input); invalidExecution.projection.agentProgress.agents[0].tasks[0].state = 'READY';
    assert.throws(() => parseRemoteChatSnapshot(invalidExecution), /REMOTE_CHAT_PROGRESS_INVALID/u);
    for (const field of ['control', 'workingOutput', 'providerAccounts', 'workspaceRoot']) {
      const invalid = structuredClone(input); invalid.projection.agentProgress.agents[0][field] = {};
      assert.throws(() => parseRemoteChatSnapshot(invalid), /REMOTE_CHAT_WIRE_INVALID/u);
    }
    const taskControl = structuredClone(input); taskControl.projection.agentProgress.agents[0].tasks[0].control = {};
    assert.throws(() => parseRemoteChatSnapshot(taskControl), /REMOTE_CHAT_WIRE_INVALID/u);
    const rawModel = structuredClone(input); rawModel.projection.agentProgress.agents[0].liveStream[0].kind = 'modelOutput';
    assert.throws(() => parseRemoteChatSnapshot(rawModel), /REMOTE_CHAT_WIRE_INVALID/u);
    const fullReply = structuredClone(input); fullReply.projection.agentProgress.agents[0].liveStream[0].kind = 'assistantVisible';
    assert.throws(() => parseRemoteChatSnapshot(fullReply), /REMOTE_CHAT_WIRE_INVALID/u);
    const toolMetadata = structuredClone(input); toolMetadata.projection.agentProgress.agents[0].liveStream[0].toolName = 'raw-command';
    assert.throws(() => parseRemoteChatSnapshot(toolMetadata), /REMOTE_CHAT_WIRE_INVALID/u);
  });
  await assertContractCase('ADR-368/FR-REMOTE-010/NFR-SEC-001: a computer\'s session list names each session once and carries no credential', () => {
    const listing = { sessions: [{ sessionId: 'session-1', projectId: 'project-a', expiresAt: 3_600_000, pairedAt: 1_000 },
      { sessionId: 'session-2', projectId: 'project-b', expiresAt: 3_600_000 }] };
    assert.deepEqual(parseRemoteChatComputerSessions(listing), listing);
    assert.deepEqual(parseRemoteChatComputerSessions({ sessions: [] }).sessions, []);
    assert.throws(() => parseRemoteChatComputerSessions({ sessions: [listing.sessions[0], listing.sessions[0]] }), /REMOTE_CHAT_WIRE_INVALID/u);
    for (const field of ['sessionToken', 'computerToken', 'pairingToken', 'installationId']) {
      assert.throws(() => parseRemoteChatComputerSessions({ sessions: [{ ...listing.sessions[0], [field]: 'x'.repeat(43) }] }), /REMOTE_CHAT_WIRE_INVALID/u);
    }
    assert.throws(() => parseRemoteChatComputerSessions({ sessions: [{ ...listing.sessions[0], pairedAt: -1 }] }), /REMOTE_CHAT_WIRE_INVALID/u);
  });
  await assertContractCase('ADR-368/UI-174/NFR-SEC-001: phone access names the key only by its vault reference, and its link and times are well formed', () => {
    const key = { credentialRef: '6f1c2a8e-0b7d-4c3e-9a21-5d4f3b2c1a09', vaultVersion: 1 };
    const link = `https://chat.example.com/chat.html#pairingToken=${'p'.repeat(43)}`;
    const view = (access, extra = {}) => ({ version: 3, gatewayOrigin: 'https://chat.example.com', key, keyStorage: 'available', access, ...extra });
    const on = { state: 'on', projectId: 'project-a', connected: true, settingsChanged: false,
      pairing: { pairingUrl: link, expiresAt: '2026-10-06T12:02:00.000Z' },
      phones: [{ sessionId: 'session-1', pairedAt: '2026-10-06T12:00:30.000Z', expiresAt: '2026-10-06T13:00:30.000Z' }] };
    for (const access of [{ state: 'off' }, { state: 'starting', projectId: 'project-a' }, on,
      { state: 'on', projectId: 'project-a', connected: false, settingsChanged: true },
      ...['keyRefused', 'keyUnavailable', 'serverUnreachable', 'serverRestarted', 'projectUnavailable']
        .map((reason) => ({ state: 'stopped', projectId: 'project-a', reason }))]) {
      assert.deepEqual(parseRemoteChatAccess(view(access)), view(access));
    }
    assert.deepEqual(parseRemoteChatAccess({ version: 0, keyStorage: 'unavailable', access: { state: 'off' } }).access, { state: 'off' });
    const parsed = parseRemoteChatAccess(view(on));
    parsed.access.phones[0].sessionId = 'detached';
    assert.equal(on.phones[0].sessionId, 'session-1');
    const invalid = [
      view(on, { enrollmentKey: 'k'.repeat(43) }),
      view(on, { key: { ...key, secret: 'k'.repeat(43) } }),
      view(on, { key: { ...key, credentialRef: 'gateway-key' } }),
      view(on, { gatewayOrigin: 'https://chat.example.com/path' }),
      view(on, { gatewayOrigin: 'ftp://chat.example.com' }),
      view({ ...on, pairing: { ...on.pairing, pairingUrl: 'https://chat.example.com/chat.html?pairingToken=abc' } }),
      view({ ...on, pairing: { ...on.pairing, expiresAt: 'soon' } }),
      view({ ...on, phones: [{ ...on.phones[0], pairedAt: 'earlier' }] }),
      view({ ...on, phones: [on.phones[0], on.phones[0]] }),
      view({ ...on, phones: [{ ...on.phones[0], sessionToken: 's'.repeat(43) }] }),
      view({ state: 'stopped', projectId: 'project-a', reason: 'unknown' }),
      view({ state: 'starting' }),
      view({ state: 'off', projectId: 'project-a' }),
    ];
    for (const value of invalid) assert.throws(() => parseRemoteChatAccess(value), /REMOTE_CHAT_ACCESS_INVALID/u);
  });
}
