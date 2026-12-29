// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AuditService = require('./AuditService');
const AuditedFacade = require('./AuditedFacade');
const PrivacyService = require('../privacy/PrivacyService');
const { MemoryAuditRepository } = require('../../../infraestructure/output/repository/audit/AuditRepositories');
const AiGateway = require('../../facade/AiGateway');
const MemoryConversationRepository = require('../../../infraestructure/output/repository/conversation/MemoryConversationRepository');
const MemoryExchangeRepository = require('../../../infraestructure/output/repository/exchange/MemoryExchangeRepository');
const MemoryExchangeTraceRepository = require('../../../infraestructure/output/repository/exchangeTrace/MemoryExchangeTraceRepository');
const MemoryUsageRepository = require('../../../infraestructure/output/repository/usage/MemoryUsageRepository');
const ForbiddenError = require('../../helper/ForbiddenError');

const md = (username, roles = []) => ({ origin: { username, roles } });

describe('AuditService', () => {
    test('redacts secrets by key and by position; never stores results; outcome ok / denied / error', async () => {
        const repo = new MemoryAuditRepository();
        const audit = new AuditService({ repository: repo, flushMs: 0 });
        audit.record({ action: 'tenantSetLlm', resource: { type: 'tenant', id: 't1' }, args: ['t1', 'Claude', 'sk-ant-REAL', 'paid'], secretArgs: [2], metadata: md('ana') });
        audit.record({ action: 'mcpAddConnection', resource: { type: 'mcpConnection', id: 'crm' }, args: [{ name: 'crm', headers: { Authorization: 'Bearer x' }, auth: { apiKey: 'k', password: 'p' } }], metadata: md('ana') });
        audit.record({ action: 'finopsSaveLimit', resource: { type: 'finopsLimit', id: 'l' }, args: ['l'], metadata: md('bob'), error: new ForbiddenError('no', 'LIMIT_FORBIDDEN') });
        audit.record({ action: 'tenantRemove', resource: { type: 'tenant', id: 'x' }, args: ['x'], metadata: md('bob'), error: Object.assign(new Error('boom'), { httpStatus: 404, code: 'NOT_FOUND' }) });
        const { events } = await audit.query({});
        const byAction = Object.fromEntries(events.map(e => [e.action, e]));
        expect(byAction.tenantSetLlm.params).toEqual(['t1', 'Claude', '[REDACTED]', 'paid']);
        expect(JSON.stringify(events)).not.toMatch(/sk-ant-REAL|Bearer x|"k"|"p"/);
        expect(byAction.mcpAddConnection.params[0]).toMatchObject({ name: 'crm', headers: { Authorization: '[REDACTED]' }, auth: { apiKey: '[REDACTED]', password: '[REDACTED]' } });
        expect(byAction.finopsSaveLimit).toMatchObject({ outcome: 'denied', errorCode: 'LIMIT_FORBIDDEN', httpStatus: 403, actor: { username: 'bob' } });
        expect(byAction.tenantRemove).toMatchObject({ outcome: 'error', httpStatus: 404 });
        expect((await audit.query({ actor: 'ana' })).events).toHaveLength(2);
    });

    test('a failing store never loses events nor (failMode open) blocks; closed refuses while failing', async () => {
        let failing = true;
        const repo = new MemoryAuditRepository();
        const flaky = { append: async (e) => { if (failing) throw new Error('down'); return repo.append(e); }, query: (f) => repo.query(f) };
        const open = new AuditService({ repository: flaky, flushMs: 0 });
        open.record({ action: 'a', resource: {}, metadata: {} });
        await open.flush();
        expect(() => open.assertAvailable()).not.toThrow();
        failing = false;
        await open.flush();
        expect((await repo.query({})).events).toHaveLength(1);

        failing = true;
        const closed = new AuditService({ repository: flaky, flushMs: 0, failMode: 'closed' });
        closed.record({ action: 'a', resource: {}, metadata: {} });
        await closed.flush();
        expect(() => closed.assertAvailable()).toThrow(expect.objectContaining({ httpStatus: 503, code: 'AUDIT_UNAVAILABLE' }));
    });

    test('readers: security.auditReaderRoles → 403 for others', async () => {
        const audit = new AuditService({ repository: new MemoryAuditRepository(), flushMs: 0, readerRoles: ['auditor'] });
        await expect(audit.query({}, md('ana'))).rejects.toMatchObject({ httpStatus: 403 });
        await expect(audit.query({}, md('ana', ['auditor']))).resolves.toMatchObject({ events: [], total: 0 });
    });
});

describe('AuditedFacade', () => {
    test('every write method of the real facade is audited unless explicitly runtime; reads are not', () => {
        const methods = AuditedFacade.auditedMethods(Object.create(AiGateway.prototype));
        for (const m of ['tenantSetLlm', 'accountCreateApiKey', 'finopsSaveLimit', 'runtimeConfigSet', 'secureDataSetPolicy', 'mcpAddConnection', 'a2aLoadAuthorization', 'tenantSetNetwork', 'privacyEraseUser', 'llmSetPrice']) {
            expect(methods).toContain(m);
        }
        for (const m of ['tenantGet', 'usageList', 'llmCall', 'a2aInsertExchange', 'llmGenerateImage', 'auditList']) expect(methods).not.toContain(m);
    });

    test('wraps the instance: records success and failure with the caller and resource', async () => {
        class Facade {
            async tenantSetLlm(tenantId, adapterId, apiKey, plan, metadata = {}) { return { tenantId }; }
            async tenantRemove(id, metadata = {}) { throw Object.assign(new Error('nope'), { httpStatus: 404 }); }
            async tenantGet(id) { return { id }; }
        }
        const f = new Facade();
        const repo = new MemoryAuditRepository();
        const audit = new AuditService({ repository: repo, flushMs: 0 });
        expect(AuditedFacade.install(f, audit)).toEqual(['tenantRemove', 'tenantSetLlm']);
        await f.tenantSetLlm('t1', 'Claude', 'sk-secret', null, md('ana'));
        await expect(f.tenantRemove('t9', md('ana'))).rejects.toThrow('nope');
        await f.tenantGet('t1');
        const { events } = await audit.query({});
        expect(events.map(e => [e.action, e.outcome, e.resource.id, e.actor.username]).sort()).toEqual([['tenantRemove', 'error', 't9', 'ana'], ['tenantSetLlm', 'ok', 't1', 'ana']]);
        expect(JSON.stringify(events)).not.toContain('sk-secret');
    });

    test('records the state before and after (redacted), the actor\'s Tenant; get by id, offset and total', async () => {
        class Facade {
            constructor() { this.cfg = { source: 'config', version: null, value: { rules: [] } }; this._accountService = { getByUsername: async (u) => ({ tenantId: `ten-${u}` }) }; }
            async runtimeConfigGet(section) { return this.cfg; }
            async runtimeConfigSet(section, value, metadata = {}) { this.cfg = { source: 'api', version: 1, value }; return this.cfg; }
            async tenantGet(id) { return { id, llms: [{ adapterId: 'Claude', apiKeyEncrypted: 'v2:abc' }], domains: ['a'] }; }
            async tenantSetDomains(id, domains, metadata = {}) { }
        }
        const f = new Facade();
        const audit = new AuditService({ repository: new MemoryAuditRepository(), flushMs: 0 });
        AuditedFacade.install(f, audit);
        await f.runtimeConfigSet('rateLimits', { rules: [{ scope: 'user', rpm: 5 }] }, md('ana'));
        await f.tenantSetDomains('t1', ['b'], md('bob'));
        const { events, total, offset } = await audit.query({ limit: 1, offset: 1 });
        expect([total, offset, events.length]).toEqual([2, 1, 1]);
        const all = (await audit.query({})).events;
        const set = all.find(e => e.action === 'runtimeConfigSet');
        expect(set).toMatchObject({ before: { source: 'config', value: { rules: [] } }, after: { source: 'api', version: 1, value: { rules: [{ rpm: 5 }] } }, actor: { username: 'ana', tenantId: 'ten-ana' } });
        const tenant = all.find(e => e.action === 'tenantSetDomains');
        expect(tenant.before.llms[0].apiKeyEncrypted).toBe('[REDACTED]');
        expect(await audit.get(set.id)).toMatchObject({ id: set.id, action: 'runtimeConfigSet' });
        await expect(audit.get('nope')).rejects.toMatchObject({ httpStatus: 404, code: 'AUDIT_EVENT_NOT_FOUND' });
        expect((await audit.query({ actorTenant: 'ten-bob' })).events.map(e => e.action)).toEqual(['tenantSetDomains']);
    });

    test('an erased user is recorded by alias, never by name', async () => {
        class Facade { constructor() { this.privacy = { alias: (u) => `deleted:${u.length}` }; } async privacyEraseUser(username, metadata = {}) { return {}; } }
        const f = new Facade();
        const audit = new AuditService({ repository: new MemoryAuditRepository(), flushMs: 0 });
        AuditedFacade.install(f, audit);
        await f.privacyEraseUser('ana', md('dpo'));
        const [e] = (await audit.query({})).events;
        expect(e).toMatchObject({ action: 'privacyEraseUser', resource: { id: 'deleted:3' }, params: ['deleted:3'] });
        expect(JSON.stringify(e)).not.toContain('"ana"');
    });
});

describe('PrivacyService.erasures', () => {
    test('lists erasures by alias with where the user was; by username answers whether that user was erased', async () => {
        const accounts = new Map([['ana', { id: 'acc1', name: 'Ventas', tenantId: 'ten1' }]]);
        const accountService = { getByUsername: async (u) => accounts.get(u) ?? null };
        const privacy = new PrivacyService({ conversationRepository: { list: async () => [] }, exchangeRepository: {}, adminRoles: ['dpo'], salt: 's' });
        class Facade {
            constructor() { this.privacy = privacy; this._accountService = accountService; }
            async privacyEraseUser(username) { accounts.delete(username); return {}; }
        }
        const f = new Facade();
        const audit = new AuditService({ repository: new MemoryAuditRepository(), flushMs: 0, readerRoles: ['auditor'] });
        AuditedFacade.install(f, audit);
        await f.privacyEraseUser('ana', md('dpo', ['dpo']));
        await f.privacyEraseUser('beto', md('dpo', ['dpo']));

        await expect(privacy.erasures(audit, {}, md('x'))).rejects.toMatchObject({ httpStatus: 403 });
        const all = await privacy.erasures(audit, {}, md('dpo', ['dpo'])); // a privacy admin needs no audit reader role
        expect(all.erasures).toHaveLength(2);
        expect(JSON.stringify(all)).not.toMatch(/"ana"|"beto"/);
        const ana = all.erasures.find(e => e.alias === privacy.alias('ana'));
        expect(ana).toMatchObject({ outcome: 'ok', erasedBy: 'dpo', accountId: 'acc1', accountName: 'Ventas', tenantId: 'ten1' });

        expect(await privacy.erasures(audit, { username: 'ana' }, md('dpo', ['dpo']))).toMatchObject({ alias: privacy.alias('ana'), erased: true, erasures: [{ accountName: 'Ventas' }] });
        expect(await privacy.erasures(audit, { username: 'carla' }, md('dpo', ['dpo']))).toMatchObject({ erased: false, erasures: [] });
    });
});

describe('PrivacyService.eraseUser', () => {
    test('deletes conversations, exchanges and traces, anonymizes usage, revokes keys; counts only', async () => {
        const conv = new MemoryConversationRepository();
        const exch = new MemoryExchangeRepository();
        const exchTraces = new MemoryExchangeTraceRepository();
        const traces = new Map([['task-1', ['x']]]);
        const traceRepository = { delete: async (id) => traces.delete(id) };
        const vault = new Map([['task-1', 'ciphertext']]);
        const usage = new MemoryUsageRepository();
        await usage.append([{ id: 'u1', username: 'ana', content: { request: 'hola' }, costMicroUsd: 10 }, { id: 'u2', username: 'beto' }]);
        const c = await conv.create('ana', 'agent', 'p', 'code');
        await conv.removeConversation(c.id, 'ana'); // soft-deleted conversations are erased too
        const e = await exch.insert({ conversationId: c.id, request: 'mi dato' });
        await exchTraces.save({ exchangeId: e.id ?? 'e1', conversationId: c.id, taskId: 'task-1' });
        const keys = [{ id: 'ak_1', status: 'active' }];
        const accountService = {
            getByUsername: async () => ({ id: 'acc' }), listApiKeys: async () => keys,
            revokeApiKey: jest.fn(async () => {}), removeUser: jest.fn(async () => {}),
        };
        const privacy = new PrivacyService({ conversationRepository: conv, exchangeRepository: exch, exchangeTraceRepository: exchTraces,
            traceRepository, vaultRepository: { delete: async (id) => vault.delete(id) }, usageRepository: usage, accountService, adminRoles: ['dpo'], salt: 's' });

        await expect(privacy.eraseUser('ana', md('x'))).rejects.toMatchObject({ httpStatus: 403 });
        const r = await privacy.eraseUser('ana', md('x', ['dpo']));
        expect(r).toMatchObject({ conversationsDeleted: 1, exchangesDeleted: 1, tracesDeleted: 1, vaultsDeleted: 1, usageAnonymized: 1, apiKeysRevoked: 1, removedFromAccount: true });
        expect(r.username).toMatch(/^deleted:[0-9a-f]{16}$/);
        expect(await conv.list({ createdBy: 'ana' })).toEqual([]);
        expect(traces.size).toBe(0);
        expect(vault.size).toBe(0);
        const u1 = await usage.get('u1');
        expect(u1).toMatchObject({ username: r.username, content: null, costMicroUsd: 10 });
        expect((await usage.get('u2')).username).toBe('beto');
        expect(privacy.alias('ana')).toBe(r.username); // stable
    });
});
