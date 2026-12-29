// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mockDocs = Array.from({ length: 5 }, (_, i) => ({
    name: `t${i}`, annotations: { connection: 'c', enabled: true }, skills: [{ id: `s${i}`, name: `s${i}` }],
}));
const mockFind = jest.fn(async () => mockDocs);
jest.mock('@blazedpath/commons', () => ({
    BlzMongodb: { mongodbFind: (...args) => mockFind(...args), mongodbCountDocuments: async () => 5 },
}));

const MongoDbDocumentRepository = require('./MongoDbDocumentRepository');
const MemoryDocumentRepository = require('./MemoryDocumentRepository');

// GET /mcp/tools/search?limit=2&offset=2 hands both over as strings.
describe('paging with query string values', () => {
    beforeEach(() => mockFind.mockClear());

    test('MongoDb search() gives the driver numbers', async () => {
        const page = await new MongoDbDocumentRepository('Tools').search({ limit: '2', offset: '2' });

        expect(mockFind.mock.calls[0][3]).toMatchObject({ limit: 2, skip: 2 });
        expect(page).toMatchObject({ total: 5, limit: 2, offset: 2 });
    });

    test('MongoDb search() falls back to the defaults on invalid values', async () => {
        await new MongoDbDocumentRepository('Tools').search({ limit: 'x', offset: '' });

        expect(mockFind.mock.calls[0][3]).toMatchObject({ limit: 20, skip: 0 });
    });

    test('Memory search() returns the requested page', async () => {
        const repo = new MemoryDocumentRepository();
        await repo.saveMany(mockDocs);

        const { items } = await repo.search({ limit: '2', offset: '2' });

        expect(items.map(t => t.name)).toEqual(['t2', 't3']);
    });

    test.each([['MongoDb', () => new MongoDbDocumentRepository('Cards')], ['Memory', () => new MemoryDocumentRepository()]])(
        '%s searchSkills() returns the requested page', async (_, build) => {
            const repo = build();
            if (repo instanceof MemoryDocumentRepository) await repo.saveMany(mockDocs);

            const { items } = await repo.searchSkills({ limit: '2', offset: '2' });

            expect(items.map(i => i.skill.id)).toEqual(['s2', 's3']);
        });
});

// MCP resources are stored by name (with the connection's prefix) and read by uri.
describe('getByUri()', () => {
    beforeEach(() => mockFind.mockClear());

    test('MongoDb filters by uri, leaving deleted documents out', async () => {
        mockFind.mockResolvedValueOnce([{ name: 'orders_Guides/Orders', uri: 'resource://Guides/Orders.md' }]);
        const repo = new MongoDbDocumentRepository('Resources');

        expect(await repo.getByUri('resource://Guides/Orders.md')).toMatchObject({ name: 'orders_Guides/Orders' });
        expect(mockFind.mock.calls[0][2]).toEqual({ uri: { $eq: 'resource://Guides/Orders.md' }, 'annotations.deleted': { $ne: true } });

        mockFind.mockResolvedValueOnce([]);
        expect(await repo.getByUri('resource://Nope.md')).toBeNull();
    });

    test('Memory skips a deleted document with the same uri', async () => {
        const repo = new MemoryDocumentRepository();
        await repo.saveMany([
            { name: 'a', uri: 'resource://x.md', annotations: { deleted: true } },
            { name: 'b', uri: 'resource://x.md', annotations: {} },
        ]);

        expect(await repo.getByUri('resource://x.md')).toMatchObject({ name: 'b' });
        expect(await repo.getByUri('resource://y.md')).toBeNull();
    });
});
