// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const DocumentSecureDataPolicyRepository = require('./DocumentSecureDataPolicyRepository');
const DocumentSecureDataConfigurationRepository = require('./DocumentSecureDataConfigurationRepository');
const DocumentSecureDataPolicyVersionRepository = require('./DocumentSecureDataPolicyVersionRepository');
const DocumentSecureDataTestRepository = require('./DocumentSecureDataTestRepository');
const MemoryDocumentRepository = require('../document/MemoryDocumentRepository');

const policy = { filters: [{ name: 'regex', type: 'regex', customPatterns: [{ entity: 'X', pattern: 'a.b$' }] }] };

describe('DocumentSecureDataPolicyRepository (default assignment)', () => {
    test('round-trips the default assignment and removes it', async () => {
        const repo = new DocumentSecureDataPolicyRepository(new MemoryDocumentRepository());
        expect(await repo.get()).toBeNull();
        await repo.save({ configuration: 'cfg', version: '1.2.0', enabled: true, updatedAt: 't', updatedBy: 'ana' });
        expect(await repo.get()).toEqual({ configuration: 'cfg', version: '1.2.0', enabled: true, updatedAt: 't', updatedBy: 'ana' });
        await repo.remove();
        expect(await repo.get()).toBeNull();
    });

    test('reads the single policy stored before versions existed (migration)', async () => {
        const docs = new MemoryDocumentRepository();
        await docs.save({ name: 'secure-data-policy:global', policy: JSON.stringify(policy), version: 3, updatedAt: 't', updatedBy: 'ana' });
        const repo = new DocumentSecureDataPolicyRepository(docs);
        expect(await repo.getLegacy()).toEqual({ policy, version: 3, updatedAt: 't', updatedBy: 'ana' });
        expect(await repo.get()).toBeNull();
    });
});

describe('DocumentSecureDataConfigurationRepository', () => {
    test('configurations and their drafts', async () => {
        const repo = new DocumentSecureDataConfigurationRepository(new MemoryDocumentRepository());
        await repo.save({ name: 'b-cfg', description: 'B', createdAt: 't' });
        await repo.save({ name: 'a-cfg', createdAt: 't', createdBy: 'ana' });
        expect((await repo.list()).map(c => c.name)).toEqual(['a-cfg', 'b-cfg']);
        expect(await repo.get('b-cfg')).toEqual({ name: 'b-cfg', description: 'B', createdAt: 't', createdBy: null });

        await repo.saveDraft({ configuration: 'a-cfg', policy, baseVersion: '1.0.0', updatedAt: 't' });
        expect(await repo.getDraft('a-cfg')).toEqual({ configuration: 'a-cfg', policy, baseVersion: '1.0.0', updatedAt: 't', updatedBy: null });
        expect((await repo.list()).length).toBe(2); // drafts never show up as configurations

        await repo.remove('a-cfg');
        expect(await repo.get('a-cfg')).toBeNull();
        expect(await repo.getDraft('a-cfg')).toBeNull();
    });
});

describe('DocumentSecureDataPolicyVersionRepository', () => {
    test('insert-only per (configuration, version); status and selfTest can change', async () => {
        const repo = new DocumentSecureDataPolicyVersionRepository(new MemoryDocumentRepository());
        const v = { configuration: 'cfg', version: '1.0.0', policy, notes: 'n', status: 'published', publishedAt: 't', publishedBy: 'ana', selfTest: null };
        await repo.insert(v);
        await repo.insert({ ...v, version: '1.1.0' });
        await repo.insert({ ...v, configuration: 'other' });
        await expect(repo.insert(v)).rejects.toMatchObject({ httpStatus: 409, code: 'SECURE_DATA_VERSION_CONFLICT' });

        expect((await repo.list('cfg')).map(x => x.version).sort()).toEqual(['1.0.0', '1.1.0']);
        await repo.update('cfg', '1.0.0', { status: 'retired', selfTest: { status: 'passed' } });
        expect(await repo.get('cfg', '1.0.0')).toEqual({ ...v, status: 'retired', selfTest: { status: 'passed' } });
        await expect(repo.update('cfg', '9.9.9', {})).rejects.toMatchObject({ httpStatus: 404 });
    });
});

describe('DocumentSecureDataTestRepository', () => {
    test('test cases per configuration', async () => {
        const repo = new DocumentSecureDataTestRepository(new MemoryDocumentRepository());
        const t = { id: 't1', configuration: 'cfg', versions: '^1.0.0', name: 'a', text: 'x', expect: { blocked: false } };
        await repo.save(t);
        await repo.save({ ...t, id: 't2', configuration: 'other' });
        expect(await repo.list('cfg')).toEqual([t]);
        expect(await repo.get('cfg', 't1')).toEqual(t);
        await repo.remove('cfg', 't1');
        expect(await repo.list('cfg')).toEqual([]);
    });
});
