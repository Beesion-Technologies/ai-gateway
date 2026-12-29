// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AccountService = require('./AccountService');

function fakeAccountRepository(overrides = {}) {
    return {
        create: jest.fn(),
        get: jest.fn(),
        listByTenant: jest.fn(),
        getByUsername: jest.fn(),
        getByApiKeyHash: jest.fn(),
        remove: jest.fn(),
        addUser: jest.fn(),
        removeUser: jest.fn(),
        ...overrides
    };
}

function fakeCipher() {
    return {
        encrypt: jest.fn((v) => `enc(${v})`),
        decrypt: jest.fn((v) => v.replace(/^enc\((.*)\)$/, '$1')),
    };
}

function fakeHasher(overrides = {}) {
    return {
        hash: jest.fn((v) => `hash(${v})`),
        ...overrides
    };
}

describe('AccountService', () => {
    test('create/get/listByTenant/remove delegate to the repository', async () => {
        const repo = fakeAccountRepository({
            create: jest.fn(async (tenantId, name) => ({ id: 'a1', tenantId, name })),
            get: jest.fn(async () => ({ id: 'a1' })),
            listByTenant: jest.fn(async () => [{ id: 'a1' }]),
        });
        const service = new AccountService(repo, fakeHasher());

        expect(await service.create('t1', 'Sales')).toEqual({ id: 'a1', tenantId: 't1', name: 'Sales' });
        expect(await service.get('a1')).toEqual({ id: 'a1' });
        expect(await service.listByTenant('t1')).toEqual([{ id: 'a1' }]);
        await service.remove('a1');
        expect(repo.remove).toHaveBeenCalledWith('a1');
    });

    test('addUser hashes the plaintext key before persisting — repository never sees plaintext', async () => {
        const repo = fakeAccountRepository();
        const hasher = fakeHasher();
        const service = new AccountService(repo, hasher);

        await service.addUser('a1', 'alice', 'sk-user-plain');

        expect(hasher.hash).toHaveBeenCalledWith('sk-user-plain');
        expect(repo.addUser).toHaveBeenCalledWith('a1', 'alice', 'hash(sk-user-plain)', null);
    });

    test('addUser also stores the key encrypted when a cipher is given', async () => {
        const repo = fakeAccountRepository();
        const service = new AccountService(repo, fakeHasher(), fakeCipher());

        await service.addUser('a1', 'alice', 'sk-user-plain');

        expect(repo.addUser).toHaveBeenCalledWith('a1', 'alice', 'hash(sk-user-plain)', 'enc(sk-user-plain)');
    });

    test('addUser stores a null hash when no apikey is given — apikey is optional', async () => {
        const repo = fakeAccountRepository();
        const hasher = fakeHasher();
        const service = new AccountService(repo, hasher);

        await service.addUser('a1', 'alice');

        expect(hasher.hash).not.toHaveBeenCalled();
        expect(repo.addUser).toHaveBeenCalledWith('a1', 'alice', null, null);
    });

    test('removeUser/getByUsername delegate to the repository', async () => {
        const repo = fakeAccountRepository({
            getByUsername: jest.fn(async (u) => (u === 'alice' ? { id: 'a1', users: [{ username: 'alice' }] } : null)),
        });
        const service = new AccountService(repo, fakeHasher());

        await service.removeUser('a1', 'alice');
        expect(repo.removeUser).toHaveBeenCalledWith('a1', 'alice');

        expect(await service.getByUsername('alice')).toEqual({ id: 'a1', users: [{ username: 'alice' }] });
        expect(await service.getByUsername('bob')).toBeNull();
    });

    test('listUsers returns the account\'s users without their stored hash/ciphertext', async () => {
        const users = [{ username: 'alice', apikeyHash: 'hash(x)', apikeyEncrypted: 'enc(x)' }, { username: 'bob', apikeyHash: null }];
        const repo = fakeAccountRepository({ get: jest.fn(async () => ({ id: 'a1', users })) });
        const service = new AccountService(repo, fakeHasher());
        service.setConfigUsernames(['alice']);

        expect(await service.listUsers('a1')).toEqual([
            { username: 'alice', hasApiKey: true, apikeyFromConfig: true },
            { username: 'bob', hasApiKey: false, apikeyFromConfig: false },
        ]);
    });

    test('toPublic strips the stored hash/ciphertext from an account', () => {
        const service = new AccountService(fakeAccountRepository(), fakeHasher());
        const account = { id: 'a1', name: 'Sales', users: [{ username: 'alice', apikeyHash: 'h', apikeyEncrypted: 'e' }] };

        expect(service.toPublic(account)).toEqual({ id: 'a1', name: 'Sales', users: [{ username: 'alice', hasApiKey: true, apikeyFromConfig: false }] });
        expect(service.toPublic(null)).toBeNull();
    });

    test('generateApiKey stores a new random bz_us_ key for an existing user and returns it', async () => {
        const repo = fakeAccountRepository({ get: jest.fn(async () => ({ id: 'a1', users: [{ username: 'alice' }] })) });
        const service = new AccountService(repo, fakeHasher(), fakeCipher());

        const { username, apikey } = await service.generateApiKey('a1', 'alice');
        const again = await service.generateApiKey('a1', 'alice');

        expect(username).toBe('alice');
        expect(apikey).toMatch(/^bz_us_[0-9a-f]{32}$/);
        expect(again.apikey).not.toBe(apikey);
        expect(repo.addUser).toHaveBeenCalledWith('a1', 'alice', `hash(${apikey})`, `enc(${apikey})`);
    });

    test('generateApiKey fails with 404 for a user that is not in the account', async () => {
        const repo = fakeAccountRepository({ get: jest.fn(async () => ({ id: 'a1', users: [] })) });
        const service = new AccountService(repo, fakeHasher(), fakeCipher());

        await expect(service.generateApiKey('a1', 'bob')).rejects.toMatchObject({ httpStatus: 404 });
        expect(repo.addUser).not.toHaveBeenCalled();
    });

    test('getUserApiKey decrypts the user\'s key; null when it has none or only a hash', async () => {
        const account = { id: 'a1', users: [
            { username: 'alice', apikeyHash: 'h', apikeyEncrypted: 'enc(sk-alice)' },
            { username: 'old', apikeyHash: 'h' },
        ] };
        const repo = fakeAccountRepository({ getByUsername: jest.fn(async (u) => (u === 'nobody' ? null : account)) });
        const service = new AccountService(repo, fakeHasher(), fakeCipher());

        expect(await service.getUserApiKey('alice')).toEqual({ username: 'alice', accountId: 'a1', apikey: 'sk-alice' });
        expect(await service.getUserApiKey('old')).toEqual({ username: 'old', accountId: 'a1', apikey: null });
        expect(await service.getUserApiKey('nobody')).toEqual({ username: 'nobody', accountId: null, apikey: null });
        expect(await service.getUserApiKey(null)).toEqual({ username: null, accountId: null, apikey: null });
    });

    test('listUsers returns an empty array when the account has no users', async () => {
        const repo = fakeAccountRepository({ get: jest.fn(async () => ({ id: 'a1' })) });
        const service = new AccountService(repo, fakeHasher());

        expect(await service.listUsers('a1')).toEqual([]);
    });

    test('resolveUserByApiKey hashes the presented key and resolves the matching username', async () => {
        const account = { id: 'a1', users: [{ username: 'alice', apikeyHash: 'hash(sk-user-plain)' }] };
        const repo = fakeAccountRepository({
            getByApiKeyHash: jest.fn(async (h) => (h === 'hash(sk-user-plain)' ? account : null)),
        });
        const hasher = fakeHasher();
        const service = new AccountService(repo, hasher);

        const resolved = await service.resolveUserByApiKey('sk-user-plain');

        expect(hasher.hash).toHaveBeenCalledWith('sk-user-plain');
        expect(repo.getByApiKeyHash).toHaveBeenCalledWith('hash(sk-user-plain)');
        expect(resolved).toEqual({ account, username: 'alice' });
    });

    test('resolveUserByApiKey returns null when no account matches the hash', async () => {
        const repo = fakeAccountRepository({ getByApiKeyHash: jest.fn(async () => null) });
        const service = new AccountService(repo, fakeHasher());

        expect(await service.resolveUserByApiKey('sk-unknown')).toBeNull();
    });
    test('resolveUserByApiKey falls back to the legacy hash of keys stored before h2', async () => {
        const account = { id: 'a1', users: [{ username: 'bob', apikeyHash: 'old(k)' }] };
        const repo = fakeAccountRepository({ getByApiKeyHash: jest.fn(async (h) => (h === 'old(k)' ? account : null)) });
        const hasher = fakeHasher({ candidates: jest.fn((v) => [`h2(${v})`, `old(${v})`]) });
        const service = new AccountService(repo, hasher);

        expect(await service.resolveUserByApiKey('k')).toEqual({ account, username: 'bob' });
        expect(repo.getByApiKeyHash.mock.calls.map(c => c[0])).toEqual(['h2(k)', 'old(k)']);
    });
});
