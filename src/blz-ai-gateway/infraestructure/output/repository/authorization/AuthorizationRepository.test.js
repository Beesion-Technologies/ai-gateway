// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

jest.mock('@blazedpath/commons', () => {
    // Only BlzMongodb is replaced; every other export is the real one.
    const actual = jest.requireActual('@blazedpath/commons');
    const BlzMongodb = { mongodbFind: jest.fn(async () => []) };
    return new Proxy(actual, { get: (target, key) => (key === 'BlzMongodb' ? BlzMongodb : target[key]) });
});
const BlzMongodb = require('@blazedpath/commons').BlzMongodb;
const AuthorizationRepository = require('./AuthorizationRepository.js');
const MongoDbDocumentRepository = require('../document/MongoDbDocumentRepository.js');

const lastQuery = () => BlzMongodb.mongodbFind.mock.calls.at(-1)[2];

describe('AuthorizationRepository — list() of roles/permissions', () => {
    beforeEach(() => BlzMongodb.mongodbFind.mockClear());

    test('does not filter on annotations.enabled (roles/permissions have no annotations)', async () => {
        const repo = new AuthorizationRepository({ prefix: 'Test' });
        await repo.listRoles();
        expect(lastQuery()).not.toHaveProperty(['annotations.enabled']);
        await repo.listPermissions();
        expect(lastQuery()).not.toHaveProperty(['annotations.enabled']);
    });

    test('MCP document collections still list only enabled documents', async () => {
        await new MongoDbDocumentRepository('TestTools').list();
        expect(lastQuery()).toHaveProperty(['annotations.enabled'], { $eq: true });
    });
});

describe('AuthorizationRepository — adapter', () => {
    beforeEach(() => BlzMongodb.mongodbFind.mockClear());

    test('memory: permissions and roles live in-process, MongoDB is never touched', async () => {
        const repo = new AuthorizationRepository({ prefix: 'Test', adapter: 'memory' });
        await repo.savePermission({ name: 'kb_read', tools: ['knowledge_search'] });
        await repo.saveRole({ name: 'reader', permissions: ['kb_read'] });
        expect(await repo.getPermission('kb_read')).toMatchObject({ tools: ['knowledge_search'] });
        expect(await repo.existsRole('reader')).toBe(true);
        expect((await repo.listRoles()).records.map(r => r.name)).toEqual(['reader']);
        expect(BlzMongodb.mongodbFind).not.toHaveBeenCalled();
    });

    test('unknown adapter is rejected', () => {
        expect(() => new AuthorizationRepository({ prefix: 'Test', adapter: 'redis' })).toThrow(/Unknown adapter/);
    });
});
