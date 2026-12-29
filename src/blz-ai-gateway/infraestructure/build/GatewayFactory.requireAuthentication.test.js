// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const GatewayFactory = require('./GatewayFactory');
const Helpers = require('@blazedpath/commons').Helpers;

describe('open transports', () => {
    test('warn by default, fail with security.requireAuthentication', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        expect(new GatewayFactory({ config: { transports: { http: { port: 1 } } }, helpers: Helpers })._transportAuthentication('http')).toBeNull();
        const strict = new GatewayFactory({ config: { security: { requireAuthentication: true }, transports: { http: { port: 1 } } }, helpers: Helpers });
        expect(() => strict._transportAuthentication('http')).toThrow(/requireAuthentication/);
        const ok = new GatewayFactory({ config: { security: { requireAuthentication: true }, authentication: { adapter: 'local', type: 'apikey', header: 'X-Api-Key', value: 'k' } }, helpers: Helpers });
        expect(ok._transportAuthentication('http')).not.toBeNull();
        warn.mockRestore();
    });
});
