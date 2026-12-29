// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// baseUrl per provider key.
const TenantService = require('./TenantService');
const KeySelector = require('./routing/KeySelector');
const { validateBaseUrl } = require('../helper/BaseUrl');
const ApiKeyRepository = require('../../infraestructure/output/repository/apikey/ApiKeyRepository');
const LlmProvider = require('./LlmProvider');
const OpenAIAdapter = require('../../infraestructure/output/llm/OpenAIAdapter');

const cipher = { encrypt: async (v) => `enc(${v})`, decrypt: async (v) => v.replace(/^enc\((.*)\)$/, '$1') };

describe('baseUrl of a provider key', () => {
    test('validation: https only (http for localhost), no credentials/query', () => {
        expect(validateBaseUrl('https://proxy.acme.com/openai/v1/')).toBe('https://proxy.acme.com/openai/v1');
        expect(validateBaseUrl('http://localhost:8080/v1')).toBe('http://localhost:8080/v1');
        for (const bad of ['http://proxy.acme.com', 'https://u:p@x.com', 'https://x.com/?k=1', 'nope', 5]) expect(() => validateBaseUrl(bad)).toThrow(expect.objectContaining({ httpStatus: 400 }));
        expect(validateBaseUrl(null)).toBeNull();
    });

    test('Tenant keys keep it (default and extra keys), list it, and hand it to the call', async () => {
        let stored = { apiKey: 'enc(sk-default)', status: 'enabled' };
        const repo = { getLlm: async () => structuredClone(stored), setLlm: async (_t, _a, e) => { stored = structuredClone(e); }, get: async () => ({ id: 't1', llms: { OpenAI: stored } }) };
        const service = new TenantService(repo, cipher);
        await service.setLlmKeyBaseUrl('t1', 'OpenAI', 'default', 'https://eu.proxy.acme.com/v1');
        const { keyId } = await service.addLlmKey('t1', 'OpenAI', 'sk-extra', { baseUrl: 'https://us.proxy.acme.com/v1' });
        const keys = await service.getLlmKeys('t1', 'OpenAI');
        expect(keys.map(k => [k.keyId, k.baseUrl])).toEqual([['default', 'https://eu.proxy.acme.com/v1'], [keyId, 'https://us.proxy.acme.com/v1']]);
        await service.setLlmKeyBaseUrl('t1', 'OpenAI', keyId, null);
        expect((await service.getLlmKeys('t1', 'OpenAI'))[1].baseUrl).toBeUndefined();
        await expect(service.setLlmKeyBaseUrl('t1', 'OpenAI', 'nope', 'https://x.com')).rejects.toMatchObject({ httpStatus: 404 });
        expect(new KeySelector({ random: () => 0 }).pick([{ keyId: 'a', apiKey: 'k', baseUrl: 'https://x.com' }])).toMatchObject({ baseUrl: 'https://x.com' });
    });

    test('flat aiCredentials too; LlmProvider passes it to the adapter, which points its SDK there', async () => {
        const flat = new ApiKeyRepository();
        flat.addApiKey('OpenAI', 'sk-1', { baseUrl: 'https://proxy.acme.com/v1' });
        expect((await flat.getApiKeyEntry('u', 'OpenAI')).baseUrl).toBe('https://proxy.acme.com/v1');

        const adapter = new OpenAIAdapter();
        expect(adapter._client('sk', 'https://proxy.acme.com/v1').baseURL).toBe('https://proxy.acme.com/v1');
        expect(adapter._client('sk').baseURL).toBe('https://api.openai.com/v1');

        const seen = [];
        const p = new LlmProvider();
        p.register({ id: 'X', card: { id: 'X', models: [{ id: 'm' }] }, send: async (k, r, opts) => { seen.push(opts.baseUrl); return { message: 'ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, total: 2 }, latency: 1 }; } });
        await p.send({ llm: { id: 'X', model: 'm' }, messages: [{ role: 'user', content: 'hi' }] }, 'k', { baseUrl: 'https://proxy.acme.com/v1' });
        await p.send({ llm: { id: 'X', model: 'm' }, messages: [{ role: 'user', content: 'hi' }] }, 'k');
        expect(seen).toEqual(['https://proxy.acme.com/v1', undefined]);
    });

    test('security.llmBaseUrlAllowedHosts: only those hosts; stored keys of a refused host are not used', async () => {
        const { normalizeAllowedHosts } = require('../helper/BaseUrl');
        const allowedHosts = normalizeAllowedHosts(['proxy.acme.com', '*.llm.acme.com']);
        expect(validateBaseUrl('https://proxy.acme.com/v1', { allowedHosts })).toBe('https://proxy.acme.com/v1');
        expect(validateBaseUrl('https://eu.llm.acme.com', { allowedHosts })).toBe('https://eu.llm.acme.com');
        for (const bad of ['https://llm.acme.com', 'https://evil.com', 'https://proxy.acme.com.evil.com']) {
            expect(() => validateBaseUrl(bad, { allowedHosts })).toThrow(expect.objectContaining({ httpStatus: 403, code: 'LLM_BASE_URL_NOT_ALLOWED' }));
        }
        expect(() => normalizeAllowedHosts(['https://x.com'])).toThrow(/host names/);
        expect(() => normalizeAllowedHosts('x.com')).toThrow();

        let stored = { apiKey: 'enc(sk-a)', status: 'enabled', baseUrl: 'https://old-proxy.com/v1', keys: [{ id: 'k2', apiKey: 'enc(sk-b)', status: 'enabled', weight: 1 }] };
        const repo = { getLlm: async () => structuredClone(stored), setLlm: async (_t, _a, e) => { stored = structuredClone(e); } };
        const service = new TenantService(repo, cipher, { baseUrlAllowedHosts: allowedHosts });
        expect((await service.getLlmKeys('t1', 'OpenAI')).map(k => k.keyId)).toEqual(['k2']);
        await expect(service.setLlmKeyBaseUrl('t1', 'OpenAI', 'k2', 'https://evil.com')).rejects.toMatchObject({ httpStatus: 403 });
        await expect(service.addLlmKey('t1', 'OpenAI', 'sk-c', { baseUrl: 'https://evil.com' })).rejects.toMatchObject({ httpStatus: 403 });
    });
});
