// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AuthenticationAccountApiKeyAdapter = require('./AuthenticationAccountApiKeyAdapter');

const accountService = { resolveUserByApiKey: jest.fn(async (key) => (key === 'gw-key' ? { username: 'jdoe' } : null)) };

describe('AuthenticationAccountApiKeyAdapter', () => {
    test('reads the raw key from the configured header (default x-api-key)', async () => {
        const auth = new AuthenticationAccountApiKeyAdapter({ accountService });
        expect(await auth.authenticate({ 'X-Api-Key': 'gw-key' })).toEqual({ valid: true, principal: { sub: 'jdoe', roles: [], credentialId: expect.stringMatching(/^ak_[0-9a-f]{12}$/) } });
        expect((await auth.authenticate({})).valid).toBe(false);
    });

    test('header Authorization: accepts the key the way OpenAI clients send it (Bearer)', async () => {
        const auth = new AuthenticationAccountApiKeyAdapter({ header: 'Authorization', accountService });
        expect(await auth.authenticate({ authorization: 'Bearer gw-key' })).toMatchObject({ valid: true, principal: { sub: 'jdoe' } });
        expect(await auth.authenticate({ authorization: 'bearer   gw-key ' })).toMatchObject({ valid: true });
        expect(await auth.authenticate({ authorization: 'Bearer other' })).toEqual({ valid: false, reason: 'Unauthorized: invalid API key' });
    });
});
