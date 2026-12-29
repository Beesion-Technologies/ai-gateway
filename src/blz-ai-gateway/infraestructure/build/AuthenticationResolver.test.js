// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AuthenticationResolver = require('./AuthenticationResolver');

describe('AuthenticationResolver', () => {
    test('returns null for adapter: "none"', () => {
        expect(AuthenticationResolver.build({ adapter: 'none' })).toBeNull();
    });

    test('returns null when no config is given at all (defaults to none)', () => {
        expect(AuthenticationResolver.build()).toBeNull();
        expect(AuthenticationResolver.build({})).toBeNull();
    });

    test('adapter is case-insensitive', () => {
        const auth = AuthenticationResolver.build({ adapter: 'LOCAL', type: 'apikey', header: 'X-Api-Key', value: 'secret' });
        expect(auth).not.toBeNull();
    });

    describe('local / apikey — the shared-secret mechanism used to protect self-hosted adapters', () => {
        test('builds a working AuthenticationLocalAdapter that validates the configured header/value', async () => {
            const auth = AuthenticationResolver.build({
                adapter: 'local', type: 'apikey', header: 'X-Api-Key', value: 'secret'
            });

            await expect(auth.authenticate({})).resolves.toMatchObject({ valid: false });
            await expect(auth.authenticate({ 'x-api-key': 'wrong' })).resolves.toMatchObject({ valid: false });
            await expect(auth.authenticate({ 'x-api-key': 'secret' })).resolves.toMatchObject({ valid: true });
        });

        test('"local" without a "type" throws a descriptive error', () => {
            expect(() => AuthenticationResolver.build({ adapter: 'local' }))
                .toThrow('"authentication.local" requires: type');
        });
    });

    describe('other adapters — construction only (no network calls at build time)', () => {
        test('"keycloak" without host/realm throws', () => {
            expect(() => AuthenticationResolver.build({ adapter: 'keycloak' }))
                .toThrow('"authentication.keycloak" requires: host, realm');
        });

        test('"keycloak" with required fields builds without throwing', () => {
            expect(() => AuthenticationResolver.build({ adapter: 'keycloak', host: 'https://kc.local', realm: 'my-realm' }))
                .not.toThrow();
        });

        test('"keycloak-basic" without clientId/clientSecret throws', () => {
            expect(() => AuthenticationResolver.build({ adapter: 'keycloak-basic', host: 'h', realm: 'r' }))
                .toThrow('"authentication.keycloak-basic" requires: clientId, clientSecret');
        });

        test('"azure-entra-id" without tenantId throws', () => {
            expect(() => AuthenticationResolver.build({ adapter: 'azure-entra-id' }))
                .toThrow('"authentication.azure-entra-id" requires: tenantId');
        });

        test('"mock" always resolves valid with the configured principal', async () => {
            const auth = AuthenticationResolver.build({ adapter: 'mock', sub: 'test-user', roles: ['admin'] });
            await expect(auth.authenticate({})).resolves.toMatchObject({ valid: true });
        });
    });

    test('unknown adapter throws listing the available adapters', () => {
        expect(() => AuthenticationResolver.build({ adapter: 'bogus' }))
            .toThrow('Unknown authentication adapter "bogus". Available: none, local, keycloak, keycloak-basic, azure-entra-id, oidc, mock');
    });
});
