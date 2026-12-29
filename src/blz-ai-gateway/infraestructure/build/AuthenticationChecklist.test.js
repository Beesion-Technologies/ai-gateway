// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// wired the way a deployment is:
// from the config block through GatewayFactory, on a real HTTP transport where it matters.
const crypto = require('crypto');
const http = require('http');
const GatewayFactory = require('./GatewayFactory');
const Helpers = require('@beesionllc/commons').Helpers;
const AiGatewayHttpAdapter = require('../input/aiGateway/AiGatewayHttpAdapter');
const OpaAuthorizationAdapter = require('../input/authorization/OpaAuthorizationAdapter');
const { ExternalAuthorization } = require('../../application/core/security/ModelAccess');
const AuthorizationService = require('../../application/core/AuthorizationService');
const AiGateway = require('../../application/facade/AiGateway');
const AesCipher = require('../../application/helper/AesCipher');

const SECRET = 'checklist-secret';
const KC = { host: 'https://kc.acme.test', realm: 'acme' };
const ISSUER = `${KC.host}/realms/${KC.realm}`;
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'kc1', alg: 'RS256', use: 'sig' };

function jwt(claims) {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b64({ alg: 'RS256', kid: 'kc1', typ: 'JWT' });
    const body = b64({ iss: ISSUER, exp: Math.floor(Date.now() / 1000) + 300, sub: 'kc-user', preferred_username: 'kc-user', realm_access: { roles: ['ops'] }, ...claims });
    return `${head}.${body}.${crypto.sign('SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}

function factory(authentication) {
    const gf = new GatewayFactory({
        config: {
            security: { apiKeyEncryptionSecret: SECRET },
            persistence: { usecases: { tenant: { adapter: 'memory' }, account: { adapter: 'memory' }, apiKey: { adapter: 'tenant' } } },
            authentication,
        },
        helpers: Helpers,
    });
    gf.setAccountService(gf.buildAccountService()); // what AiGatewayBuilder does before the transports
    return gf;
}

async function httpWith(authenticationService) {
    const ai = { llmListAllModels: jest.fn(async () => [{ id: 'm', adapterId: 'X' }]), getStatus: async () => ({ status: 'ok' }) };
    const adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService, swaggerEnabled: false });
    await adapter.start();
    return { adapter, ai, url: `http://127.0.0.1:${adapter._server.info.port}` };
}

describe('authentication from config', () => {
    const realFetch = global.fetch;
    let logSpy;
    beforeAll(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        // Keycloak's JWKS; every other URL (the gateway on 127.0.0.1) goes to the network.
        global.fetch = jest.fn(async (url, opts) => (String(url) === `${ISSUER}/protocol/openid-connect/certs`
            ? { ok: true, status: 200, json: async () => ({ keys: [JWK] }) }
            : realFetch(url, opts)));
    });
    afterAll(() => { global.fetch = realFetch; logSpy.mockRestore(); });

    test('account-apikey: each service account authenticates with its key; credentialId reaches the call metadata', async () => {
        const gf = factory({ adapter: 'account-apikey', header: 'X-Api-Key' });
        const accounts = gf.buildAccountService();
        const acc = await accounts.create('tenant-1', 'acme');
        await accounts.addUser(acc.id, 'svc-client', null);
        await accounts.addUser(acc.id, 'svc-voice', null);
        const client = await accounts.createApiKey(acc.id, 'svc-client', { name: 'dev' });
        const voice = await accounts.createApiKey(acc.id, 'svc-voice', { name: 'dev' });

        const { adapter, ai, url } = await httpWith(gf.buildAuthenticationForTransport('http'));
        try {
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': client.apikey } })).status).toBe(200);
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': voice.apikey } })).status).toBe(200);
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'bz_us_' + '0'.repeat(32) } })).status).toBe(401);
            expect((await fetch(`${url}/v1/models`)).status).toBe(401);
            const origins = ai.llmListAllModels.mock.calls.map(c => c[0].origin);
            expect(origins).toEqual([
                expect.objectContaining({ username: 'svc-client', credentialId: client.id }),
                expect.objectContaining({ username: 'svc-voice', credentialId: voice.id }),
            ]);
        } finally { await adapter.stop(); }
    });

    test('keycloak+account-apikey on the same transport: either credential is accepted', async () => {
        const gf = factory({ adapter: 'keycloak+account-apikey', ...KC, header: 'X-Api-Key' });
        const accounts = gf.buildAccountService();
        const acc = await accounts.create('tenant-1', 'acme');
        await accounts.addUser(acc.id, 'svc-portal', null);
        const key = await accounts.createApiKey(acc.id, 'svc-portal', { name: 'dev' });

        const { adapter, ai, url } = await httpWith(gf.buildAuthenticationForTransport('http'));
        try {
            expect((await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${jwt({})}` } })).status).toBe(200);
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': key.apikey } })).status).toBe(200);
            expect((await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${jwt({ iss: 'https://evil.test/realms/x' })}` } })).status).toBe(401);
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'nope' } })).status).toBe(401);
            const [kc, apikey] = ai.llmListAllModels.mock.calls.map(c => c[0].origin);
            expect(kc).toMatchObject({ roles: expect.arrayContaining(['ops']) });
            expect(apikey).toMatchObject({ username: 'svc-portal', credentialId: key.id });
        } finally { await adapter.stop(); }
    });

    test('account-apikey without persistence.usecases.account is a startup error, not an open transport', () => {
        const gf = new GatewayFactory({ config: { authentication: { adapter: 'account-apikey' } }, helpers: Helpers });
        expect(() => gf.buildAuthenticationForTransport('http')).toThrow(/persistence\.usecases\.account/);
    });
});

describe('Cifrado: a new Tenant key', () => {
    test('is stored as v2 (never in clear) and resolved back for the call', async () => {
        const gf = factory({ adapter: 'none' });
        const tenants = gf.buildTenantService();
        const accounts = gf.buildAccountService();
        const t = await tenants.create('acme');
        await tenants.setLlm(t.id, 'OpenAI', 'sk-live-123');
        const acc = await accounts.create(t.id, 'ops');
        await accounts.addUser(acc.id, 'ana', null);

        const stored = await tenants._tenantRepository.getLlm(t.id, 'OpenAI'); // what the store holds
        const ciphertext = typeof stored === 'string' ? stored : stored.apiKey;
        expect(ciphertext).toMatch(/^v2:/);
        expect(JSON.stringify(stored)).not.toContain('sk-live-123');
        expect(new AesCipher(SECRET).decrypt(ciphertext)).toBe('sk-live-123');
        expect(await gf.buildApiKeyRepository().getApiKeyEntry('ana', 'OpenAI')).toMatchObject({ apiKey: 'sk-live-123' });
    });
});

describe('auth.enforce with OPA (OpaAuthorizationAdapter against a local OPA)', () => {
    let server, url, inputs, mode;
    beforeAll(async () => {
        inputs = [];
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                const { input } = JSON.parse(body);
                inputs.push(input);
                if (mode === 'error') { res.writeHead(500); return res.end('boom'); }
                if (mode === 'slow') return setTimeout(() => { res.writeHead(200); res.end('{"result":true}'); }, 300);
                // policy: ops may call anything but the payments tools
                const result = input.identity.roles.includes('ops') && !String(input.resource).startsWith('payments__');
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ result }));
            });
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        url = `http://127.0.0.1:${server.address().port}/v1/data/gateway/allow`;
    });
    afterAll(() => new Promise(r => server.close(r)));
    beforeEach(() => { inputs.length = 0; mode = 'ok'; });

    const opa = (timeoutMs) => new OpaAuthorizationAdapter({ opaEndpoint: url, authnAdapter: {}, timeoutMs });
    const md = (roles) => ({ origin: { username: 'ana', roles } });

    test('OPA decides in addition to RBAC: its input, allow and deny', async () => {
        const external = new ExternalAuthorization(opa(1000), { enforce: true });
        await expect(external.require('tool.call', 'crm__get', md(['ops']), 'TOOL_FORBIDDEN')).resolves.toBeUndefined();
        await expect(external.require('tool.call', 'payments__refund', md(['ops']), 'TOOL_FORBIDDEN')).rejects.toMatchObject({ httpStatus: 403, code: 'TOOL_FORBIDDEN' });
        await expect(external.require('llm.call', 'gpt-4o', md(['guest']), 'MODEL_NOT_ALLOWED')).rejects.toMatchObject({ httpStatus: 403, code: 'MODEL_NOT_ALLOWED' });
        expect(inputs[0]).toEqual({ identity: { sub: 'ana', roles: ['ops'], claims: {} }, action: 'tool.call', resource: 'crm__get' });
        expect(inputs.map(i => i.action)).toEqual(['tool.call', 'tool.call', 'llm.call']);
    });

    test('OPA failing closed: HTTP error, timeout or unreachable → denied', async () => {
        const logSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            mode = 'error';
            expect(await opa(1000).isAllowed({ identity: { roles: ['ops'] }, action: 'tool.call', resource: 'crm__get' })).toBe(false);
            mode = 'slow';
            expect(await opa(50).isAllowed({ identity: { roles: ['ops'] }, action: 'tool.call', resource: 'crm__get' })).toBe(false);
            const down = new OpaAuthorizationAdapter({ opaEndpoint: 'http://127.0.0.1:1/v1/data/x', authnAdapter: {} });
            expect(await down.isAllowed({ identity: { roles: ['ops'] }, action: 'tool.call', resource: 'crm__get' })).toBe(false);
        } finally { logSpy.mockRestore(); }
    });

    test('without enforce OPA is never consulted', async () => {
        await expect(new ExternalAuthorization(opa(1000), { enforce: false }).require('tool.call', 'payments__refund', md(['guest']), 'TOOL_FORBIDDEN')).resolves.toBeUndefined();
        expect(inputs).toHaveLength(0);
    });
});

describe('RBAC por modelo: /v1/models filtered', () => {
    const models = [{ id: 'claude-sonnet-4', adapterId: 'Claude' }, { id: 'claude-haiku-4', adapterId: 'Claude' }, { id: 'gpt-4o', adapterId: 'OpenAI' }];
    async function authorization() {
        const perms = new Map();
        const roles = new Map();
        const service = new AuthorizationService({
            getPermission: async (n) => perms.get(n) ?? null, listPermissions: async () => [...perms.values()], existsPermission: async (n) => perms.has(n),
            savePermission: async (p) => { perms.set(p.name, structuredClone(p)); }, deletePermission: async (n) => perms.delete(n), searchPermissions: async () => [...perms.values()],
            getRole: async (n) => roles.get(n) ?? null, listRoles: async () => [...roles.values()], existsRole: async (n) => roles.has(n),
            saveRole: async (r) => { roles.set(r.name, structuredClone(r)); }, deleteRole: async (n) => roles.delete(n), searchRoles: async () => [...roles.values()],
        });
        await service.load({
            permissions: [{ name: 'claude-only', models: ['claude-*'] }, { name: 'all-models', models: ['*'] }],
            roles: [{ name: 'analyst', permissions: ['claude-only'] }, { name: 'admin', permissions: ['all-models'] }],
        });
        return service;
    }
    const gateway = (authorizationService) => Object.assign(Object.create(AiGateway.prototype), {
        _authorizationService: authorizationService,
        _orchestrator: { llmListAllModels: async () => models },
        _resolveDomains: async () => null,
    });

    test('a role granted claude-* only lists Claude models; scopes narrow it further', async () => {
        const gw = gateway(await authorization());
        expect((await gw.llmListAllModels({ origin: { roles: ['analyst'] } })).map(m => m.id)).toEqual(['claude-sonnet-4', 'claude-haiku-4']);
        expect((await gw.llmListAllModels({ origin: { roles: ['admin'] } })).map(m => m.id)).toEqual(['claude-sonnet-4', 'claude-haiku-4', 'gpt-4o']);
        expect(await gw.llmListAllModels({ origin: { roles: [] } })).toEqual([]);
        expect((await gw.llmListAllModels({ origin: { roles: ['admin'], scopes: { models: ['claude-haiku-*'] } } })).map(m => m.id)).toEqual(['claude-haiku-4']);
    });
});
