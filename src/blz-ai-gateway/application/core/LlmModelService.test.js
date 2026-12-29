// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const LlmModelService = require('./LlmModelService');
const LlmProvider = require('./LlmProvider');
const MemoryLlmModelRepository = require('../../infraestructure/output/repository/llmModel/MemoryLlmModelRepository');

const ADMIN = { origin: { username: 'admin', roles: ['gateway-admin'] } };

function provider() {
    const p = new LlmProvider();
    p.register({ id: 'Claude', send: jest.fn(), card: { id: 'Claude', models: [{ id: 'claude-sonnet-4-6' }] } });
    p.register({ id: 'Groq', send: jest.fn(), card: { id: 'Groq', models: [{ id: 'llama-3.3-70b' }] } });
    p.register({ id: 'OpenRouter', send: jest.fn(), card: { id: 'OpenRouter', models: [] } });
    return p;
}

function fakeMessages() {
    const handlers = new Map();
    return {
        connect: jest.fn(async () => {}),
        subscribe: jest.fn(async (channel, handler) => { handlers.set(channel, handler); }),
        publish: jest.fn(async () => {}),
        deliver: (channel, message) => handlers.get(channel)(message),
    };
}

async function service(opts = {}) {
    const llmProvider = opts.llmProvider ?? provider();
    const repository = opts.repository ?? new MemoryLlmModelRepository();
    const svc = await new LlmModelService({ repository, llmProvider, adminRoles: ['gateway-admin'], ...opts }).init();
    return { svc, llmProvider, repository };
}

describe('LlmModelService', () => {
    test('init loads the stored models into the index', async () => {
        const repository = new MemoryLlmModelRepository();
        await repository.insert({ id: 'claude-new', adapterId: 'Claude' });
        const { llmProvider } = await service({ repository });

        expect(llmProvider.resolveModel('claude-new').adapterId).toBe('Claude');
    });

    test('init fails when the stored models cannot be read — no incomplete catalog', async () => {
        const repository = new MemoryLlmModelRepository();
        repository.list = async () => { throw new Error('redis down'); };
        await expect(service({ repository })).rejects.toThrow('redis down');
    });

    test('save adds a model, usable right away; changing it keeps one record', async () => {
        const { svc, llmProvider, repository } = await service();

        const record = await svc.save('Claude', 'claude-new', { name: 'New' }, ADMIN);
        expect(record).toMatchObject({ id: 'claude-new', adapterId: 'Claude', name: 'New', updatedBy: 'admin' });
        expect(llmProvider.resolveModel('claude-new').adapterId).toBe('Claude');

        await svc.save('Claude', 'claude-new', { name: 'Renamed' }, ADMIN);
        expect(await repository.list()).toEqual([expect.objectContaining({ id: 'claude-new', name: 'Renamed' })]);
    });

    test('a model of another LLM (card or stored) → 409 suggesting the prefix', async () => {
        const { svc } = await service();
        await svc.save('Claude', 'shared', {}, ADMIN);

        await expect(svc.save('OpenRouter', 'llama-3.3-70b', {}, ADMIN)).rejects.toMatchObject({
            httpStatus: 409, code: 'LLM_MODEL_DUPLICATED', message: expect.stringContaining('as "OpenRouter/llama-3.3-70b"'),
        });
        await expect(svc.save('OpenRouter', 'shared', {}, ADMIN)).rejects.toMatchObject({ httpStatus: 409, code: 'LLM_MODEL_DUPLICATED' });
        await expect(svc.save('OpenRouter', 'OpenRouter/llama-3.3-70b', {}, ADMIN)).resolves.toMatchObject({ adapterId: 'OpenRouter' });
    });

    test('another replica added the same model to another LLM in between → 409 (atomic insert)', async () => {
        const repository = new MemoryLlmModelRepository();
        const { svc } = await service({ repository });
        await repository.insert({ id: 'race', adapterId: 'Groq' }); // not yet in this replica's index

        await expect(svc.save('Claude', 'race', {}, ADMIN)).rejects.toMatchObject({ httpStatus: 409, code: 'LLM_MODEL_DUPLICATED' });
        expect(await repository.get('race')).toMatchObject({ adapterId: 'Groq' });
    });

    test('card models can be neither changed nor removed (409)', async () => {
        const { svc } = await service();
        await expect(svc.save('Claude', 'claude-sonnet-4-6', {}, ADMIN)).rejects.toMatchObject({ httpStatus: 409, code: 'LLM_MODEL_IN_CARD' });
        await expect(svc.delete('Claude', 'claude-sonnet-4-6', ADMIN)).rejects.toMatchObject({ httpStatus: 409, code: 'LLM_MODEL_IN_CARD' });
    });

    test('delete removes a stored model; unknown or of another LLM → 404', async () => {
        const { svc, llmProvider } = await service();
        await svc.save('Claude', 'claude-new', {}, ADMIN);

        await expect(svc.delete('Groq', 'claude-new', ADMIN)).rejects.toMatchObject({ httpStatus: 404 });
        await svc.delete('Claude', 'claude-new', ADMIN);
        expect(llmProvider.resolveModel('claude-new')).toBeNull();
        await expect(svc.delete('Claude', 'claude-new', ADMIN)).rejects.toMatchObject({ httpStatus: 404, code: 'LLM_MODEL_NOT_FOUND' });
    });

    test('unknown LLM → 404; invalid model → 400; without an admin role → 403', async () => {
        const { svc } = await service();
        await expect(svc.save('Ghost', 'x', {}, ADMIN)).rejects.toMatchObject({ httpStatus: 404, code: 'LLM_NOT_FOUND' });
        await expect(svc.save('Claude', ' x', {}, ADMIN)).rejects.toMatchObject({ httpStatus: 400 });
        await expect(svc.save('Claude', 'x', { default: 'yes' }, ADMIN)).rejects.toMatchObject({ httpStatus: 400 });
        await expect(svc.save('Claude', 'x', {}, { origin: { roles: ['user'] } })).rejects.toMatchObject({ httpStatus: 403, code: 'LLM_MODEL_FORBIDDEN' });
        await expect(svc.delete('Claude', 'x', { origin: { roles: [] } })).rejects.toMatchObject({ httpStatus: 403 });
    });

    test('other replicas: notified on every change, and reload on notification', async () => {
        const repository = new MemoryLlmModelRepository();
        const a = await service({ repository, messageProvider: fakeMessages() });
        const bMessages = fakeMessages();
        const b = await service({ repository, messageProvider: bMessages });

        await a.svc.save('Claude', 'claude-new', {}, ADMIN);
        expect(a.svc._messageProvider.publish).toHaveBeenCalledWith('gw:llm:models:changed', { modelId: 'claude-new' });
        expect(b.llmProvider.resolveModel('claude-new')).toBeNull();

        await bMessages.deliver('gw:llm:models:changed', { modelId: 'claude-new' });
        expect(b.llmProvider.resolveModel('claude-new').adapterId).toBe('Claude');
    });

    test('touch() reloads in the background once refreshMs passed; a failed reload keeps the last index', async () => {
        let now = 0;
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const repository = new MemoryLlmModelRepository();
        const { svc, llmProvider } = await service({ repository, refreshMs: 1000, now: () => now });
        await repository.insert({ id: 'claude-new', adapterId: 'Claude' });

        svc.touch();
        await svc._refreshing;
        expect(llmProvider.resolveModel('claude-new')).toBeNull(); // not stale yet

        now = 1000;
        svc.touch();
        await svc._refreshing;
        expect(llmProvider.resolveModel('claude-new').adapterId).toBe('Claude');

        now = 2000;
        repository.list = async () => { throw new Error('redis down'); };
        svc.touch();
        await svc._refreshing;
        expect(llmProvider.resolveModel('claude-new').adapterId).toBe('Claude');
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('redis down'));
        errSpy.mockRestore();
    });
});
