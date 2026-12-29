// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AuthenticationAnyOfAdapter = require('./AuthenticationAnyOfAdapter');

function fakeAdapter(result) {
    return { authenticate: jest.fn(async () => result) };
}

describe('AuthenticationAnyOfAdapter', () => {
    test('throws when built with no adapters', () => {
        expect(() => new AuthenticationAnyOfAdapter([])).toThrow(/requires at least one adapter/);
    });

    test('succeeds on the first adapter that validates', async () => {
        const bearer = fakeAdapter({ valid: true, principal: { sub: 'alice', roles: ['admin'] } });
        const apiKey = fakeAdapter({ valid: true, principal: { sub: 'bob', roles: [] } });
        const adapter = new AuthenticationAnyOfAdapter([bearer, apiKey]);

        const result = await adapter.authenticate({ authorization: 'Bearer xyz' });

        expect(result).toEqual({ valid: true, principal: { sub: 'alice', roles: ['admin'] } });
        expect(bearer.authenticate).toHaveBeenCalledTimes(1);
        expect(apiKey.authenticate).not.toHaveBeenCalled();
    });

    test('falls through to the next adapter when the first rejects', async () => {
        const bearer = fakeAdapter({ valid: false, reason: 'Unauthorized: missing Bearer token' });
        const apiKey = fakeAdapter({ valid: true, principal: { sub: 'bob', roles: [] } });
        const adapter = new AuthenticationAnyOfAdapter([bearer, apiKey]);

        const result = await adapter.authenticate({ 'x-api-key': 'sk-bob' });

        expect(result).toEqual({ valid: true, principal: { sub: 'bob', roles: [] } });
        expect(bearer.authenticate).toHaveBeenCalledTimes(1);
        expect(apiKey.authenticate).toHaveBeenCalledTimes(1);
    });

    test('rejects with every adapter\'s reason aggregated when none validate', async () => {
        const bearer = fakeAdapter({ valid: false, reason: 'Unauthorized: missing Bearer token' });
        const apiKey = fakeAdapter({ valid: false, reason: 'Unauthorized: invalid API key' });
        const adapter = new AuthenticationAnyOfAdapter([bearer, apiKey]);

        const result = await adapter.authenticate({});

        expect(result).toEqual({
            valid: false,
            reason: 'Unauthorized: missing Bearer token; Unauthorized: invalid API key'
        });
    });

    test('does not mask an earlier adapter\'s real rejection reason behind a generic later one', async () => {
        // Regression: a caller presenting a Bearer JWT that a keycloak-basic
        // adapter can't even parse (wrong scheme) used to surface only
        // account-apikey's "missing API key" — hiding that a valid-looking
        // credential of a DIFFERENT kind was actually what got sent.
        const keycloakBasic = fakeAdapter({ valid: false, reason: 'Unauthorized: missing Basic credentials' });
        const apiKey = fakeAdapter({ valid: false, reason: 'Unauthorized: missing API key (header: x-api-key)' });
        const adapter = new AuthenticationAnyOfAdapter([keycloakBasic, apiKey]);

        const result = await adapter.authenticate({ authorization: 'Bearer some.jwt.token' });

        expect(result.reason).toContain('missing Basic credentials');
        expect(result.reason).toContain('missing API key');
    });
});
