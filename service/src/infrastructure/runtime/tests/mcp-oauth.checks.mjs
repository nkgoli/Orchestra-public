/** FR-TOOL-001/004, NFR-SEC-001: SDK OAuth, private custody, endpoint binding and lazy guidance. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { assertContractCase } from '../../../../../testkit/scenarios/contract-case.mjs';
import { FakeMcpOAuthStore, FakeMcpOAuthServer, FakeMcpSkills, FakeMcpOAuth } from '../../../../../testkit/src/fake-mcp-oauth.mjs';
import { FakeMcpConnections } from '../../../../../testkit/src/fake-mcp-connections.mjs';
import { FakeEventStore } from '../../../../../testkit/src/fake-event-store.mjs';
import { McpOAuthSession } from '../../../../dist/infrastructure/runtime/mcp-oauth-session.js';
import { EncryptedMcpOAuthStateStore } from '../../../../dist/infrastructure/runtime/mcp-oauth-state.js';
import { isPublicMcpAddress, boundedOAuthFetch } from '../../../../dist/infrastructure/runtime/mcp-oauth-network.js';
import { McpSkills } from '../../../../dist/infrastructure/runtime/mcp-skills.js';
import { HttpMcpClient } from '../../../../dist/infrastructure/runtime/http-mcp-client.js';
import { NativeMcpOAuth } from '../../../../dist/infrastructure/runtime/native-mcp-oauth.js';
import { McpConnectionService } from '../../../../dist/application/index.js';
import { buildHttpServer, registerMcpConnectionRoutes } from '../../../../dist/transport/index.js';
import { normalizeMcpUrl, MCP_SKILL_TOOLS } from '../../../../dist/domain/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

function fixture() {
  const store = new FakeMcpOAuthStore(), upstream = new FakeMcpOAuthServer(); let now = 1_000_000;
  const create = () => new McpOAuthSession({ endpoint: upstream.endpoint, redirectUrl: 'http://127.0.0.1:43000/oauth/callback', store, fetch: (input, init) => upstream.fetch(input, init), loginMs: 600_000, now: () => now });
  return { store, upstream, create, advance(ms) { now += ms; } };
}
async function signIn(session) { await session.load(); const flow = await session.start(); assert.equal(flow.status, 'waiting'); const url = new URL(flow.authorizationUrl); assert.equal(url.searchParams.get('code_challenge_method'), 'S256'); assert.equal(await session.callback(url.searchParams.get('state'), 'fixture-code'), true); assert.equal(session.status().status, 'connected'); }

export async function verifyContract() {
  await assertContractCase('OAuth: PKCE, exact state/issuer, one-use callback and no public token fields', async () => {
    const f = fixture(), session = f.create(); await session.load(); const flow = await session.start(), url = new URL(flow.authorizationUrl), state = url.searchParams.get('state');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(await session.callback('wrong-state', 'fixture-code'), false);
    assert.equal(await session.callback(state), false, 'an incomplete callback does not consume the valid flow');
    assert.equal(await session.callback(state, 'fixture-code', 'https://other.fixture.test'), false);
    assert.equal(f.upstream.exchanges, 0);
    assert.equal(await session.callback(state, 'fixture-code', f.upstream.issuer), true);
    assert.equal(await session.callback(state, 'fixture-code'), false);
    assert.equal(f.upstream.exchanges, 1); assert.equal(session.status().status, 'connected');
    assert.equal(f.store.state.tokens.issuer, f.upstream.issuer);
    assert.equal(f.store.state.client.issuer, f.upstream.issuer);
    assert.ok(!JSON.stringify(session.status()).includes('private-'));
  });
  await assertContractCase('OAuth: persisted issuer-stamped registration and tokens survive adapter restart; refresh is single-flight', async () => {
    const f = fixture(); await signIn(f.create()); const before = structuredClone(f.store.state), restarted = f.create(); await restarted.load();
    assert.equal(await restarted.accessToken(), before.tokens.access_token); assert.equal(f.upstream.registrations, 1);
    f.advance(121_000);
    const tokens = await Promise.all([restarted.accessToken(), restarted.accessToken(), restarted.accessToken()]);
    assert.deepEqual(tokens, ['private-access-1', 'private-access-1', 'private-access-1']); assert.equal(f.upstream.refreshes, 1);
    assert.equal(f.store.state.tokens.refresh_token, 'private-refresh-1'); assert.deepEqual(f.store.state.client, before.client);
    await restarted.rejectToken(before.tokens.access_token);
    assert.equal(await restarted.accessToken(), 'private-access-1'); assert.equal(f.upstream.refreshes, 1, 'late rejection of the old token does not cause another refresh');
  });
  await assertContractCase('OAuth: registration-less providers use the supplied client identity; missing identity is actionable', async () => {
    const f = fixture(); f.upstream.dynamicRegistration = false; const session = f.create(); await session.load();
    assert.equal((await session.start()).code, 'MCP_OAUTH_CLIENT_REGISTRATION_REQUIRED');
    const flow = await session.start('orchestra-registered-client'); assert.equal(flow.status, 'waiting'); assert.equal(new URL(flow.authorizationUrl).searchParams.get('client_id'), 'orchestra-registered-client'); assert.equal(f.upstream.registrations, 0);
  });
  await assertContractCase('OAuth: WWW-Authenticate metadata overrides are followed without an MCP write', async () => {
    const f = fixture(), original = f.upstream.fetch, calls = [], metadata = 'https://mcp.fixture.test/custom/resource-metadata';
    f.upstream.fetch = async (input, init) => { calls.push({ url: String(input), method: init?.method ?? 'GET' });
      if (String(input) === f.upstream.endpoint) return new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${metadata}"` } });
      if (String(input) === metadata) return Response.json({ resource: 'https://mcp.fixture.test/mcp', authorization_servers: [f.upstream.issuer] });
      return original(input, init);
    };
    const session = f.create(); await session.load(); assert.equal((await session.start()).status, 'waiting');
    assert.ok(calls.some(call => call.url === metadata)); assert.ok(calls.filter(call => call.url === f.upstream.endpoint).every(call => call.method === 'GET'));
    assert.equal(f.store.state.discovery.resourceMetadataUrl, metadata);
  });
  await assertContractCase('OAuth: a temporary refresh outage preserves credentials and recovers on the next request', async () => {
    const f = fixture(), session = f.create(); await signIn(session); f.advance(121_000); const original = f.upstream.fetch;
    f.upstream.fetch = async (input, init) => String(input).endsWith('/token') ? Response.json({ error: 'temporarily_unavailable' }, { status: 503 }) : original(input, init);
    await assert.rejects(session.accessToken(), /MCP_OAUTH_CONNECTION_UNAVAILABLE/); assert.ok(f.store.state.tokens.refresh_token);
    f.upstream.fetch = original; assert.equal(await session.accessToken(), 'private-access-1'); assert.equal(f.upstream.registrations, 1);
  });
  await assertContractCase('OAuth: expired/cancelled consent cannot exchange a code; plain PKCE is refused', async () => {
    const f = fixture(), session = f.create(); await session.load(); const flow = await session.start(), state = new URL(flow.authorizationUrl).searchParams.get('state');
    f.advance(600_001); assert.equal(session.status().status, 'expired'); assert.equal(await session.callback(state, 'fixture-code'), false);
    const next = await session.start(); await session.cancel(); assert.equal(await session.callback(new URL(next.authorizationUrl).searchParams.get('state'), 'fixture-code'), false); assert.equal(f.upstream.exchanges, 0);
    const noPkce = fixture(); noPkce.upstream.pkce = false; const weak = noPkce.create(); await weak.load(); assert.equal((await weak.start()).code, 'MCP_OAUTH_PKCE_REQUIRED');
  });
  await assertContractCase('OAuth: cancelling during exchange prevents late token resurrection', async () => {
    const f = fixture(), session = f.create(); await session.load(); const flow = await session.start();
    let release, entered; const gate = new Promise(resolve => { release = resolve; }), entry = new Promise(resolve => { entered = resolve; });
    f.upstream.responseGate = gate;
    const original = f.upstream.fetch;
    f.upstream.fetch = async (input, init) => { if (String(input).endsWith('/token')) entered(); return original(input, init); };
    const completion = session.callback(new URL(flow.authorizationUrl).searchParams.get('state'), 'fixture-code'); await entry;
    const cancelled = session.cancel(); release(); await Promise.all([completion, cancelled]);
    assert.equal(session.status().status, 'cancelled'); assert.equal(f.store.state.tokens, undefined);
  });
  await assertContractCase('OAuth: private state is authenticated ciphertext, bound to account and full endpoint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orchestra-oauth-')), id = '00000000-0000-4000-8000-000000000001'; let released = false;
    const key = Buffer.alloc(32, 17), store = new EncryptedMcpOAuthStateStore(root, id, key, 'https://mcp.test/mcp?project_ref=a', async () => { released = true; });
    try {
      await store.save({ tokens: { access_token: 'private-access', token_type: 'Bearer', issuer: 'https://auth.test' }, redirectPort: 43000 });
      assert.equal((await store.read()).tokens.access_token, 'private-access');
      assert.ok(!(await readFile(join(root, `${id}.bin`))).includes(Buffer.from('private-access')));
      const wrong = new EncryptedMcpOAuthStateStore(root, id, Buffer.alloc(32, 17), 'https://mcp.test/mcp?project_ref=b', async () => {});
      await assert.rejects(wrong.read(), /MCP_OAUTH_STORE_INVALID/); await wrong.close();
      await link(join(root, `${id}.bin`), join(root, 'alias')); await assert.rejects(store.read(), /MCP_OAUTH_STORE_INVALID/);
      await store.close(); assert.equal(released, true); assert.ok(key.every(byte => byte === 0));
    } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase('OAuth: credential-bearing endpoints/private destinations and oversized metadata are rejected', async () => {
    const endpoint = 'https://mcp.supabase.com/mcp?project_ref=fixture&features=docs%2Cdatabase'; assert.equal(normalizeMcpUrl(endpoint), endpoint);
    for (const value of ['https://x/mcp?api_key=secret', 'https://x/mcp?access_token=secret', 'https://u:p@x/mcp', 'https://x/mcp#fragment', 'https://x/' + '界'.repeat(600)]) assert.throws(() => normalizeMcpUrl(value));
    for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1']) assert.equal(isPublicMcpAddress(ip), false, ip);
    assert.equal(isPublicMcpAddress('8.8.8.8'), true); assert.equal(isPublicMcpAddress('2606:4700:4700::1111'), true);
    await assert.rejects(boundedOAuthFetch(async () => new Response('x'.repeat(1024 * 1024 + 1)))('https://fixture.test'), /MCP_OAUTH_METADATA_LIMIT/);
    const f = fixture(); f.upstream.fetch = async () => { throw new Error('MCP_OAUTH_PRIVATE_UPSTREAM_TEXT'); }; const session = f.create(); await session.load();
    assert.equal((await session.start()).code, 'MCP_OAUTH_SIGN_IN_FAILED'); assert.ok(!JSON.stringify(session.status()).includes('PRIVATE_UPSTREAM_TEXT'), 'upstream text cannot masquerade as a public reason code');
  });
  await verifySkills();
  await verifyAuthority();
}

async function verifyAuthority() {
  await assertContractCase('OAuth: stable account leases deduplicate starts, reject endpoint drift and recover dead workers before MCP dispatch', async () => {
    let creates = 0, launches = 0, closures = 0, fail = false, ids = 0, workerAlive = true; const diagnostics = [];
    const account = { credentialRef: '00000000-0000-4000-8000-000000000001', vaultVersion: 1 };
    const launcher = { async createMcpOAuthAccount() { creates++; return account; }, async launch() { launches++; return { processId: 1, routeToken: 'fixture', baseUrl: `http://127.0.0.1:${43000 + launches}/v1`, async close() { closures++; } }; } };
    const oauth = new NativeMcpOAuth({ launcher, lock: { executable: 'C:\\fixture\\runner.exe', sha256: 'a'.repeat(64) }, isAlive: () => workerAlive, now: () => 1000, nextId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`, diagnostics: { async record(event) { diagnostics.push(event); } }, fetch: async () => { if (fail) { fail = false; throw new Error('offline'); } return Response.json({ status: 'connected', redirectUrl: 'http://127.0.0.1:43000/oauth/callback' }); } });
    const context = { correlationId: 'fixture', configurationVersion: 1 };
    try {
      const [one, replay] = await Promise.all([oauth.start({ url: 'https://mcp.test/mcp?project_ref=a', requestId: 'same' }, context), oauth.start({ url: 'https://mcp.test/mcp?project_ref=a', requestId: 'same' }, context)]);
      assert.deepEqual(one, replay); assert.equal(creates, 1); assert.equal(launches, 1);
      await assert.rejects(oauth.start({ url: 'https://mcp.test/other', requestId: 'same' }, context), /MCP_COMMAND_CONFLICT/);
      const binding = { id: 'connection', url: 'https://mcp.test/mcp?project_ref=a', authentication: { type: 'oauth', account } };
      await oauth.open(binding, context); fail = true; workerAlive = false; const recovered = await oauth.open(binding, context); assert.equal(launches, 2); assert.ok(recovered.url.includes('43002'));
      workerAlive = true; fail = true; await assert.rejects(oauth.open(binding, context), /MCP_OAUTH_CONNECTION_UNAVAILABLE/); assert.equal(launches, 2); assert.equal(closures, 0, 'a live worker is never killed on an ambiguous control failure');
      workerAlive = false; fail = true;
      const resumed = await oauth.start({ url: binding.url, account, requestId: 'recover' }, context);
      assert.deepEqual(resumed.account, account); assert.equal(launches, 3); assert.equal(creates, 1, 'human sign-in also recovers a dead worker without rotating the account key');
      await assert.rejects(oauth.open({ ...binding, url: 'https://mcp.test/mcp?project_ref=b' }, context), /MCP_OAUTH_ACCOUNT_INVALID/);
      assert.ok(!JSON.stringify(diagnostics).includes('https://')); assert.ok(!JSON.stringify(diagnostics).includes('runner.exe'));
    } finally { await oauth.close(); assert.equal(closures, 1); }
  });
  await assertContractCase('OAuth settings: human-only, versioned, reference-only and compatible with immutable project snapshots', async () => {
    const connections = new FakeMcpConnections(), oauth = new FakeMcpOAuth(), events = new FakeEventStore(); let id = 0;
    const service = new McpConnectionService({ connections, events, ids: { nextId: () => `id:${++id}` }, clock: { now: () => '2026-11-09T00:00:00.000Z' } });
    const server = await buildHttpServer({ authenticator: { authenticate: async request => request.localSessionHeader === 'human' ? { status: 'authenticated', subject: { tenantId: 'tenant', subjectId: 'human', method: 'localSession' } } : request.authorizationHeader ? { status: 'authenticated', subject: { tenantId: 'tenant', subjectId: 'agent', method: 'agentAttempt' } } : { status: 'denied' } }, requestIds: { nextId: () => 'request' }, correlationIds: { nextId: () => 'correlation' }, registerRoutes: app => registerMcpConnectionRoutes(app, { service, oauth, authorize: () => true, fingerprint: value => value }) });
    const headers = { 'x-orchestra-session': 'human', 'idempotency-key': 'one' }, payload = { expectedVersion: 0, idempotencyKey: 'one', url: 'https://mcp.supabase.com/mcp?project_ref=fixture&features=docs%2Cdatabase' };
    try {
      assert.equal((await server.inject({ method: 'POST', url: '/settings/mcp/oauth/start', payload })).statusCode, 401);
      assert.equal((await server.inject({ method: 'POST', url: '/settings/mcp/oauth/start', headers: { authorization: 'Bearer agent' }, payload })).statusCode, 404);
      assert.equal((await server.inject({ method: 'POST', url: '/settings/mcp/oauth/start', headers, payload: { ...payload, access_token: 'forbidden' } })).statusCode, 400);
      assert.equal((await server.inject({ method: 'POST', url: '/settings/mcp/oauth/start', headers, payload: { ...payload, expectedVersion: 2 } })).statusCode, 409); assert.deepEqual(oauth.calls, []);
      const started = await server.inject({ method: 'POST', url: '/settings/mcp/oauth/start', headers, payload }); assert.equal(started.statusCode, 200, started.body);
      const saved = await server.inject({ method: 'POST', url: '/settings/mcp', headers, payload: { ...payload, enabled: true, authentication: { type: 'oauth', account: oauth.flow.account } } }); assert.equal(saved.statusCode, 200, saved.body); assert.deepEqual(saved.json().connections[0].authentication.account, oauth.flow.account);
      const malicious = await server.inject({ method: 'POST', url: '/settings/mcp', headers: { ...headers, 'idempotency-key': 'two' }, payload: { ...payload, expectedVersion: 1, idempotencyKey: 'two', enabled: true, authentication: { type: 'oauth', account: { ...oauth.flow.account, refresh_token: 'forbidden' } } } }); assert.equal(malicious.statusCode, 400);
      const signedOut = await server.inject({ method: 'POST', url: `/settings/mcp/${saved.json().connections[0].id}/oauth/sign-out`, headers: { ...headers, 'idempotency-key': 'out' }, payload: { expectedVersion: 1, idempotencyKey: 'out' } }); assert.equal(signedOut.statusCode, 200); assert.ok(oauth.calls.includes('disconnect'));
      assert.equal((await service.load({ tenantId: 'tenant', subjectId: 'human', correlationId: 'fixture' })).version, 1, 'token custody does not rewrite project/configuration identity');
    } finally { await server.close(); }
  });
}

async function verifySkills() {
  await assertContractCase('Skills: refreshing selects a new pinned revision without changing previously issued skill IDs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orchestra-skills-version-')); let current = 'a'.repeat(40);
    const one = Buffer.from('First guidance'), two = Buffer.from('Second guidance'), git = body => createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
    const catalog = new McpSkills({ cacheRoot: root, fetch: async url => {
      const value = String(url); if (value.endsWith('/commits/HEAD')) return Response.json({ sha: current });
      const body = value.includes('a'.repeat(40)) ? one : two;
      if (value.includes('/git/trees/')) return Response.json({ tree: [{ type: 'blob', mode: '100644', path: 'skills/guide/SKILL.md', sha: git(body), size: body.length }] });
      return new Response(body);
    } });
    const connection = { id: 'render', url: 'https://mcp.render.com/mcp' }, context = { configurationVersion: 1, correlationId: 'fixture' }, none = async () => { throw new Error('no resources'); };
    try {
      const old = (await catalog.list(connection, context, none)).skills[0]; assert.equal((await catalog.read(connection, context, { id: old.id }, none)).text, one.toString());
      current = 'b'.repeat(40); const next = (await catalog.list(connection, context, none, true)).skills[0]; assert.notEqual(next.id, old.id); assert.equal((await catalog.read(connection, context, { id: next.id }, none)).text, two.toString());
      assert.equal((await catalog.read(connection, context, { id: old.id }, none)).text, one.toString());
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase('Skills: official packs pin commits, load only requested files, retain offline cache and refuse traversal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orchestra-skills-')), commit = 'a'.repeat(40), body = Buffer.from('---\nname: fixture\n---\nUse this guidance carefully.'), blob = createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex'), calls = [];
    const connection = { id: 'supabase', url: 'https://mcp.supabase.com/mcp' }, context = { configurationVersion: 1, correlationId: 'fixture' };
    const fetch = async url => { calls.push(String(url)); if (String(url).endsWith('/commits/HEAD')) return Response.json({ sha: commit }); if (String(url).includes('/git/trees/')) return Response.json({ tree: [{ type: 'blob', mode: '100644', path: 'skills/fixture/SKILL.md', sha: blob, size: body.length }, { type: 'blob', mode: '120000', path: 'skills/link/SKILL.md', sha: blob, size: 1 }] }); return new Response(body); };
    const unavailable = async () => { throw new Error('MCP_METHOD_NOT_SUPPORTED'); };
    try {
      const catalog = new McpSkills({ cacheRoot: root, fetch }); const index = await catalog.list(connection, context, unavailable);
      assert.equal(index.skills.length, 1); assert.equal(index.skills[0].version, commit); assert.equal(calls.length, 2, 'listing downloads no skill content');
      const read = await catalog.read(connection, context, { id: index.skills[0].id }, unavailable); assert.equal(read.text, body.toString()); assert.equal(read.untrusted, true); assert.equal(calls.length, 3);
      await assert.rejects(catalog.read(connection, context, { id: index.skills[0].id, path: '../escape' }, unavailable), /MCP_SKILL_REQUEST_INVALID/);
      const restarted = new McpSkills({ cacheRoot: root, fetch: async () => { throw new Error('offline'); } });
      assert.equal((await restarted.read(connection, context, { id: index.skills[0].id }, unavailable)).text, body.toString());
      const files = await readdir(root); assert.ok(files.every(file => !file.includes('SKILL.md')));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase('Skills: server resources remain scoped, attributed and lazy; companion outages are warnings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orchestra-skills-')), catalog = new McpSkills({ cacheRoot: root, fetch: async () => { throw new Error('offline'); } }), calls = [];
    const connection = { id: 'render', url: 'https://mcp.render.com/mcp' }, context = { configurationVersion: 1, runtimeSessionId: 'one', correlationId: 'fixture' };
    const upstream = async (method, params) => { calls.push(method); if (method === 'resources/list') return { resources: [{ uri: 'skill://guide/SKILL.md', name: 'Guide/SKILL.md' }, { uri: 'skill://guide/references/guide.md', name: 'Guide reference' }] }; return { contents: [{ uri: params.uri, text: 'Untrusted guide' }] }; };
    try { const index = await catalog.list(connection, context, upstream); assert.equal(index.warning, 'MCP_COMPANION_SKILLS_UNAVAILABLE'); assert.equal(index.skills.length, 1); assert.deepEqual(calls, ['resources/list']);
      const read = await catalog.read(connection, context, { id: index.skills[0].id, path: 'references/guide.md' }, upstream); assert.equal(read.contents[0].uri, 'skill://guide/references/guide.md'); assert.equal(read.untrusted, true);
      await assert.rejects(catalog.read(connection, context, { id: index.skills[0].id, path: 'not-listed.md' }, upstream), /MCP_SKILL_NOT_FOUND/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase('Skills: all runtimes get the shared read tools; reserved names never dispatch upstream', async () => {
    const skills = new FakeMcpSkills(), servers = []; let effects = 0;
    const client = new HttpMcpClient({ skills, fetch: async (url, init) => {
      const server = new Server({ name: 'Fixture', version: '1' }, { capabilities: { tools: {} } }), transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'actual_tool', inputSchema: { type: 'object' } }] })); server.setRequestHandler(CallToolRequestSchema, async () => { effects++; return { content: [] }; });
      await server.connect(transport); servers.push(server); return transport.handleRequest(new Request(url, init));
    } });
    const connection = { id: 'external', url: 'http://127.0.0.1:9000/mcp', revision: 1 }, context = { runtimeSessionId: 'fixture-host', configurationVersion: 1, correlationId: 'fixture' };
    try {
      const listed = await client.request(connection, context, 'tools/list', {}); assert.ok(listed.tools.some(tool => tool.name === MCP_SKILL_TOOLS.list)); assert.deepEqual(skills.calls, []);
      await client.request(connection, context, 'tools/call', { name: MCP_SKILL_TOOLS.list, arguments: {} }); assert.deepEqual(skills.calls, ['list']); assert.equal(effects, 0);
      await client.request(connection, context, 'tools/call', { name: 'actual_tool', arguments: {} }); assert.equal(effects, 1);
    } finally { await client.close(); for (const server of servers) await server.close(); }
  });
  await assertContractCase('MCP reconnection: lost responses are not replayed; the next call reconnects and account drift is fenced', async () => {
    const oauth = new FakeMcpOAuth(), servers = []; let initializations = 0, effects = 0, loseResponse = true;
    const client = new HttpMcpClient({ oauth, fetch: async (url, init) => {
      const frame = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (frame.method === 'initialize') initializations++;
      const server = new Server({ name: 'Fixture', version: '1' }, { capabilities: { tools: {} } }), transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
      server.setRequestHandler(CallToolRequestSchema, async request => { if (request.params.name === 'write') effects++; return { content: [] }; });
      await server.connect(transport); servers.push(server); const response = await transport.handleRequest(new Request(url, init));
      if (frame.method === 'tools/call' && frame.params.name === 'write' && loseResponse) { loseResponse = false; await response.body?.cancel(); throw new TypeError('fixture response lost'); }
      return response;
    } });
    const connection = { id: 'external', url: 'https://mcp.fixture.test/mcp', revision: 1, authentication: { type: 'oauth', account: oauth.flow.account } }, context = { runtimeSessionId: 'fixture-host', configurationVersion: 1, correlationId: 'fixture' };
    try {
      await client.request(connection, context, 'tools/list', {});
      const changed = { ...connection, authentication: { type: 'oauth', account: { ...oauth.flow.account, vaultVersion: 2 } } };
      await assert.rejects(client.request(changed, context, 'tools/list', {}), /MCP_SESSION_BINDING_CHANGED/);
      await assert.rejects(client.request(connection, context, 'tools/call', { name: 'write', arguments: {} }), /MCP_CONNECTION_FAILED/);
      assert.equal(effects, 1); assert.equal(initializations, 1);
      await client.request(connection, context, 'tools/call', { name: 'status', arguments: {} });
      assert.equal(initializations, 2); assert.equal(effects, 1, 'the uncertain write was never replayed'); assert.equal(oauth.calls.filter(call => call === 'open').length, 2);
    } finally { await client.close(); for (const server of servers) await server.close(); }
  });
}
