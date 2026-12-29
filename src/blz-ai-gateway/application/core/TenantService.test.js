// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const TenantService = require('./TenantService');

function fakeTenantRepository(overrides = {}) {
    return {
        create: jest.fn(),
        get: jest.fn(),
        list: jest.fn(),
        remove: jest.fn(),
        setLlm: jest.fn(),
        getLlm: jest.fn(),
        removeLlm: jest.fn(),
        setDomains: jest.fn(),
        ...overrides
    };
}

function fakeCipher(overrides = {}) {
    return {
        encrypt: jest.fn((v) => `enc(${v})`),
        decrypt: jest.fn((v) => v.replace(/^enc\((.*)\)$/, '$1')),
        ...overrides
    };
}

describe('TenantService', () => {
    test('create/get/list/remove delegate to the repository', async () => {
        const repo = fakeTenantRepository({
            create: jest.fn(async (name) => ({ id: 't1', name })),
            get: jest.fn(async () => ({ id: 't1' })),
            list: jest.fn(async () => [{ id: 't1' }]),
        });
        const service = new TenantService(repo, fakeCipher());

        expect(await service.create('Acme')).toEqual({ id: 't1', name: 'Acme' });
        await service.create('Beta', 'Second tenant');
        expect(repo.create).toHaveBeenLastCalledWith('Beta', 'Second tenant');
        expect(await service.get('t1')).toEqual({ id: 't1' });
        expect(await service.list()).toEqual([{ id: 't1' }]);
        await service.remove('t1');
        expect(repo.remove).toHaveBeenCalledWith('t1');
    });

    test('setLlm encrypts before persisting — repository never sees plaintext', async () => {
        const repo = fakeTenantRepository();
        const cipher = fakeCipher();
        const service = new TenantService(repo, cipher);

        await service.setLlm('t1', 'Claude', 'sk-plain');

        expect(cipher.encrypt).toHaveBeenCalledWith('sk-plain');
        expect(repo.setLlm).toHaveBeenCalledWith('t1', 'Claude', { apiKey: 'enc(sk-plain)', status: 'enabled', errorMessage: null, plan: null });
    });

    test('setLlm persists the informational plan label when given', async () => {
        const repo = fakeTenantRepository();
        const service = new TenantService(repo, fakeCipher());

        await service.setLlm('t1', 'Groq', 'sk-plain', 'free');

        expect(repo.setLlm).toHaveBeenCalledWith('t1', 'Groq', { apiKey: 'enc(sk-plain)', status: 'enabled', errorMessage: null, plan: 'free' });
    });

    test('getLlm decrypts the stored ciphertext (legacy bare-string entry)', async () => {
        const repo = fakeTenantRepository({ getLlm: jest.fn(async () => 'enc(sk-plain)') });
        const cipher = fakeCipher();
        const service = new TenantService(repo, cipher);

        const key = await service.getLlm('t1', 'Claude');

        expect(cipher.decrypt).toHaveBeenCalledWith('enc(sk-plain)');
        expect(key).toBe('sk-plain');
    });

    test('getLlm decrypts the stored ciphertext (rich entry)', async () => {
        const repo = fakeTenantRepository({ getLlm: jest.fn(async () => ({ apiKey: 'enc(sk-plain)', status: 'enabled', errorMessage: null })) });
        const cipher = fakeCipher();
        const service = new TenantService(repo, cipher);

        const key = await service.getLlm('t1', 'Claude');

        expect(cipher.decrypt).toHaveBeenCalledWith('enc(sk-plain)');
        expect(key).toBe('sk-plain');
    });

    test('getLlm returns null without touching the cipher when no key is stored', async () => {
        const repo = fakeTenantRepository({ getLlm: jest.fn(async () => null) });
        const cipher = fakeCipher();
        const service = new TenantService(repo, cipher);

        expect(await service.getLlm('t1', 'Claude')).toBeNull();
        expect(cipher.decrypt).not.toHaveBeenCalled();
    });

    test('getLlm returns null for a disabled entry (no apiKey) without touching the cipher', async () => {
        const repo = fakeTenantRepository({ getLlm: jest.fn(async () => ({ apiKey: null, status: 'disabled', errorMessage: 'bad key' })) });
        const cipher = fakeCipher();
        const service = new TenantService(repo, cipher);

        expect(await service.getLlm('t1', 'Groq')).toBeNull();
        expect(cipher.decrypt).not.toHaveBeenCalled();
    });

    test('markLlmDisabled persists a disabled entry with no apiKey and an errorMessage', async () => {
        const repo = fakeTenantRepository();
        const service = new TenantService(repo, fakeCipher());

        await service.markLlmDisabled('t1', 'Groq', 'requires agent and apiKey');

        expect(repo.setLlm).toHaveBeenCalledWith('t1', 'Groq', { apiKey: null, status: 'disabled', errorMessage: 'requires agent and apiKey', plan: null });
    });

    test('markLlmDisabled persists the informational plan label when given', async () => {
        const repo = fakeTenantRepository();
        const service = new TenantService(repo, fakeCipher());

        await service.markLlmDisabled('t1', 'Groq', 'bad key', 'free');

        expect(repo.setLlm).toHaveBeenCalledWith('t1', 'Groq', { apiKey: null, status: 'disabled', errorMessage: 'bad key', plan: 'free' });
    });

    test('listLlms returns status/errorMessage/plan for both legacy and rich entries', async () => {
        const repo = fakeTenantRepository({ get: jest.fn(async () => ({
            id: 't1',
            llms: {
                Claude: 'enc(a)',
                OpenAI: { apiKey: 'enc(b)', status: 'enabled', errorMessage: null, plan: 'paid' },
                Groq: { apiKey: null, status: 'disabled', errorMessage: 'requires agent and apiKey', plan: 'free' },
            },
        })) });
        const service = new TenantService(repo, fakeCipher());

        expect(await service.listLlms('t1')).toEqual([
            { adapterId: 'Claude', status: 'enabled', errorMessage: null, plan: null, keys: [{ id: 'default', status: 'enabled', weight: 1, label: null, region: null }] },
            { adapterId: 'OpenAI', status: 'enabled', errorMessage: null, plan: 'paid', keys: [{ id: 'default', status: 'enabled', weight: 1, label: null, region: null }] },
            { adapterId: 'Groq', status: 'disabled', errorMessage: 'requires agent and apiKey', plan: 'free', keys: [] }, // no key at all
        ]);
    });

    test('listLlms returns an empty array when the tenant has no llms', async () => {
        const repo = fakeTenantRepository({ get: jest.fn(async () => ({ id: 't1' })) });
        const service = new TenantService(repo, fakeCipher());

        expect(await service.listLlms('t1')).toEqual([]);
    });

    test('setDomains passes the array straight through — no cipher involved', async () => {
        const repo = fakeTenantRepository();
        const service = new TenantService(repo, fakeCipher());

        await service.setDomains('t1', ['finance', 'hr']);

        expect(repo.setDomains).toHaveBeenCalledWith('t1', ['finance', 'hr']);
    });

    test('setLlmEnabled(false) keeps the key, and getLlm stops returning it', async () => {
        const repo = fakeTenantRepository({ getLlm: jest.fn(async () => ({ apiKey: 'enc(sk)', status: 'enabled', errorMessage: null, plan: 'paid' })) });
        const service = new TenantService(repo, fakeCipher());

        await service.setLlmEnabled('t1', 'Claude', false);
        expect(repo.setLlm).toHaveBeenCalledWith('t1', 'Claude', { apiKey: 'enc(sk)', status: 'disabled', errorMessage: null, plan: 'paid' });

        repo.getLlm.mockResolvedValue({ apiKey: 'enc(sk)', status: 'disabled', plan: 'paid' });
        expect(await service.getLlm('t1', 'Claude')).toBeNull();
        await service.setLlmEnabled('t1', 'Claude', true);
        expect(repo.setLlm).toHaveBeenLastCalledWith('t1', 'Claude', { apiKey: 'enc(sk)', status: 'enabled', errorMessage: null, plan: 'paid' });
    });

    test('setLlmEnabled rejects an unknown adapter (404) and enabling one with no key (400)', async () => {
        const repo = fakeTenantRepository({ getLlm: jest.fn(async () => null) });
        const service = new TenantService(repo, fakeCipher());
        await expect(service.setLlmEnabled('t1', 'Claude', true)).rejects.toMatchObject({ httpStatus: 404 });

        repo.getLlm.mockResolvedValue({ apiKey: null, status: 'disabled', errorMessage: 'bad seed' });
        await expect(service.setLlmEnabled('t1', 'Claude', true)).rejects.toMatchObject({ httpStatus: 400 });
        expect(repo.setLlm).not.toHaveBeenCalled();
    });

    test('Connection setter forwards to the repository', () => {
        const repo = fakeTenantRepository();
        const service = new TenantService(repo, fakeCipher());
        const conn = { uri: 'mongodb://x' };

        service.Connection = conn;

        expect(repo.Connection).toBe(conn);
    });
});
