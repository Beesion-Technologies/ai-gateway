// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// what the console does over HTTP —
// If-Match on the admin config routes against a real RuntimeConfigStore — and the right to erasure
// with conversation memory in place.
const RuntimeConfigStore = require('./RuntimeConfigStore');
const { MemoryRuntimeConfigRepository } = require('../../../infraestructure/output/repository/runtime/RuntimeConfigRepositories');
const AiGatewayHttpAdapter = require('../../../infraestructure/input/aiGateway/AiGatewayHttpAdapter');
const PrivacyService = require('../privacy/PrivacyService');
const ConversationMemoryStage = require('../memory/ConversationMemoryStage');
const { MemoryConversationMemoryRepository } = require('../../../infraestructure/output/repository/memory/ConversationMemoryRepositories');
const MemoryConversationRepository = require('../../../infraestructure/output/repository/conversation/MemoryConversationRepository');
const MemoryExchangeRepository = require('../../../infraestructure/output/repository/exchange/MemoryExchangeRepository');

describe('runtime config over HTTP (If-Match)', () => {
    let adapter, base, store, applied, logSpy;
    beforeAll(async () => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        applied = [];
        const sections = {
            providerLimits: {
                fromConfig: { rules: [] },
                validate: (raw) => {
                    if (!Array.isArray(raw?.rules) || raw.rules.some(r => !r.adapter || !(Number.isInteger(r.rpm) && r.rpm > 0))) throw new Error('every rule needs an adapter and an rpm > 0');
                    return { rules: raw.rules };
                },
                apply: (v) => applied.push(v),
            },
        };
        store = new RuntimeConfigStore({ repository: new MemoryRuntimeConfigRepository(), sections, refreshMs: 0 });
        await store.init();
        // The facade's one-liners (AiGateway.runtimeConfig*), on the real store.
        const ai = {
            runtimeConfigGet: (s) => store.get(s),
            runtimeConfigSet: (s, v, md, opts) => store.set(s, v, md, opts),
            runtimeConfigDelete: (s, md, opts) => store.delete(s, md, opts),
            runtimeConfigHistory: (s) => store.history(s),
            runtimeConfigRollback: (s, v, md, opts) => store.rollback(s, v, md, opts),
        };
        adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false });
        await adapter.start();
        base = `http://127.0.0.1:${adapter._server.info.port}/admin/config/providerLimits`;
    });
    afterAll(async () => { await adapter.stop(); logSpy.mockRestore(); });

    const put = (value, headers = {}, qs = '') => fetch(`${base}${qs}`, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) });
    const rules = (rpm) => ({ rules: [{ adapter: 'OpenAI', rpm }] });

    test('Concurrencia: two PUTs with the same If-Match → the second gets 409 RUNTIME_CONFIG_CONFLICT and changes nothing', async () => {
        const v0 = (await (await fetch(base)).json()).version ?? 0;
        const first = await put(rules(100), { 'if-match': `"${v0}"` });
        expect(first.status).toBe(200);
        const v1 = (await first.json()).version;
        expect(v1).toBe(v0 + 1);

        const second = await put(rules(5), { 'if-match': `"${v0}"` }); // the other tab, still on v0
        expect(second.status).toBe(409);
        expect(await second.json()).toMatchObject({ code: 'RUNTIME_CONFIG_CONFLICT' });
        expect(applied.at(-1)).toEqual(rules(100));
        expect((await (await fetch(base)).json()).value).toEqual(rules(100));

        // retried on the new value: weak ETag form and ?expectedVersion= are accepted too
        expect((await put(rules(5), { 'if-match': `W/"${v1}"` })).status).toBe(200);
        expect((await put(rules(6), {}, `?expectedVersion=${v1 + 1}`)).status).toBe(200);
        expect((await put(rules(7), { 'if-match': '*' })).status).toBe(200); // * = no precondition
    });

    test('Concurrencia: an If-Match that is not a version → 400, nothing saved', async () => {
        const before = (await (await fetch(base)).json()).version;
        const res = await put(rules(9), { 'if-match': '"abc"' });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'INVALID_RUNTIME_CONFIG' });
        expect((await (await fetch(base)).json()).version).toBe(before);
    });

    test('Valor inválido: a malformed rule → 400 and nothing is saved or applied', async () => {
        const before = await (await fetch(base)).json();
        const appliedBefore = applied.length;
        const res = await put({ rules: [{ adapter: 'OpenAI', rpm: -1 }] });
        expect(res.status).toBe(400);
        expect(await (await fetch(base)).json()).toMatchObject({ version: before.version, value: before.value });
        expect(applied).toHaveLength(appliedBefore);
    });

    test('Historial y rollback: the requested version comes back as a new version', async () => {
        const history = await (await fetch(`${base}/history`)).json();
        const target = history.find(h => h.value?.rules?.[0]?.rpm === 100);
        expect(target).toBeDefined();
        const current = (await (await fetch(base)).json()).version;
        const res = await fetch(`${base}/rollback`, { method: 'POST', headers: { 'content-type': 'application/json', 'if-match': `"${current}"` }, body: JSON.stringify({ version: target.version }) });
        expect(res.status).toBe(200);
        const back = await (await fetch(base)).json();
        expect(back).toMatchObject({ value: rules(100), version: current + 1 });
        expect(applied.at(-1)).toEqual(rules(100));
        // a stale rollback is refused like a stale PUT
        const stale = await fetch(`${base}/rollback`, { method: 'POST', headers: { 'content-type': 'application/json', 'if-match': `"${current}"` }, body: JSON.stringify({ version: target.version }) });
        expect(stale.status).toBe(409);
    });
});

describe('Derecho al olvido with conversation memory', () => {
    test('erases the user\'s stored conversations and their Secure Data vaults; other users keep theirs', async () => {
        const memory = new ConversationMemoryStage({ repository: new MemoryConversationMemoryRepository() });
        const vault = new Map();
        const vaultRepository = { delete: async (id) => vault.delete(id) };
        const turn = async (username, sessionId, text) => {
            const ctx = { request: { messages: [{ role: 'user', content: text }], memory: { sessionId } }, username, response: null };
            await memory.before(ctx);
            vault.set(ctx.vaultScope, 'ciphertext');
            ctx.response = { message: 'ok' };
            await memory.after(ctx);
        };
        await turn('ana', 's1', 'mi DNI es 30111222');
        await turn('ana', 's2', 'hola');
        await turn('beto', 's1', 'hola');

        const privacy = new PrivacyService({
            conversationRepository: new MemoryConversationRepository(), exchangeRepository: new MemoryExchangeRepository(),
            vaultRepository, conversationMemory: memory, adminRoles: ['dpo'], salt: 's',
        });
        await expect(privacy.eraseUser('ana', { origin: { username: 'x', roles: [] } })).rejects.toMatchObject({ httpStatus: 403 });
        const r = await privacy.eraseUser('ana', { origin: { username: 'x', roles: ['dpo'] } });

        expect(r).toMatchObject({ memoryMessagesDeleted: 4, vaultsDeleted: 2 });
        expect(JSON.stringify(r)).not.toContain('ana');
        expect(await memory.sessions('ana')).toEqual([]);
        expect(await memory.sessions('beto')).toEqual([expect.objectContaining({ sessionId: 's1' })]);
        expect(vault.size).toBe(1); // only beto's session vault is left
        // a new turn of ana's old session starts empty
        const ctx = { request: { messages: [{ role: 'user', content: 'sigo?' }], memory: { sessionId: 's1' } }, username: 'ana', response: null };
        await memory.before(ctx);
        expect(ctx.request.messages).toEqual([{ role: 'user', content: 'sigo?' }]);
    });
});
