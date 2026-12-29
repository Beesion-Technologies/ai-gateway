// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AzureOpenAiAdapter = require('./AzureOpenAiAdapter');
const LlmProvider = require('../../../application/core/LlmProvider');
const OpenAIAdapter = require('./OpenAIAdapter');

const cfg = {
    endpoint: 'https://res.openai.azure.com/',
    deployments: {
        'gpt-4o': { deployment: 'prod-gpt4o', capabilities: ['vision', 'tools', 'json_schema'], price: { input: 2.5, output: 10 } },
        whisper: { deployment: 'whisper-dep', type: 'audio' },
        tts: 'tts-dep',
    },
};

describe('AzureOpenAiAdapter', () => {
    test('models are published as AzureOpenAI/<name>, next to OpenAI\'s own gpt-4o', () => {
        const p = new LlmProvider();
        p.register(new OpenAIAdapter());
        p.register(new AzureOpenAiAdapter(cfg));
        expect(p.resolveModel('AzureOpenAI/gpt-4o')).toMatchObject({ adapterId: 'AzureOpenAI', providerModel: 'gpt-4o', type: 'chat' });
        expect(p.resolveModel('AzureOpenAI/whisper')).toMatchObject({ type: 'audio' });
        expect(p.resolveModel('gpt-4o')).toMatchObject({ adapterId: 'OpenAI' });
    });

    test('the deployment goes on the wire; Azure URL, api-version and api-key', async () => {
        const a = new AzureOpenAiAdapter(cfg);
        expect(a._buildParams({ llm: { model: 'gpt-4o' }, messages: [] }).model).toBe('prod-gpt4o');
        expect(() => a._model('gpt-5')).toThrow(/no deployment/);
        const fetchMock = jest.fn(async () => new Response(JSON.stringify({ id: 'x', choices: [{ message: { role: 'assistant', content: 'hola' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }));
        const client = a._client('az-key');
        client.fetch = fetchMock;
        const spy = jest.spyOn(a, '_client').mockReturnValue(client);
        const out = await a.send('az-key', { llm: { model: 'gpt-4o' }, messages: [{ role: 'user', content: 'hi' }] });
        expect(out.message).toBe('hola');
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe('https://res.openai.azure.com/openai/deployments/prod-gpt4o/chat/completions?api-version=2024-10-21');
        const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : init.headers;
        expect(headers['api-key']).toBe('az-key');
        spy.mockRestore();
    });

    test('config validation', () => {
        expect(() => new AzureOpenAiAdapter({ deployments: { a: 'b' } })).toThrow(/endpoint/);
        expect(() => new AzureOpenAiAdapter({ endpoint: 'https://x', deployments: {} })).toThrow(/deployment/);
        expect(() => new AzureOpenAiAdapter({ ...cfg, auth: 'entra' })).toThrow(/entra/);
    });
});
