// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * What scripts/reencrypt-secrets.js runs: TenantService.reencryptAll() + AccountService.reencryptAll(),
 * on the in-memory repositories: legacy values become the current format, the plaintext never
 * changes, nothing else of the stored entries is touched, and a second run changes nothing.
 */
const TenantService = require('./TenantService');
const AccountService = require('./AccountService');
const ApiKeyCipher = require('../helper/ApiKeyCipher');
const ApiKeyHasher = require('../helper/ApiKeyHasher');
const LayeredCipher = require('../helper/LayeredCipher');
const MemoryTenantRepository = require('../../infraestructure/output/repository/tenant/MemoryTenantRepository');
const MemoryAccountRepository = require('../../infraestructure/output/repository/account/MemoryAccountRepository');
const BlzCryptography = require('@beesionllc/commons').BlzCryptography;

const SECRET = 's3cret';
const legacy = (v) => BlzCryptography.encrypt(v, SECRET, 'AES'); // CryptoJS, written before v2

async function seed() {
    const tenantRepo = new MemoryTenantRepository();
    const accountRepo = new MemoryAccountRepository();
    const t = await tenantRepo.create('acme');
    const cipher = new ApiKeyCipher(SECRET);
    const current = cipher.encrypt('sk-openai-current');
    // old string entry, object entry with extra keys (one legacy, one already v2), and its metadata
    await tenantRepo.setLlm(t.id, 'Claude', legacy('sk-ant-old'));
    await tenantRepo.setLlm(t.id, 'OpenAI', {
        apiKey: legacy('sk-openai-default'), status: 'enabled', region: 'eu', baseUrl: 'https://proxy.acme.com',
        keys: [{ id: 'k2', apiKey: legacy('sk-openai-k2'), status: 'disabled', weight: 3 }, { id: 'k3', apiKey: current, status: 'enabled' }],
    });
    const a = await accountRepo.create(t.id, 'ops');
    await accountRepo.addUser(a.id, 'ana', 'h2:hash-ana', legacy('personal-ana'));
    await accountRepo.addUserApiKey(a.id, 'ana', { id: 'key-1', prefix: 'bz_', hash: 'h2:hash-key-1', encrypted: legacy('managed-1'), status: 'active', scopes: { models: ['gpt-*'] } });
    await accountRepo.addUser(a.id, 'bob', 'h2:hash-bob', null); // stored before readable copies existed
    return { tenantRepo, accountRepo, tenantId: t.id, accountId: a.id, current };
}

const run = async (tenants, accounts, tenantRepo) => {
    const t = await tenants.reencryptAll();
    const a = await accounts.reencryptAll((await tenantRepo.list()).map(x => x.id));
    return { t, a };
};

describe('re-encrypting stored secrets (scripts/reencrypt-secrets.js)', () => {
    test('without a secrets provider: legacy CryptoJS values → v2, same plaintext, idempotent', async () => {
        const { tenantRepo, accountRepo, tenantId, accountId, current } = await seed();
        const cipher = new ApiKeyCipher(SECRET);
        const tenants = new TenantService(tenantRepo, cipher);
        const accounts = new AccountService(accountRepo, new ApiKeyHasher(SECRET), cipher);

        expect(await run(tenants, accounts, tenantRepo)).toEqual({ t: { tenants: 1, keys: 3 }, a: { accounts: 1, keys: 2 } });

        const claude = await tenantRepo.getLlm(tenantId, 'Claude');
        expect(claude).toMatchObject({ apiKey: expect.stringMatching(/^v2:/), status: 'enabled' }); // the old string entry becomes an object
        expect(cipher.decrypt(claude.apiKey)).toBe('sk-ant-old');
        const openai = await tenantRepo.getLlm(tenantId, 'OpenAI');
        expect(cipher.decrypt(openai.apiKey)).toBe('sk-openai-default');
        expect(openai).toMatchObject({ status: 'enabled', region: 'eu', baseUrl: 'https://proxy.acme.com' });
        expect(openai.keys[0]).toMatchObject({ id: 'k2', status: 'disabled', weight: 3 });
        expect(cipher.decrypt(openai.keys[0].apiKey)).toBe('sk-openai-k2');
        expect(openai.keys[1].apiKey).toBe(current); // already current: untouched

        const account = await accountRepo.get(accountId);
        const ana = account.users.find(u => u.username === 'ana');
        expect(ana.apikeyHash).toBe('h2:hash-ana'); // hashes are one-way: never touched
        expect(cipher.decrypt(ana.apikeyEncrypted)).toBe('personal-ana');
        expect(ana.apikeys).toHaveLength(1);
        expect(ana.apikeys[0]).toMatchObject({ id: 'key-1', hash: 'h2:hash-key-1', status: 'active', scopes: { models: ['gpt-*'] } });
        expect(cipher.decrypt(ana.apikeys[0].encrypted)).toBe('managed-1');
        expect(account.users.find(u => u.username === 'bob')).toMatchObject({ apikeyHash: 'h2:hash-bob', apikeyEncrypted: null });

        // second run: nothing left to do, nothing rewritten
        const before = JSON.stringify([await tenantRepo.list(), await accountRepo.get(accountId)]);
        expect(await run(tenants, accounts, tenantRepo)).toEqual({ t: { tenants: 1, keys: 0 }, a: { accounts: 1, keys: 0 } });
        expect(JSON.stringify([await tenantRepo.list(), await accountRepo.get(accountId)]).replace(/"updatedAt":"[^"]*"/g, ''))
            .toBe(before.replace(/"updatedAt":"[^"]*"/g, ''));
    });

    test('with a secrets provider (LayeredCipher): every value not yet encrypted by it, v2 included', async () => {
        const { tenantRepo, accountRepo, tenantId, accountId } = await seed();
        const vault = { encrypt: async (v) => `vault:v1:${Buffer.from(v).toString('base64')}`, decrypt: async (c) => Buffer.from(c.slice(9), 'base64').toString() };
        const cipher = new LayeredCipher(vault, (c) => typeof c === 'string' && c.startsWith('vault:'), new ApiKeyCipher(SECRET));
        const tenants = new TenantService(tenantRepo, cipher);
        const accounts = new AccountService(accountRepo, new ApiKeyHasher(SECRET), cipher);

        expect(await run(tenants, accounts, tenantRepo)).toEqual({ t: { tenants: 1, keys: 4 }, a: { accounts: 1, keys: 2 } });
        const openai = await tenantRepo.getLlm(tenantId, 'OpenAI');
        expect([openai.apiKey, ...openai.keys.map(k => k.apiKey)].every(v => v.startsWith('vault:v1:'))).toBe(true);
        expect(await cipher.decrypt(openai.keys[1].apiKey)).toBe('sk-openai-current'); // the v2 one moved too
        const ana = (await accountRepo.get(accountId)).users.find(u => u.username === 'ana');
        expect(await cipher.decrypt(ana.apikeyEncrypted)).toBe('personal-ana');
        expect(await cipher.decrypt(ana.apikeys[0].encrypted)).toBe('managed-1');

        expect(await run(tenants, accounts, tenantRepo)).toEqual({ t: { tenants: 1, keys: 0 }, a: { accounts: 1, keys: 0 } });
    });

    test('a cipher without needsMigration (format legacy, rolling upgrade) migrates nothing', async () => {
        const { tenantRepo, accountRepo } = await seed();
        const plain = { encrypt: async (v) => v, decrypt: async (v) => v };
        expect(await run(new TenantService(tenantRepo, plain), new AccountService(accountRepo, new ApiKeyHasher(SECRET), plain), tenantRepo))
            .toEqual({ t: { tenants: 0, keys: 0 }, a: { accounts: 0, keys: 0 } });
    });
});
