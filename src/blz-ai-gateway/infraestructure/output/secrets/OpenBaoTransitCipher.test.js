// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const os = require('os');
const path = require('path');
const OpenBaoTransitCipher = require('./OpenBaoTransitCipher');
const LayeredCipher = require('../../../application/helper/LayeredCipher');

/** Fake transit: "encrypts" by base64-wrapping with a vault prefix; knows one valid token. */
function fakeBao({ validTokens = ['t1'], leaseSeconds = 3600 } = {}) {
    const calls = [];
    return {
        calls,
        post: async (url, body, opts = {}) => {
            calls.push({ url, body, headers: opts.headers });
            if (url.endsWith('/auth/kubernetes/login')) return { data: { auth: { client_token: 'k8s-token', lease_duration: leaseSeconds } } };
            if (!validTokens.includes(opts.headers?.['X-Vault-Token'])) throw Object.assign(new Error('denied'), { response: { status: 403 } });
            if (url.includes('/encrypt/')) return { data: { data: { ciphertext: `vault:v1:${body.plaintext}` } } };
            return { data: { data: { plaintext: body.ciphertext.replace('vault:v1:', '') } } };
        },
    };
}

describe('OpenBaoTransitCipher', () => {
    test('encrypt/decrypt through transit with a token (base64 on the wire, vault ciphertexts)', async () => {
        const http = fakeBao();
        const c = new OpenBaoTransitCipher({ url: 'http://bao:8200/', token: 't1', key: 'gw', namespace: 'team' }, { http });
        const ct = await c.encrypt('sk-ant-ñ');
        expect(OpenBaoTransitCipher.isCiphertext(ct)).toBe(true);
        expect(await c.decrypt(ct)).toBe('sk-ant-ñ');
        expect(http.calls[0]).toMatchObject({ url: 'http://bao:8200/v1/transit/encrypt/gw', headers: { 'X-Vault-Token': 't1', 'X-Vault-Namespace': 'team' } });
        expect(http.calls[0].body.plaintext).toBe(Buffer.from('sk-ant-ñ').toString('base64'));
    });

    test('kubernetes auth: logs in with the service account JWT, renews before the lease ends and after a 403', async () => {
        const jwtPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bao-')), 'token');
        fs.writeFileSync(jwtPath, 'sa-jwt\n');
        let now = 0;
        const http = fakeBao({ validTokens: ['k8s-token'], leaseSeconds: 100 });
        const c = new OpenBaoTransitCipher({ url: 'http://bao:8200', auth: { method: 'kubernetes', role: 'gw', jwtPath }, key: 'gw' }, { http, now: () => now });
        await c.encrypt('a');
        await c.encrypt('b');
        expect(http.calls.filter(x => x.url.endsWith('/login'))).toHaveLength(1);
        expect(http.calls[0].body).toEqual({ role: 'gw', jwt: 'sa-jwt' });
        now = 81000; // past 80 % of the 100 s lease
        await c.encrypt('c');
        expect(http.calls.filter(x => x.url.endsWith('/login'))).toHaveLength(2);
        c._token = 'revoked';
        await c.encrypt('d'); // 403 → login again → retried
        expect(http.calls.filter(x => x.url.endsWith('/login'))).toHaveLength(3);
    });

    test('failures → 503 SECRETS_UNAVAILABLE without the plaintext or token in the message; config errors', async () => {
        const c = new OpenBaoTransitCipher({ url: 'http://bao', token: 'bad', key: 'gw' }, { http: fakeBao() });
        const err = await c.encrypt('sk-secret').catch(e => e);
        expect(err).toMatchObject({ httpStatus: 503, code: 'SECRETS_UNAVAILABLE' });
        expect(err.message).not.toMatch(/sk-secret|bad/);
        expect(() => new OpenBaoTransitCipher({ url: 'http://bao', token: 't', key: null })).toThrow(/transit key/);
        expect(() => new OpenBaoTransitCipher({ url: 'http://bao', key: 'gw' })).toThrow(/token/);
    });
});

describe('LayeredCipher', () => {
    test('new values go to the primary; old ones still decrypt with the legacy cipher', async () => {
        const primary = new OpenBaoTransitCipher({ url: 'http://bao', token: 't1', key: 'gw' }, { http: fakeBao() });
        const legacy = { decrypt: (v) => v.replace(/^aes:/, '') };
        const c = new LayeredCipher(primary, OpenBaoTransitCipher.isCiphertext, legacy);
        const ct = await c.encrypt('x');
        expect(ct.startsWith('vault:v1:')).toBe(true);
        expect(await c.decrypt(ct)).toBe('x');
        expect(await c.decrypt('aes:old')).toBe('old');
        expect(c.needsMigration('aes:old')).toBe(true);
        expect(c.needsMigration(ct)).toBe(false);
        await expect(new LayeredCipher(primary, OpenBaoTransitCipher.isCiphertext).decrypt('aes:old')).rejects.toMatchObject({ code: 'SECRETS_UNAVAILABLE' });
    });
});
