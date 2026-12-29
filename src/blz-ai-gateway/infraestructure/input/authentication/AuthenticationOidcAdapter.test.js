// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Generic OIDC: JWKS by discovery, iss/aud/exp/alg, roles claim.
const crypto = require('crypto');
const AuthenticationOidcAdapter = require('./AuthenticationOidcAdapter');
const AuthenticationResolver = require('../../build/AuthenticationResolver');

const ISSUER = 'https://login.acme.test/';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }; // no `use`: some IdPs omit it

function token(claims, { kid = 'k1', alg = 'RS256', key = privateKey } = {}) {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b64({ alg, kid, typ: 'JWT' });
    const body = b64({ iss: ISSUER, aud: 'api://gw', exp: Math.floor(Date.now() / 1000) + 300, sub: 'ana', ...claims });
    const sig = crypto.sign('SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
    return `${head}.${body}.${sig}`;
}

describe('AuthenticationOidcAdapter', () => {
    const realFetch = global.fetch;
    beforeEach(() => {
        global.fetch = jest.fn(async (url) => {
            if (url === 'https://login.acme.test/.well-known/openid-configuration') return { ok: true, json: async () => ({ issuer: ISSUER, jwks_uri: 'https://login.acme.test/jwks' }) };
            if (url === 'https://login.acme.test/jwks') return { ok: true, json: async () => ({ keys: [jwk] }) };
            return { ok: false, status: 404 };
        });
    });
    afterEach(() => { global.fetch = realFetch; });
    const auth = (t) => ({ authorization: `Bearer ${t}` });

    test('a valid token → principal with the roles of the configured claim', async () => {
        const a = new AuthenticationOidcAdapter({ issuer: ISSUER, audience: 'api://gw', rolesClaim: 'realm_access.roles' });
        const r = await a.authenticate(auth(token({ realm_access: { roles: ['ops', 'reader'] } })));
        expect(r).toMatchObject({ valid: true, principal: { sub: 'ana', roles: ['ops', 'reader'] } });
        const scopes = new AuthenticationOidcAdapter({ issuer: ISSUER, rolesClaim: 'scope' });
        expect((await scopes.authenticate(auth(token({ scope: 'gw.read gw.write' })))).principal.roles).toEqual(['gw.read', 'gw.write']);
    });

    test('wrong issuer, audience, expired, bad signature, unknown kid or a refused algorithm → invalid', async () => {
        const a = new AuthenticationOidcAdapter({ issuer: ISSUER, audience: 'api://gw', algorithms: ['RS256'] });
        const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
        for (const [t, why] of [
            [token({ iss: 'https://evil.test/' }), /issuer/],
            [token({ aud: 'api://other' }), /audience/],
            [token({ exp: 1 }), /expired/],
            [token({}, { key: other }), /signature/],
            [token({}, { kid: 'nope' }), /no public key/],
            [token({}, { alg: 'RS384' }), /not accepted/],
        ]) {
            const r = await a.authenticate(auth(t));
            expect(r.valid).toBe(false);
            expect(r.reason).toMatch(why);
        }
        expect((await a.authenticate({})).valid).toBe(false);
    });

    test('a discovery document of another issuer is refused; the resolver builds it from config', async () => {
        global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ issuer: 'https://evil.test/', jwks_uri: 'https://evil.test/jwks' }) }));
        const r = await new AuthenticationOidcAdapter({ issuer: ISSUER }).authenticate(auth(token({})));
        expect(r).toMatchObject({ valid: false, reason: expect.stringMatching(/discovery document is for issuer/) });
        expect(() => new AuthenticationOidcAdapter({})).toThrow(/issuer/);
        expect(AuthenticationResolver.build({ adapter: 'oidc', issuer: ISSUER, audience: 'api://gw' })).toBeInstanceOf(AuthenticationOidcAdapter);
        expect(() => AuthenticationResolver.build({ adapter: 'oidc' })).toThrow(/issuer/);
    });
});
