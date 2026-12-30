// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AccountService = require('../AccountService');
const MemoryAccountRepository = require('../../../infraestructure/output/repository/account/MemoryAccountRepository');
const AuthenticationAccountApiKeyAdapter = require('../../../infraestructure/input/authentication/AuthenticationAccountApiKeyAdapter');
const { CredentialScope, CredentialScopeStage } = require('./CredentialScope');

const hasher = { hash: (v) => `h(${v})` };
const cipher = { encrypt: (v) => `enc(${v})`, decrypt: (v) => v.replace(/^enc\((.*)\)$/, '$1') };

async function setup() {
    let now = Date.parse('2026-11-19T12:00:00Z');
    const repo = new MemoryAccountRepository();
    const service = new AccountService(repo, hasher, cipher, { now: () => now });
    const account = await service.create('tenant-1', 'acme');
    await service.addUser(account.id, 'ana', null);
    return { repo, service, accountId: account.id, clock: { advance: (ms) => { now += ms; }, get: () => now } };
}

describe('Managed API keys', () => {
    test('create: plaintext once, listed without secrets; authenticates with the key id as credential and its scopes', async () => {
        const { service, accountId } = await setup();
        const created = await service.createApiKey(accountId, 'ana', { name: 'ci', expiresInDays: 30, scopes: { models: ['claude-*'], routes: ['llm.call'] } });
        expect(created.apikey).toMatch(/^bz_us_[0-9a-f]{32}$/);
        expect(created).toMatchObject({ id: expect.stringMatching(/^ak_/), name: 'ci', prefix: created.apikey.slice(0, 10), status: 'active', expiresAt: '2026-12-19T12:00:00.000Z' });
        const list = await service.listApiKeys(accountId, 'ana');
        expect(list).toHaveLength(1);
        expect(JSON.stringify(list)).not.toContain(created.apikey.slice(10));
        expect(JSON.stringify(list)).not.toMatch(/hash|enc\(/);

        const adapter = new AuthenticationAccountApiKeyAdapter({ accountService: service });
        const auth = await adapter.authenticate({ 'x-api-key': created.apikey });
        expect(auth).toEqual({ valid: true, principal: { sub: 'ana', roles: [], credentialId: created.id, scopes: { models: ['claude-*'], routes: ['llm.call'] } } });
        expect(await service.getOwnApiKey('ana', created.id)).toEqual({ id: created.id, apikey: created.apikey });
    });

    test('expired and revoked keys are rejected, with the reason', async () => {
        const { service, accountId, clock } = await setup();
        const adapter = new AuthenticationAccountApiKeyAdapter({ accountService: service });
        const k1 = await service.createApiKey(accountId, 'ana', { expiresInDays: 1 });
        clock.advance(2 * 86400000);
        expect(await adapter.authenticate({ 'x-api-key': k1.apikey })).toEqual({ valid: false, reason: 'Unauthorized: API key expired' });
        expect((await service.listApiKeys(accountId, 'ana'))[0].status).toBe('expired');
        const k2 = await service.createApiKey(accountId, 'ana', {});
        await service.revokeApiKey(accountId, 'ana', k2.id);
        expect(await adapter.authenticate({ 'x-api-key': k2.apikey })).toEqual({ valid: false, reason: 'Unauthorized: API key revoked' });
        expect(await adapter.authenticate({ 'x-api-key': 'bz_us_nope' })).toMatchObject({ valid: false, reason: 'Unauthorized: invalid API key' });
    });

    test('rotate: same id, new secret; the old one works until the grace ends', async () => {
        const { service, accountId, clock } = await setup();
        const k = await service.createApiKey(accountId, 'ana', { name: 'svc' });
        const r = await service.rotateApiKey(accountId, 'ana', k.id, { graceSeconds: 3600 });
        expect(r.id).toBe(k.id);
        expect(r.apikey).not.toBe(k.apikey);
        expect(r.previous).toBe(1);
        expect((await service.resolveUserByApiKey(r.apikey)).credentialId).toBe(k.id);
        expect((await service.resolveUserByApiKey(k.apikey)).credentialId).toBe(k.id); // within the grace
        clock.advance(3601 * 1000);
        expect(await service.resolveUserByApiKey(k.apikey)).toEqual({ rejected: 'expired' });
        const now = await service.rotateApiKey(accountId, 'ana', k.id, { graceSeconds: 0 });
        expect(await service.resolveUserByApiKey(r.apikey)).toBeNull(); // grace 0: the old secret is gone at once
        expect((await service.resolveUserByApiKey(now.apikey)).username).toBe('ana');
    });

    test('the legacy single key is listed as `legacy`; rotating it migrates it to a managed key', async () => {
        const { service, accountId } = await setup();
        const { apikey: legacy } = await service.generateApiKey(accountId, 'ana');
        expect((await service.listApiKeys(accountId, 'ana')).map(k => k.id)).toEqual(['legacy']);
        expect((await service.resolveUserByApiKey(legacy)).credentialId).toBeUndefined(); // adapter keeps the hashed id
        const migrated = await service.rotateApiKey(accountId, 'ana', 'legacy', { graceSeconds: 60 });
        expect((await service.listApiKeys(accountId, 'ana')).map(k => k.id)).toEqual([migrated.id]);
        expect((await service.resolveUserByApiKey(legacy)).credentialId).toBe(migrated.id); // grace
    });

    test('lastUsedAt is written at most once a minute per key', async () => {
        const { service, accountId, repo, clock } = await setup();
        const k = await service.createApiKey(accountId, 'ana', {});
        const spy = jest.spyOn(repo, 'updateUserApiKey');
        await service.resolveUserByApiKey(k.apikey);
        await service.resolveUserByApiKey(k.apikey);
        clock.advance(61000);
        await service.resolveUserByApiKey(k.apikey);
        expect(spy).toHaveBeenCalledTimes(2);
        await new Promise(r => setImmediate(r));
        expect((await service.listApiKeys(accountId, 'ana'))[0].lastUsedAt).not.toBeNull();
    });

    test('roles: a key has only the chosen ones, while its user still has them; without a choice, all of them', async () => {
        const { service, accountId } = await setup();
        await service.setUserRoles(accountId, 'ana', ['reader', 'writer']);
        const own = await service.createApiKey(accountId, 'ana', { roles: ['reader', ' reader '] });
        const all = await service.createApiKey(accountId, 'ana', {});
        expect((await service.listApiKeys(accountId, 'ana')).map(k => k.roles)).toEqual([['reader'], null]);
        const adapter = new AuthenticationAccountApiKeyAdapter({ accountService: service });
        const principal = async (apikey) => (await adapter.authenticate({ 'x-api-key': apikey })).principal;
        expect(await principal(own.apikey)).toMatchObject({ roles: ['reader'], realm_access: { roles: ['reader'] }, rolesLimited: true });
        expect((await principal(all.apikey)).roles).toEqual(['reader', 'writer']);
        expect(await principal(all.apikey)).not.toHaveProperty('rolesLimited');

        const rotated = await service.rotateApiKey(accountId, 'ana', own.id);
        expect((await principal(rotated.apikey)).roles).toEqual(['reader']);

        await service.setUserRoles(accountId, 'ana', ['writer', 'admin']);
        expect(await principal(rotated.apikey)).toMatchObject({ roles: [], rolesLimited: true }); // never falls back to the user's
        expect((await principal(all.apikey)).roles).toEqual(['writer', 'admin']);
    });

    test('roles: only roles its user has, never an empty list', async () => {
        const { service, accountId } = await setup();
        await service.setUserRoles(accountId, 'ana', ['reader']);
        await expect(service.createApiKey(accountId, 'ana', { roles: ['reader', 'admin'] })).rejects.toMatchObject({ httpStatus: 400, code: 'ROLE_NOT_ASSIGNED' });
        for (const roles of [[], 'reader', [''], [1]]) {
            await expect(service.createApiKey(accountId, 'ana', { roles })).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_ROLES' });
        }
        expect(await service.listApiKeys(accountId, 'ana')).toEqual([]);
    });

    test('validation: scopes, expiry, unknown key/user', async () => {
        const { service, accountId } = await setup();
        await expect(service.createApiKey(accountId, 'ana', { scopes: { planets: ['x'] } })).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.createApiKey(accountId, 'ana', { expiresAt: '2020-01-01' })).rejects.toMatchObject({ httpStatus: 400 });
        await expect(service.createApiKey(accountId, 'bob', {})).rejects.toMatchObject({ httpStatus: 404, code: 'USER_NOT_FOUND' });
        await expect(service.revokeApiKey(accountId, 'ana', 'ak_x')).rejects.toMatchObject({ httpStatus: 404, code: 'API_KEY_NOT_FOUND' });
    });
});

describe('CredentialScope', () => {
    test('patterns: exact, *, prefix/suffix wildcards; no list = allowed', () => {
        const scopes = { models: ['claude-*', 'gpt-4o'], tools: ['crm.%'] };
        expect(CredentialScope.allows(scopes, 'models', 'claude-haiku-4-5')).toBe(true);
        expect(CredentialScope.allows(scopes, 'models', 'gpt-4o')).toBe(true);
        expect(CredentialScope.allows(scopes, 'models', 'gpt-4o-mini')).toBe(false);
        expect(CredentialScope.allows(scopes, 'tools', 'crm.search')).toBe(true);
        expect(CredentialScope.allows(scopes, 'routes', 'anything')).toBe(true);
        expect(CredentialScope.allows(null, 'models', 'x')).toBe(true);
        expect(CredentialScope.allows({ models: ['*'] }, 'models', 'x')).toBe(true);
    });

    test('pipeline stage: the requested model and the route → 403 CREDENTIAL_SCOPE_DENIED', () => {
        const stage = new CredentialScopeStage();
        const ctx = (model, route = 'llm.call') => ({ route, requestedModel: model, metadata: { origin: { scopes: { models: ['fast'], routes: ['llm.call', 'openai.embeddings'] } } } });
        expect(() => stage.before(ctx('fast'))).not.toThrow();
        expect(() => stage.before(ctx('claude-opus-4-6'))).toThrow(expect.objectContaining({ httpStatus: 403, code: 'CREDENTIAL_SCOPE_DENIED' }));
        expect(() => stage.before(ctx('fast', 'a2a.turn'))).toThrow(expect.objectContaining({ code: 'CREDENTIAL_SCOPE_DENIED' }));
        expect(() => stage.before({ route: 'x', requestedModel: 'y', metadata: { origin: {} } })).not.toThrow();
    });
});
