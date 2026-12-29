// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const RuntimeConfigStore = require('./RuntimeConfigStore');
const { MemoryRuntimeConfigRepository } = require('../../../infraestructure/output/repository/runtime/RuntimeConfigRepositories');

function setup({ adminRoles = null, repository = new MemoryRuntimeConfigRepository() } = {}) {
    const applied = [];
    const published = [];
    const sections = {
        limits: {
            fromConfig: { rpm: 10 },
            validate: (raw) => { if (!Number.isInteger(raw?.rpm)) throw new Error('rpm must be an integer'); return { rpm: raw.rpm }; },
            apply: (v) => applied.push(v),
        },
    };
    const messageProvider = { connect: async () => {}, subscribe: async (ch, fn) => { messageProvider.handler = fn; }, publish: async (ch, msg) => published.push(msg) };
    const store = new RuntimeConfigStore({ repository, sections, messageProvider, refreshMs: 0, adminRoles });
    return { store, applied, published, repository, messageProvider };
}

describe('RuntimeConfigStore', () => {
    test('starts from the config file; set saves, applies and announces; delete goes back to the config', async () => {
        const { store, applied, published } = setup();
        await store.init();
        expect(applied).toEqual([{ rpm: 10 }]);
        expect(await store.get('limits')).toMatchObject({ source: 'config', value: { rpm: 10 } });

        const saved = await store.set('limits', { rpm: 50 }, { origin: { username: 'ana' } });
        expect(saved).toMatchObject({ source: 'api', value: { rpm: 50 }, version: 1, updatedBy: 'ana' });
        expect(applied.at(-1)).toEqual({ rpm: 50 });
        expect(published).toHaveLength(1);
        expect((await store.list())[0]).toMatchObject({ section: 'limits', source: 'api', version: 1 });

        expect(await store.delete('limits')).toMatchObject({ source: 'config', value: { rpm: 10 } });
        expect(applied.at(-1)).toEqual({ rpm: 10 });
    });

    test('invalid values → 400 and nothing saved or applied; unknown section → 404; admin roles → 403', async () => {
        const { store, applied, repository } = setup({ adminRoles: ['ops'] });
        await store.init();
        const admin = { origin: { roles: ['ops'] } };
        await expect(store.set('limits', { rpm: 'x' }, admin)).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
        expect(await repository.list()).toEqual([]);
        expect(applied).toHaveLength(1);
        await expect(store.get('nope')).rejects.toMatchObject({ httpStatus: 404 });
        await expect(store.set('limits', { rpm: 1 }, { origin: { roles: ['user'] } })).rejects.toMatchObject({ httpStatus: 403, code: 'RUNTIME_CONFIG_FORBIDDEN' });
    });

    test('another replica\'s change arrives by pub/sub (or the periodic reload); a bad stored value keeps the last good one', async () => {
        const repository = new MemoryRuntimeConfigRepository();
        const a = setup({ repository });
        const b = setup({ repository });
        await a.store.init();
        await b.store.init();
        await a.store.set('limits', { rpm: 99 });
        await b.messageProvider.handler(); // the notification
        expect(b.applied.at(-1)).toEqual({ rpm: 99 });

        await repository.set({ section: 'limits', value: { rpm: 'broken' }, version: 7 });
        await b.store.refresh();
        expect(b.applied.at(-1)).toEqual({ rpm: 99 }); // kept

        const failing = { list: async () => { throw new Error('redis down'); } };
        const c = setup({ repository: failing });
        await c.store.refresh(); // never throws
        expect(c.applied).toEqual([]);
    });

    test('optimistic concurrency: a stale expectedVersion → 409, nothing changes; versions keep growing across a DELETE', async () => {
        const { store, applied } = setup();
        await store.init();
        const a = await store.set('limits', { rpm: 20 }, {}, { expectedVersion: 0 });
        expect(a.version).toBe(1);
        await expect(store.set('limits', { rpm: 30 }, {}, { expectedVersion: 0 })).rejects.toMatchObject({ httpStatus: 409, code: 'RUNTIME_CONFIG_CONFLICT', details: { currentVersion: 1 } });
        expect(applied.at(-1)).toEqual({ rpm: 20 });
        expect((await store.set('limits', { rpm: 30 }, {}, { expectedVersion: 1 })).version).toBe(2);
        expect(await store.delete('limits', {}, { expectedVersion: 2 })).toMatchObject({ source: 'config', value: { rpm: 10 }, version: 3 });
        expect(applied.at(-1)).toEqual({ rpm: 10 });
        expect((await store.set('limits', { rpm: 40 })).version).toBe(4); // without expectedVersion: last write wins
        expect((await store.list())[0]).toMatchObject({ source: 'api', version: 4 });
    });

    test('a concurrent writer loses the compare-and-set instead of overwriting', async () => {
        const { store, repository } = setup();
        await store.init();
        await store.set('limits', { rpm: 20 });
        const realGet = repository.get.bind(repository);
        repository.get = async (s) => { const r = await realGet(s); await repository.set({ ...r, version: r.version + 1, value: { rpm: 99 } }); repository.get = realGet; return r; };
        await expect(store.set('limits', { rpm: 30 })).rejects.toMatchObject({ httpStatus: 409, code: 'RUNTIME_CONFIG_CONFLICT' });
        expect((await store.get('limits')).value).toEqual({ rpm: 99 });
    });

    test('history (newest first) and rollback to a previous version or to the config', async () => {
        const { store, applied } = setup();
        await store.init();
        await store.set('limits', { rpm: 20 }, { origin: { username: 'ana' } });
        await store.set('limits', { rpm: 30 }, { origin: { username: 'bob' } });
        await store.delete('limits');
        const history = await store.history('limits');
        expect(history.map(h => h.version)).toEqual([3, 2, 1]);
        expect(history[0]).toMatchObject({ deleted: true });
        expect(history[2]).toMatchObject({ value: { rpm: 20 }, updatedBy: 'ana' });
        expect(await store.rollback('limits', 1)).toMatchObject({ source: 'api', value: { rpm: 20 }, version: 4 });
        expect(applied.at(-1)).toEqual({ rpm: 20 });
        expect(await store.rollback('limits', 3)).toMatchObject({ source: 'config', version: 5 });
        await expect(store.rollback('limits', 42)).rejects.toMatchObject({ httpStatus: 404, code: 'RUNTIME_CONFIG_VERSION_NOT_FOUND' });
    });

    test('another replica picks up a DELETE (tombstone version) on refresh', async () => {
        const repository = new (require('../../../infraestructure/output/repository/runtime/RuntimeConfigRepositories').MemoryRuntimeConfigRepository)();
        const one = setup({ repository });
        const two = setup({ repository });
        await one.store.init(); await two.store.init();
        await one.store.set('limits', { rpm: 20 });
        await two.store.refresh();
        expect(two.applied.at(-1)).toEqual({ rpm: 20 });
        await one.store.delete('limits');
        await two.store.refresh();
        expect(two.applied.at(-1)).toEqual({ rpm: 10 });
    });
});
