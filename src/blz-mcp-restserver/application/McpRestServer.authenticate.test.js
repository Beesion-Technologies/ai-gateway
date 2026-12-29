// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const McpRestServer = require('./McpRestServer');

// Scoped to the authenticate() delegation added alongside McpRestServerFactory's
// `authentication` config support — not full McpRestServer coverage.
describe('McpRestServer.authenticate', () => {
    function server(authenticationService) {
        return new McpRestServer({ authenticationService });
    }

    test('resolves { valid: true } (open access) when no AuthenticationService is configured', async () => {
        await expect(server(null).authenticate({})).resolves.toEqual({ valid: true });
    });

    test('delegates to the configured AuthenticationService and returns its result verbatim', async () => {
        const authenticationService = { authenticate: jest.fn(async () => ({ valid: true, principal: { sub: 'svc' } })) };

        const result = await server(authenticationService).authenticate({ 'x-api-key': 'k' });

        expect(authenticationService.authenticate).toHaveBeenCalledWith({ 'x-api-key': 'k' });
        expect(result).toEqual({ valid: true, principal: { sub: 'svc' } });
    });

    test('propagates a rejected auth result unchanged', async () => {
        const authenticationService = { authenticate: jest.fn(async () => ({ valid: false, reason: 'nope' })) };

        await expect(server(authenticationService).authenticate({})).resolves.toEqual({ valid: false, reason: 'nope' });
    });
});
