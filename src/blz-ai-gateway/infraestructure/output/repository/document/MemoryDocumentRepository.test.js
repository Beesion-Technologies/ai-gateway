// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const MemoryDocumentRepository = require('./MemoryDocumentRepository');

function tool(name, overrides = {}) {
    return { name, description: name, annotations: { connection: 'conn1', enabled: true }, ...overrides };
}

describe('MemoryDocumentRepository', () => {
    describe('domain filtering (see TenantDomainResolver)', () => {
        test('list() returns everything when domains is null/absent', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(tool('a', { annotations: { connection: 'conn1', enabled: true, domain: 'finance' } }));
            await repo.save(tool('b'));

            const { records } = await repo.list({ connection: 'conn1' });

            expect(records.map(r => r.name)).toEqual(['a', 'b']);
        });

        test('list() keeps undomained entities visible and filters only domain-tagged ones', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(tool('finance-tool', { annotations: { connection: 'conn1', enabled: true, domain: 'finance' } }));
            await repo.save(tool('hr-tool', { annotations: { connection: 'conn1', enabled: true, domain: 'hr' } }));
            await repo.save(tool('open-tool'));

            const { records } = await repo.list({ connection: 'conn1', domains: ['finance'] });

            expect(records.map(r => r.name).sort()).toEqual(['finance-tool', 'open-tool']);
        });

        test('search() applies the same domain filter', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(tool('finance-tool', { annotations: { connection: 'conn1', enabled: true, domain: 'finance' } }));
            await repo.save(tool('hr-tool', { annotations: { connection: 'conn1', enabled: true, domain: 'hr' } }));

            const { items, total } = await repo.search({ domains: ['finance'] });

            expect(total).toBe(1);
            expect(items[0].name).toBe('finance-tool');
        });
    });

    describe('searchSkills (previously entirely missing — see AgentGateway.searchSkills)', () => {
        function agentCard(name, skills, overrides = {}) {
            return { name, description: name, skills, annotations: { connection: 'conn1', enabled: true }, ...overrides };
        }

        test('flattens skills across every agent into { agentName, skill } pairs', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(agentCard('agentA', [{ id: 's1', name: 'search', description: 'find' }, { id: 's2', name: 'waive', description: 'waive' }]));
            await repo.save(agentCard('agentB', [{ id: 's3', name: 'lookup', description: 'lookup' }]));

            const { items, total } = await repo.searchSkills({});

            expect(total).toBe(3);
            expect(items).toEqual(expect.arrayContaining([
                { agentName: 'agentA', skill: { id: 's1', name: 'search', description: 'find' } },
                { agentName: 'agentA', skill: { id: 's2', name: 'waive', description: 'waive' } },
                { agentName: 'agentB', skill: { id: 's3', name: 'lookup', description: 'lookup' } },
            ]));
        });

        test('filters by skill id/name/description and by cardName', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(agentCard('debtorAgent', [{ id: 's1', name: 'search', description: 'find a debtor' }]));
            await repo.save(agentCard('billingAgent', [{ id: 's2', name: 'refund', description: 'issue a refund' }]));

            const bySkillName = await repo.searchSkills({ name: 'search' });
            expect(bySkillName.total).toBe(1);
            expect(bySkillName.items[0].agentName).toBe('debtorAgent');

            const byCardName = await repo.searchSkills({ cardName: 'billing' });
            expect(byCardName.total).toBe(1);
            expect(byCardName.items[0].agentName).toBe('billingAgent');
        });

        test('filters by domains — a skill with no domain stays visible, a domain-tagged skill only matches its own', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(agentCard('agentA', [
                { id: 's1', name: 'search', description: 'find', domain: 'finance' },
                { id: 's2', name: 'lookup', description: 'lookup' } // no domain -> always visible
            ]));
            await repo.save(agentCard('agentB', [{ id: 's3', name: 'refund', description: 'refund', domain: 'hr' }]));

            const { items, total } = await repo.searchSkills({ domains: ['finance'] });

            expect(total).toBe(2);
            expect(items.map(i => i.skill.id).sort()).toEqual(['s1', 's2']);
        });

        test('respects limit/offset pagination', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(agentCard('agentA', [
                { id: 's1', name: 'a', description: '' },
                { id: 's2', name: 'b', description: '' },
                { id: 's3', name: 'c', description: '' }
            ]));

            const { items, total } = await repo.searchSkills({ limit: 2, offset: 1 });

            expect(total).toBe(3);
            expect(items).toHaveLength(2);
        });
    });

    describe('findByConnection', () => {
        test('returns every document of the connection, disabled and deleted included, sorted by name', async () => {
            const repo = new MemoryDocumentRepository();
            await repo.save(tool('b', { annotations: { connection: 'conn1', enabled: false } }));
            await repo.save(tool('a', { annotations: { connection: 'conn1', enabled: true, deleted: true } }));
            await repo.save(tool('c'));
            await repo.save(tool('other', { annotations: { connection: 'conn2', enabled: true } }));

            const docs = await repo.findByConnection('conn1');

            expect(docs.map(d => d.name)).toEqual(['a', 'b', 'c']);
        });
    });
});
