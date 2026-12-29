// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ConversationMemoryStage = require('./ConversationMemoryStage');
const ConversationWindow = require('./ConversationWindow');
const { MemoryConversationMemoryRepository } = require('../../../infraestructure/output/repository/memory/ConversationMemoryRepositories');
const AesCipher = require('../../helper/AesCipher');
const LlmCallPipeline = require('../llm/LlmCallPipeline');

const call = (tc) => ({ role: 'assistant', content: null, tool_calls: tc.map(id => ({ id, type: 'function', function: { name: 'f', arguments: '{}' } })) });
const reply = (id) => ({ role: 'tool', tool_call_id: id, content: 'ok' });

describe('ConversationWindow.sanitize', () => {
    test('drops unpaired tool calls/results and a leading tool message', () => {
        const msgs = [reply('x'), { role: 'user', content: 'a' }, call(['1', '2']), reply('1'), reply('2'), call(['3']), { role: 'user', content: 'b' }];
        expect(ConversationWindow.sanitize(msgs)).toEqual([{ role: 'user', content: 'a' }, call(['1', '2']), reply('1'), reply('2'), { role: 'user', content: 'b' }]);
    });
    test('join keeps a trailing call answered by the new turn, and only that one', () => {
        const fresh = [reply('3')];
        expect(ConversationWindow.join([{ role: 'user', content: 'a' }, call(['3'])], fresh)).toEqual([{ role: 'user', content: 'a' }, call(['3']), reply('3')]);
        expect(ConversationWindow.join([call(['3']), { role: 'user', content: 'b' }], fresh)).toEqual([{ role: 'user', content: 'b' }, reply('3')]);
        expect(ConversationWindow.join([call(['3', '4']), reply('4')], fresh)).toEqual([call(['3', '4']), reply('4'), reply('3')]);
        expect(ConversationWindow.join([call(['3', '5'])], fresh)).toEqual([reply('3')]);
    });
    test('keeps the text of an assistant whose calls were not answered', () => {
        expect(ConversationWindow.sanitize([{ role: 'assistant', content: 'checking', tool_calls: call(['9']).tool_calls }])).toEqual([{ role: 'assistant', content: 'checking' }]);
    });
});

function ctxFor(request, username = 'ana') {
    return { request, username, response: null };
}

describe('ConversationMemoryStage', () => {
    test('prepends the last topK messages after the system prompt and stores the new turn, encrypted', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo, cipher: new AesCipher('s'), now: (() => { let t = 1000; return () => t++; })() });

        for (const q of ['q1', 'q2', 'q3']) {
            const ctx = ctxFor({ messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: q }], memory: { sessionId: 'c-1', topK: 2 } });
            await stage.before(ctx);
            expect(ctx.request.memory).toBeUndefined();
            ctx.response = { message: `a-${q}` };
            await stage.after(ctx);
            if (q === 'q3') {
                // last 2 stored messages (q2 + its answer), chronological, between system and the new one
                expect(ctx.request.messages).toEqual([
                    { role: 'system', content: 'sys' }, { role: 'user', content: 'q2' }, { role: 'assistant', content: 'a-q2' }, { role: 'user', content: 'q3' },
                ]);
                expect(ctx.sessionId).toBe('c-1');
                expect(ctx.vaultScope).toMatch(/^session:/);
            }
        }
        const stored = await repo.last('ana|c-1', 10);
        expect(stored).toHaveLength(6);
        expect(stored[0].message.enc).toMatch(/^v2:/);
        expect(stored.every(e => e.message.json === undefined)).toBe(true); // no plaintext copy
        expect(JSON.parse(new AesCipher('s').decrypt(stored[0].message.enc))).toEqual({ role: 'user', content: 'q1' });
    });

    test('sessions are per user; another user with the same id sees nothing', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo });
        const a = ctxFor({ messages: [{ role: 'user', content: 'secret' }], memory: { sessionId: 's' } }, 'ana');
        await stage.before(a); a.response = { message: 'r' }; await stage.after(a);
        const b = ctxFor({ messages: [{ role: 'user', content: 'hi' }], memory: { sessionId: 's' } }, 'bob');
        await stage.before(b);
        expect(b.request.messages).toEqual([{ role: 'user', content: 'hi' }]);
        expect(await stage.sessions('ana')).toEqual([expect.objectContaining({ sessionId: 's', messages: 2 })]);
        expect(await stage.eraseUser('ana')).toEqual({ messages: 2, vaults: 0 });
    });

    test('stores tool calls and validates the extension', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo });
        const ctx = ctxFor({ messages: [{ role: 'user', content: 'x' }], memory: { sessionId: 's' } });
        await stage.before(ctx);
        ctx.response = { message: null, toolCalls: [{ id: 't1', name: 'crm__get', input: { id: 1 } }] };
        await stage.after(ctx);
        const last = (await repo.last('ana|s', 1))[0];
        expect(JSON.parse(last.message.json)).toEqual({ role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'crm__get', arguments: '{"id":1}' } }] });
        // unanswered tool call is not replayed on the next turn
        const next = ctxFor({ messages: [{ role: 'user', content: 'y' }], memory: { sessionId: 's' } });
        await stage.before(next);
        expect(next.request.messages).toEqual([{ role: 'user', content: 'x' }, { role: 'user', content: 'y' }]);

        // agent loop: the next turn sends only the tool result → the stored call is kept, paired
        const loop = ctxFor({ messages: [{ role: 'tool', tool_call_id: 't1', content: '{"name":"Ana"}' }], memory: { sessionId: 's' } });
        await stage.before(loop);
        expect(loop.request.messages).toEqual([
            { role: 'user', content: 'x' },
            { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'crm__get', arguments: '{"id":1}' } }] },
            { role: 'tool', tool_call_id: 't1', content: '{"name":"Ana"}' },
        ]);
        loop.response = { message: 'Ana' };
        await stage.after(loop);
        // and the pair stays together in later turns
        const after = ctxFor({ messages: [{ role: 'user', content: 'z' }], memory: { sessionId: 's' } });
        await stage.before(after);
        expect(after.request.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);

        await expect(stage.before(ctxFor({ messages: [], memory: { sessionId: 'bad id!' } }))).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_MEMORY' });
        await expect(stage.before(ctxFor({ messages: [], memory: { sessionId: 'ok', topK: -1 } }))).rejects.toMatchObject({ code: 'INVALID_MEMORY' });
    });

    test('store: false reads the history but does not save the turn', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo });
        const first = ctxFor({ messages: [{ role: 'user', content: 'q1' }], memory: { sessionId: 's' } });
        await stage.before(first); first.response = { message: 'a1' }; await stage.after(first);
        const audit = ctxFor({ messages: [{ role: 'user', content: 'evaluate' }], memory: { sessionId: 's', store: false } });
        await stage.before(audit);
        expect(audit.request.messages.map(m => m.content)).toEqual(['q1', 'a1', 'evaluate']);
        audit.response = { message: 'score 8' }; await stage.after(audit);
        expect(await repo.last('ana|s', 10)).toHaveLength(2);
        await expect(stage.before(ctxFor({ messages: [], memory: { sessionId: 's', store: 'no' } }))).rejects.toMatchObject({ code: 'INVALID_MEMORY' });
    });

    test('store down: open goes on without history, closed → 503', async () => {
        const repo = { last: jest.fn(async () => { throw new Error('down'); }), append: jest.fn(async () => { throw new Error('down'); }) };
        const open = new ConversationMemoryStage({ repository: repo });
        const ctx = ctxFor({ messages: [{ role: 'user', content: 'x' }], memory: { sessionId: 's' } });
        await open.before(ctx);
        ctx.response = { message: 'r' };
        await expect(open.after(ctx)).resolves.toBeUndefined();
        const closed = new ConversationMemoryStage({ repository: repo, failMode: 'closed' });
        await expect(closed.before(ctxFor({ messages: [], memory: { sessionId: 's' } }))).rejects.toMatchObject({ httpStatus: 503, code: 'MEMORY_UNAVAILABLE' });
    });

    test('system messages are never stored, wherever they are ([...delta, system])', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo });
        const sys = { role: 'system', content: 'sys' };
        const turn = async (messages, response) => {
            const ctx = ctxFor({ messages, memory: { sessionId: 'react' } });
            await stage.before(ctx);
            ctx.response = response;
            await stage.after(ctx);
            return ctx.request.messages;
        };
        await turn([sys, { role: 'user', content: 'q' }], { message: null, toolCalls: [{ id: 't1', name: 'f', input: {} }] });
        await turn([call(['t1']), reply('t1'), sys], { message: 'done' });
        const stored = (await repo.last('ana|react', 50)).map(e => JSON.parse(e.message.json));
        expect(stored.map(m => m.role)).toEqual(['user', 'assistant', 'assistant', 'tool', 'assistant']);

        // third turn: one system only, where the client put it (at the end)
        const sent = await turn([{ role: 'user', content: 'next' }, sys], { message: 'ok' });
        expect(sent.filter(m => m.role === 'system')).toHaveLength(1);
        expect(sent.at(-1)).toEqual(sys);
        expect(sent.at(-2)).toEqual({ role: 'user', content: 'next' });

        // a system in the middle of the new turn stays in its place too
        const mid = await turn([{ role: 'user', content: 'a' }, sys, { role: 'user', content: 'b' }], { message: 'ok' });
        expect(mid.slice(-3)).toEqual([{ role: 'user', content: 'a' }, sys, { role: 'user', content: 'b' }]);
        expect(mid.filter(m => m.role === 'system')).toHaveLength(1);
    });

    test('a system message already in the store (saved before the fix) is not sent back', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo });
        const old = [{ role: 'user', content: 'q1' }, { role: 'system', content: 'old sys' }, { role: 'assistant', content: 'a1' }];
        await repo.append(old.map((m, i) => ({ key: 'ana|s', sessionId: 's', parentSessionId: null, username: 'ana', seq: i + 1, createdAt: new Date(i + 1).toISOString(), role: m.role, message: { json: JSON.stringify(m) } })));
        const ctx = ctxFor({ messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'q2' }], memory: { sessionId: 's' } });
        await stage.before(ctx);
        expect(ctx.request.messages).toEqual([{ role: 'system', content: 'sys' }, { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'q2' }]);
    });

    test('ReAct loop of several tool steps: every request is valid (no unpaired tool message)', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo });
        const sys = { role: 'system', content: 'sys' };
        const valid = (messages) => {
            const asked = new Set();
            for (const m of messages) {
                if (m.role === 'assistant') for (const tc of m.tool_calls ?? []) asked.add(tc.id);
                if (m.role === 'tool') { if (!asked.has(m.tool_call_id)) return false; asked.delete(m.tool_call_id); }
            }
            return asked.size === 0;
        };
        let messages = [sys, { role: 'user', content: 'plan' }];
        for (let step = 1; step <= 4; step++) {
            const ctx = ctxFor({ messages, memory: { sessionId: 'loop', topK: 6 } });
            await stage.before(ctx);
            expect(valid(ctx.request.messages)).toBe(true);
            expect(ctx.request.messages.filter(m => m.role === 'system')).toHaveLength(1);
            const id = `t${step}`;
            ctx.response = step < 4 ? { message: null, toolCalls: [{ id, name: 'f', input: { step } }] } : { message: 'final' };
            await stage.after(ctx);
            // the client sends the call it got, its result and the system prompt at the end
            messages = [ConversationWindow.assistantMessage(ctx.response), reply(id), sys];
        }
    });

    test('window: the last topK messages, in chronological order', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const stage = new ConversationMemoryStage({ repository: repo, now: (() => { let t = 1000; return () => t++; })() });
        for (let i = 1; i <= 25; i++) {
            const ctx = ctxFor({ messages: [{ role: 'user', content: `q${i}` }], memory: { sessionId: 'w', topK: 0 } });
            await stage.before(ctx); ctx.response = { message: `a${i}` }; await stage.after(ctx);
        }
        const ctx = ctxFor({ messages: [{ role: 'user', content: 'q26' }], memory: { sessionId: 'w', topK: 20 } });
        await stage.before(ctx);
        const expected = [];
        for (let i = 16; i <= 25; i++) expected.push(`q${i}`, `a${i}`);
        expect(ctx.request.messages.map(m => m.content)).toEqual([...expected, 'q26']);
    });

    test('through LlmCallPipeline: the provider receives the history and the vault is scoped to the session', async () => {
        const repo = new MemoryConversationMemoryRepository();
        const sent = [];
        const llmProvider = { send: jest.fn(async (req) => { sent.push(req.messages); return { message: `echo ${req.messages.length}`, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }; }) };
        const guard = { protect: jest.fn(async (req) => ({ request: req, redactedRequest: req, session: null })), restore: jest.fn(async (r) => ({ response: r, redactedResponse: r })) };
        const pipeline = new LlmCallPipeline({ llmProvider, apiKeyRepository: { getApiKeyEntry: async () => ({ apiKey: 'k', keyId: 'default', keyRef: 'r' }), getApiKey: async () => 'k' }, secureDataGuard: guard });
        pipeline.addStage(new ConversationMemoryStage({ repository: repo }));
        const req = (q) => ({ llm: { id: 'X', model: 'm' }, messages: [{ role: 'user', content: q }], memory: { sessionId: 'conv' } });
        await pipeline.execute(req('one'), { origin: { username: 'ana' } });
        const second = await pipeline.execute(req('two'), { origin: { username: 'ana' } });
        expect(sent[1].map(m => m.content)).toEqual(['one', 'echo 1', 'two']);
        expect(guard.protect.mock.calls[1][1].taskId).toMatch(/^session:/);
        expect(second.context.sessionId).toBe('conv');
    });
});
