/** Deterministic private store and authorization-server fixtures. No credentials, network, sleeps or clock reads. */
export class FakeMcpOAuthStore {
  state = {};
  saves = 0;
  failure;
  async read() { if (this.failure) throw this.failure; return structuredClone(this.state); }
  async save(state) { if (this.failure) throw this.failure; this.saves++; this.state = structuredClone(state); }
  async clear() { this.state = {}; }
  async close() {}
}

export class FakeMcpOAuthServer {
  requests = [];
  registrations = 0;
  exchanges = 0;
  refreshes = 0;
  dynamicRegistration = true;
  pkce = true;
  issuer = 'https://auth.fixture.test';
  endpoint = 'https://mcp.fixture.test/mcp?project_ref=fixture';
  resource = 'https://mcp.fixture.test/mcp';
  responseGate;
  refreshFailure;
  fetch = async (input, init = {}) => {
    const url = String(input), body = String(init.body ?? '');
    this.requests.push({ url, method: init.method ?? 'GET' });
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (url.includes('/.well-known/oauth-protected-resource')) return Response.json({ resource: this.resource, authorization_servers: [this.issuer] });
    if (url.includes('/.well-known/')) return Response.json({ issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`, ...(this.dynamicRegistration ? { registration_endpoint: `${this.issuer}/register` } : {}), response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: this.pkce ? ['S256'] : ['plain'], token_endpoint_auth_methods_supported: ['none'] });
    if (url.endsWith('/register')) { this.registrations++; return Response.json({ ...JSON.parse(body), client_id: 'orchestra-fixture' }); }
    if (url.endsWith('/token')) {
      const params = new URLSearchParams(body), refresh = params.get('grant_type') === 'refresh_token';
      if (refresh) { this.refreshes++; if (this.refreshFailure) return Response.json({ error: this.refreshFailure }, { status: 400 }); }
      else { this.exchanges++; if (!params.get('code_verifier') || !params.get('redirect_uri') || params.get('code') !== 'fixture-code') return Response.json({ error: 'invalid_grant' }, { status: 400 }); }
      await this.responseGate;
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return Response.json({ access_token: `private-access-${this.refreshes}`, refresh_token: `private-refresh-${this.refreshes}`, token_type: 'Bearer', expires_in: 120 });
    }
    return new Response(null, { status: 404 });
  };
}

/** Implements the common human sign-in and transport lease port with scripted failures. */
export class FakeMcpOAuth {
  flow = { flowId: '00000000-0000-4000-8000-000000000001', account: { credentialRef: '00000000-0000-4000-8000-000000000002', vaultVersion: 1 }, status: 'waiting', authorizationUrl: 'https://auth.fixture.test/authorize' };
  calls = []; failure;
  async start() { this.calls.push('start'); if (this.failure) throw this.failure; return structuredClone(this.flow); }
  async status() { this.calls.push('status'); if (this.failure) throw this.failure; return structuredClone(this.flow); }
  async cancel() { this.calls.push('cancel'); this.flow.status = 'cancelled'; }
  async disconnect() { this.calls.push('disconnect'); this.flow.status = 'signInRequired'; }
  async open() { this.calls.push('open'); if (this.failure) throw this.failure; return { url: 'http://127.0.0.1:40000/mcp', authorization: 'Bearer fixture-route', close: async () => { this.calls.push('closeSession'); } }; }
  async close() { this.calls.push('close'); }
}

export class FakeMcpSkills {
  calls = []; failure; skills = [];
  async list() { this.calls.push('list'); if (this.failure) throw this.failure; return { skills: structuredClone(this.skills) }; }
  async read() { this.calls.push('read'); if (this.failure) throw this.failure; return { untrusted: true, source: 'fixture', text: 'Fixture guidance' }; }
}
