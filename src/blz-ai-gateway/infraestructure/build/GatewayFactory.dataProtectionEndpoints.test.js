// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// security.dataProtectionEndpoints: a presidio filter's analyzerUrl may name an
// endpoint of the gateway instead of a URL, so one stored (immutable) version works
// in every environment that shares it — each gateway resolves the name itself.
jest.mock('axios', () => ({ post: jest.fn(async () => ({ data: [] })) }));
const axios = require('axios');
const GatewayFactory = require('./GatewayFactory');
const Helpers = require('@beesionllc/commons').Helpers;

const factory = (security = {}) => new GatewayFactory({
    config: { security: { apiKeyEncryptionSecret: 'x'.repeat(32), ...security } },
    helpers: Helpers,
});

const policy = (analyzerUrl) => ({
    enabled: true,
    mode: 'enforce',
    languages: { supported: ['pt'], default: 'pt' },
    filters: [
        { name: 'regex', type: 'regex' },
        { name: 'presidio-pt', type: 'presidio', languages: ['pt'], analyzerUrl, entities: ['PERSON'] },
    ],
    rules: { input: [{ entity: 'PERSON', action: 'MASK', threshold: 0.7 }] },
});

const analyzedUrl = async (runtime) => {
    axios.post.mockClear();
    await runtime.filterChain.run('A cliente Ana mora em Campinas.', { languages: ['pt'] });
    return axios.post.mock.calls[0]?.[0];
};

describe('GatewayFactory — security.dataProtectionEndpoints', () => {
    test('an endpoint name resolves to this gateway\'s URL for it', async () => {
        const local = factory({ dataProtectionEndpoints: { 'presidio-pt': 'http://PresidioPt:5003/analyze' } });
        const dev = factory({ dataProtectionEndpoints: { 'presidio-pt': 'http://bee-ai-presidio-pt.ai.svc.cluster.local/analyze' } });

        expect(await analyzedUrl(local.buildSecureDataRuntime(policy('presidio-pt')))).toBe('http://PresidioPt:5003/analyze');
        expect(await analyzedUrl(dev.buildSecureDataRuntime(policy('presidio-pt')))).toBe('http://bee-ai-presidio-pt.ai.svc.cluster.local/analyze');
    });

    test('a URL is used as-is, with or without endpoints configured', async () => {
        const url = 'http://localhost:5003/analyze';
        expect(await analyzedUrl(factory().buildSecureDataRuntime(policy(url)))).toBe(url);
        expect(await analyzedUrl(factory({ dataProtectionEndpoints: { 'presidio-pt': 'http://x/analyze' } }).buildSecureDataRuntime(policy(url)))).toBe(url);
    });

    test('a name this gateway does not define fails the build, naming the filter', () => {
        expect(() => factory({ dataProtectionEndpoints: { 'presidio-es': 'http://x/analyze' } }).buildSecureDataRuntime(policy('presidio-pt')))
            .toThrow(/filter "presidio-pt": analyzerUrl "presidio-pt" is neither a URL nor an endpoint in security.dataProtectionEndpoints/);
        expect(() => factory().buildSecureDataRuntime(policy('presidio-pt'))).toThrow(/security.dataProtectionEndpoints/);
    });
});
