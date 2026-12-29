// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// the provider side: the real adapters (and their real SDKs) talking to a
// local HTTP server that plays the provider / proxy — `baseUrl` per key, Azure OpenAI (chat,
// embeddings, auth entra) — and the card models of OpenAI and Gemini with their prices.
jest.mock('@azure/msal-node', () => {
    const acquire = jest.fn(async () => ({ accessToken: 'entra-token-1' }));
    return { ConfidentialClientApplication: jest.fn().mockImplementation((cfg) => ({ cfg, acquireTokenByClientCredential: acquire })), __acquire: acquire };
});
const http = require('http');
const OpenAIAdapter = require('./OpenAIAdapter');
const ClaudeAdapter = require('./ClaudeAdapter');
const GeminiAdapter = require('./GeminiAdapter');
const AzureOpenAiAdapter = require('./AzureOpenAiAdapter');
const LlmProvider = require('../../../application/core/LlmProvider');
const PriceCatalog = require('../../../application/core/finops/PriceCatalog');

/** A fake provider: records every request and answers by path. */
function fakeProvider(answer) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const json = body ? JSON.parse(body) : null;
            seen.push({ method: req.method, url: req.url, headers: req.headers, body: json });
            const out = answer(req.url, json);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(out));
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

const OPENAI_REPLY = { id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-4o', choices: [{ index: 0, message: { role: 'assistant', content: 'via proxy' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
const CLAUDE_REPLY = { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'via proxy' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } };
const GEMINI_REPLY = { candidates: [{ content: { role: 'model', parts: [{ text: 'via proxy' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } };
const EMBED_REPLY = { object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], model: 'e', usage: { prompt_tokens: 4, total_tokens: 4 } };

const ask = (model) => ({ llm: { model }, messages: [{ role: 'user', content: 'hola' }] });

describe('baseUrl por llave: the call goes out through the key\'s own endpoint', () => {
    let fake;
    beforeAll(async () => {
        fake = await fakeProvider((url) => {
            if (url.includes(':generateContent')) return GEMINI_REPLY;
            if (url.endsWith('/v1/messages')) return CLAUDE_REPLY;
            if (url.endsWith('/embeddings')) return EMBED_REPLY;
            return OPENAI_REPLY;
        });
    });
    afterAll(() => new Promise((r) => fake.server.close(r)));
    beforeEach(() => { fake.seen.length = 0; });

    test('baseUrl por llave: OpenAI chat and embeddings, with the key as bearer', async () => {
        const a = new OpenAIAdapter();
        const out = await a.send('sk-openai', ask('gpt-4o'), { baseUrl: `${fake.url}/proxy/v1` });
        expect(out.message).toBe('via proxy');
        expect(fake.seen[0]).toMatchObject({ method: 'POST', url: '/proxy/v1/chat/completions', body: { model: 'gpt-4o' } });
        expect(fake.seen[0].headers.authorization).toBe('Bearer sk-openai');
        const emb = await a.embed('sk-openai', { model: 'text-embedding-3-small', input: ['x'] }, { baseUrl: `${fake.url}/proxy/v1` });
        expect(emb.data[0].embedding).toEqual([0.1, 0.2]);
        expect(fake.seen[1].url).toBe('/proxy/v1/embeddings');
    });

    test('baseUrl por llave: Claude, with the key as x-api-key', async () => {
        const out = await new ClaudeAdapter().send('sk-ant', { ...ask('claude-sonnet-4-6'), llm: { model: 'claude-sonnet-4-6', maxTokens: 50 } }, { baseUrl: `${fake.url}/anthropic` });
        expect(out.message).toBe('via proxy');
        expect(fake.seen[0]).toMatchObject({ method: 'POST', url: '/anthropic/v1/messages', body: { model: 'claude-sonnet-4-6' } });
        expect(fake.seen[0].headers['x-api-key']).toBe('sk-ant');
    });

    test('baseUrl por llave: Gemini', async () => {
        const out = await new GeminiAdapter().send('g-key', ask('gemini-2.5-flash'), { baseUrl: `${fake.url}/google` });
        expect(out.message).toBe('via proxy');
        expect(fake.seen[0].url).toMatch(/^\/google\/v1(beta)?\/models\/gemini-2\.5-flash:generateContent/);
        expect(fake.seen[0].headers['x-goog-api-key']).toBe('g-key');
    });

    test('baseUrl por llave: without baseUrl nothing reaches the proxy', async () => {
        const a = new OpenAIAdapter();
        expect(a._client('sk').baseURL).toBe('https://api.openai.com/v1');
        expect(fake.seen).toHaveLength(0);
    });
});

describe('Azure OpenAI: chat, embeddings and auth entra against the deployments of the config', () => {
    let fake;
    const deployments = { 'gpt-4o': { deployment: 'prod-gpt4o' }, 'text-embedding-3-small': { deployment: 'emb-dep', type: 'embedding' } };
    beforeAll(async () => { fake = await fakeProvider((url) => (url.includes('/embeddings') ? EMBED_REPLY : OPENAI_REPLY)); });
    afterAll(() => new Promise((r) => fake.server.close(r)));
    beforeEach(() => { fake.seen.length = 0; });

    test('Azure OpenAI: chat and embeddings go to their deployment with the api-version, api-key auth', async () => {
        const a = new AzureOpenAiAdapter({ endpoint: fake.url, apiVersion: '2024-10-21', deployments });
        expect((await a.send('az-key', ask('AzureOpenAI/gpt-4o'))).message).toBe('via proxy');
        const emb = await a.embed('az-key', { model: 'text-embedding-3-small', input: ['hola'] });
        expect(emb).toMatchObject({ data: [{ index: 0, embedding: [0.1, 0.2] }], usage: { inputTokens: 4 } });
        expect(fake.seen.map(s => s.url)).toEqual([
            '/openai/deployments/prod-gpt4o/chat/completions?api-version=2024-10-21',
            '/openai/deployments/emb-dep/embeddings?api-version=2024-10-21',
        ]);
        expect(fake.seen.every(s => s.headers['api-key'] === 'az-key' && !s.headers.authorization)).toBe(true);
    });

    test('Azure OpenAI: auth entra — client credentials from the config, bearer token, never the api-key', async () => {
        const msal = require('@azure/msal-node');
        const a = new AzureOpenAiAdapter({ endpoint: fake.url, deployments, auth: 'entra', entra: { tenantId: 'tid', clientId: 'cid', clientSecret: 'sec' } });
        expect(msal.ConfidentialClientApplication).toHaveBeenCalledWith({ auth: { clientId: 'cid', authority: 'https://login.microsoftonline.com/tid', clientSecret: 'sec' } });
        await a.send('ignored-key', ask('gpt-4o'));
        await a.embed('ignored-key', { model: 'text-embedding-3-small', input: ['x'] });
        for (const s of fake.seen) {
            expect(s.headers.authorization).toBe('Bearer entra-token-1');
            expect(s.headers['api-key']).toBeUndefined();
        }
        expect(msal.__acquire).toHaveBeenCalledWith({ scopes: [expect.stringContaining('cognitiveservices.azure.com')] });
        expect(() => new AzureOpenAiAdapter({ endpoint: fake.url, deployments, auth: 'entra', entra: { tenantId: 'tid' } })).toThrow(/clientId/);
    });
});

describe('Cards nuevas: OpenAI and Gemini card models, listed and priced', () => {
    const provider = new LlmProvider();
    provider.register(new OpenAIAdapter());
    provider.register(new GeminiAdapter());
    const catalog = new PriceCatalog({ llmProvider: provider });

    const CHAT = {
        OpenAI: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-5', 'gpt-5-mini', 'o4-mini'],
        Gemini: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite'],
    };

    test('Cards nuevas: every model is listed (as /v1/models lists them) with its LLM and type', () => {
        const listed = provider.listAllModels();
        for (const [adapterId, ids] of Object.entries(CHAT)) {
            for (const id of ids) expect(listed).toContainEqual({ id, adapterId, type: 'chat' });
        }
        expect(listed).toContainEqual({ id: 'gemini-flash-latest', adapterId: 'Gemini', type: 'chat' });
        expect(listed).toContainEqual({ id: 'text-embedding-3-small', adapterId: 'OpenAI', type: 'embedding' });
        expect(provider.resolveModel('gpt-5')).toMatchObject({ adapterId: 'OpenAI' });
        expect(provider.resolveModel('gemini-2.5-pro')).toMatchObject({ adapterId: 'Gemini' });
    });

    test('Cards nuevas: chat models carry a price in effect; gemini-flash-latest has none (null, never 0)', () => {
        for (const [adapterId, ids] of Object.entries(CHAT)) {
            for (const id of ids) {
                const found = catalog.priceFor(adapterId, id);
                expect(found).toMatchObject({ source: 'card', model: id });
                expect(found.price.input).toBeGreaterThan(0);
                expect(found.price.output).toBeGreaterThan(found.price.input);
            }
        }
        expect(catalog.priceFor('OpenAI', 'text-embedding-3-small').price).toMatchObject({ input: 0.02, output: 0 });
        expect(catalog.priceFor('Gemini', 'gemini-flash-latest')).toBeNull();
    });
});
