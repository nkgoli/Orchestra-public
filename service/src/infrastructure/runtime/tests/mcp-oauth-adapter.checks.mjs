/** Native/SDK interop without a real account: encrypted custody, proxy headers, refresh and service-owner replacement. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { FakeMcpOAuthServer } from '../../../../../testkit/src/fake-mcp-oauth.mjs';
import { assertContractCase } from '../../../../../testkit/scenarios/contract-case.mjs';

export async function verifyContract() {
  if (process.platform !== 'win32') return; // The owning native implementation targets the current Windows installation.
  await assertContractCase('OAuth native interop: restart preserves account/registration and waits for prior service custody', { timeout: 25_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'orchestra-oauth-interop-')), stateRoot = join(root, 'state'), children = [], account = '00000000-0000-4000-8000-000000000001', route = 'fixture-account-route-capability';
    await mkdir(stateRoot); const fixture = new FakeMcpOAuthServer(); let effects = 0;
    const server = createServer((request, response) => { void (async () => {
      const body = []; for await (const chunk of request) body.push(chunk);
      const url = `${fixture.issuer}${request.url}`;
      if (request.url.startsWith('/mcp')) {
        if (!request.headers.authorization) { response.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${fixture.issuer}/.well-known/oauth-protected-resource/mcp"` }); response.end(); return; }
        assert.equal(request.headers.authorization, 'Bearer private-access-1'); effects++;
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': request.headers['mcp-session-id'] ?? 'fixture-session' }); response.end(JSON.stringify({ ok: true })); return;
      }
      const result = await fixture.fetch(url, { method: request.method, body: Buffer.concat(body).toString() });
      const text = await result.text(); let outgoing = text;
      if (request.url === '/token' && fixture.refreshes === 0 && result.ok) outgoing = JSON.stringify({ ...JSON.parse(text), expires_in: 1 });
      response.writeHead(result.status, Object.fromEntries(result.headers)); response.end(outgoing);
    })().catch(() => { response.writeHead(500); response.end(); }); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); fixture.issuer = `http://127.0.0.1:${server.address().port}`; fixture.endpoint = `${fixture.issuer}/mcp?project_ref=fixture`; fixture.resource = `${fixture.issuer}/mcp`;
    const helper = join(root, 'lease.exe'), source = join(root, 'lease.rs'), helperSource = fileURLToPath(new URL('../../../../../app/src-tauri/src/mcp_oauth_file_lease.rs', import.meta.url));
    const entry = fileURLToPath(new URL('../../../../dist/composition/sidecar/main.js', import.meta.url));
    const envelope = { type: 'orchestra.mcp-oauth-key.v1', endpointSha256: createHash('sha256').update(fixture.endpoint).digest('hex'), key: '11'.repeat(32) };
    const owner = () => { const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' }); children.push(child); return child; };
    const start = async parent => {
      const digest = createHash('sha256').update(await readFile(helper)).digest('hex');
      const child = spawn(process.execPath, [entry, 'provider-adapter', 'serve', '--provider=mcp', '--model=mcp', '--oauth', `--parent-pid=${parent.pid}`, `--base-url=${fixture.endpoint}`, `--oauth-lock=${helper}`, `--oauth-lock-sha256=${digest}`], { windowsHide: true, cwd: root, env: { ...process.env, ORCHESTRA_ADAPTER_INSTANCE_ID: route, ORCHESTRA_MCP_OAUTH_STATE_ROOT: stateRoot, ORCHESTRA_MCP_OAUTH_ACCOUNT_REF: account }, stdio: ['pipe', 'pipe', 'ignore'] });
      children.push(child); child.stdin.end(JSON.stringify(envelope));
      const ready = await new Promise((resolve, reject) => {
        let value = ''; const timer = setTimeout(() => reject(new Error('Fixture adapter readiness timeout')), 10_000);
        child.once('error', reject); child.once('exit', code => { clearTimeout(timer); reject(new Error(`Fixture adapter exited before readiness (${code})`)); });
        child.stdout.on('data', chunk => { value += chunk.toString(); if (value.includes('\n')) { clearTimeout(timer); try { resolve(JSON.parse(value.trim())); } catch { reject(new Error('Invalid fixture readiness')); } } });
      });
      return { child, base: `http://127.0.0.1:${ready.port}` };
    };
    const control = async (worker, action, method = 'GET') => { const response = await fetch(`${worker.base}/v1/oauth/${action}`, { method, headers: { authorization: `Bearer ${route}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}), signal: AbortSignal.timeout(10_000) }); assert.equal(response.status, 200); return response.json(); };
    try {
      await writeFile(source, `#[path=${JSON.stringify(helperSource)}] mod lease; fn main(){std::process::exit(lease::run(&std::env::args_os().skip(2).collect::<Vec<_>>()));}`);
      const built = spawnSync('rustc', ['--edition', '2021', source, '-o', helper], { windowsHide: true, encoding: 'utf8', timeout: 10_000 }); assert.equal(built.status, 0, 'The native fixture helper must compile');
      const priorOwner = owner(), first = await start(priorOwner); await control(first, 'start', 'POST');
      let pending;
      for (let i = 0; i < 100; i++) { pending = await control(first, 'status'); if (pending.status !== 'preparing') break; }
      assert.equal(pending.status, 'waiting', pending.code); const browser = new URL(pending.authorizationUrl);
      assert.equal((await fetch(`${pending.redirectUrl}?state=wrong&code=fixture-code`)).status, 400);
      const callback = new URL(pending.redirectUrl); callback.searchParams.set('state', browser.searchParams.get('state')); callback.searchParams.set('code', 'fixture-code'); assert.equal((await fetch(callback)).status, 200);
      const call = () => fetch(`${first.base}/v1/mcp`, { method: 'POST', headers: { authorization: `Bearer ${route}`, 'mcp-session-id': 'scoped-session', 'content-type': 'application/json' }, body: JSON.stringify({ method: 'tools/call', params: { name: 'fixture' } }) });
      const responses = await Promise.all([call(), call()]); for (const response of responses) { assert.equal(response.status, 200, await response.text()); assert.equal(response.headers.get('mcp-session-id'), 'scoped-session'); }
      assert.equal(fixture.refreshes, 1); assert.equal(effects, 2);
      assert.ok(!(await readFile(join(stateRoot, `${account}.bin`))).includes(Buffer.from('private-access')));
      priorOwner.kill(); // The old adapter has not observed its owner's exit yet; the next one must wait for custody.
      const replacementOwner = owner(), second = await start(replacementOwner);
      assert.equal(second.base, first.base, 'registered loopback callback remains stable'); assert.equal((await control(second, 'start', 'POST')).status, 'connected'); assert.equal(fixture.registrations, 1);
      const status = await control(second, 'status'); assert.ok(!JSON.stringify(status).includes('private-'));
      const stopped = await fetch(`${second.base}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${route}` }, signal: AbortSignal.timeout(10_000) }); assert.equal(stopped.status, 204);
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
      server.close(); server.closeAllConnections();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}
