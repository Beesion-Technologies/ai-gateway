// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const path = require('path');
const https = require('https');
const TransportSecurity = require('./TransportSecurity');
const NetworkGuard = require('../../application/core/security/NetworkGuard');
const AiGatewayHttpAdapter = require('./aiGateway/AiGatewayHttpAdapter');

// Throwaway CA / server / client certificates (see testSupport/tls/README.md).
const DIR = path.join(__dirname, 'testSupport', 'tls');
const file = (name) => path.join(DIR, name);
const read = (name) => fs.readFileSync(file(name), 'utf8');

describe('TransportSecurity.tlsOptions', () => {
    test('no cert or key → no TLS', () => {
        expect(TransportSecurity.tlsOptions(null)).toBeNull();
        expect(TransportSecurity.tlsOptions({ cert: file('server.crt') })).toBeNull();
        expect(TransportSecurity.tlsOptions({ key: file('server.key') })).toBeNull();
    });

    test('file paths are read; PEM values are used as they are', () => {
        const fromFiles = TransportSecurity.tlsOptions({ cert: file('server.crt'), key: file('server.key'), ca: file('ca.crt') });
        expect(fromFiles.cert.toString()).toBe(read('server.crt'));
        expect(fromFiles.key.toString()).toBe(read('server.key'));
        expect(fromFiles.ca.toString()).toBe(read('ca.crt'));
        const fromPem = TransportSecurity.tlsOptions({ cert: read('server.crt'), key: read('server.key') });
        expect(fromPem).toEqual({ cert: read('server.crt'), key: read('server.key') });
        expect(() => TransportSecurity.tlsOptions({ cert: file('missing.crt'), key: file('server.key') })).toThrow(/ENOENT/);
    });

    test('requestCert implies rejectUnauthorized unless it is explicitly false', () => {
        const base = { cert: read('server.crt'), key: read('server.key') };
        expect(TransportSecurity.tlsOptions({ ...base, requestCert: true })).toMatchObject({ requestCert: true, rejectUnauthorized: true });
        expect(TransportSecurity.tlsOptions({ ...base, requestCert: true, rejectUnauthorized: false })).toMatchObject({ requestCert: true, rejectUnauthorized: false });
        expect(TransportSecurity.tlsOptions({ ...base, requestCert: 'yes' })).toMatchObject({ requestCert: false });
        expect(TransportSecurity.tlsOptions(base)).not.toHaveProperty('rejectUnauthorized');
    });
});

describe('TransportSecurity.clientCert / clientIp / authenticate', () => {
    test('clientCert: null without a TLS socket or a peer certificate', () => {
        expect(TransportSecurity.clientCert(null)).toBeNull();
        expect(TransportSecurity.clientCert({})).toBeNull();
        expect(TransportSecurity.clientCert({ getPeerCertificate: () => ({}) })).toBeNull(); // TLS without a client certificate
        expect(TransportSecurity.clientCert({ getPeerCertificate: () => ({ subject: { O: 'x' } }), authorized: 'true' }))
            .toEqual({ subject: null, san: null, fingerprint256: null, authorized: false });
    });

    test('clientIp: through the guard when there is one; without it the socket address (never a client-supplied X-Forwarded-For)', () => {
        const headers = { 'x-forwarded-for': '10.9.9.9, 203.0.113.5' };
        expect(TransportSecurity.clientIp(new NetworkGuard(), '172.16.0.2', headers)).toBe('172.16.0.2');
        expect(TransportSecurity.clientIp(new NetworkGuard({ trustProxy: true }), '172.16.0.2', headers)).toBe('203.0.113.5');
        expect(TransportSecurity.clientIp(null, '172.16.0.2', headers)).toBe('172.16.0.2');
        expect(TransportSecurity.clientIp(null, '172.16.0.2', {})).toBe('172.16.0.2');
        expect(TransportSecurity.clientIp(null, undefined, undefined)).toBeNull();
    });

    test('authenticate: global list before authentication, Tenant list after it', async () => {
        const authenticate = jest.fn(async (h) => (h['x-api-key'] ? { valid: true, principal: { sub: h['x-api-key'] } } : { valid: false, reason: 'Unauthorized' }));
        const tenantLookup = async (u) => (u === 'bob' ? { network: { allowedCidrs: ['10.5.0.0/16'] } } : null);
        const guard = new NetworkGuard({ allowedCidrs: ['10.0.0.0/8'], tenantLookup });

        expect(await TransportSecurity.authenticate(guard, authenticate, { socketAddress: '8.8.8.8', headers: { 'x-api-key': 'ana' } }))
            .toMatchObject({ valid: false, status: 403, code: 'IP_NOT_ALLOWED' });
        expect(authenticate).not.toHaveBeenCalled();

        expect(await TransportSecurity.authenticate(guard, authenticate, { socketAddress: '10.1.1.1', headers: {} })).toMatchObject({ valid: false, reason: 'Unauthorized' });
        expect(await TransportSecurity.authenticate(guard, authenticate, { socketAddress: '10.1.1.1', headers: { 'x-api-key': 'bob' } }))
            .toMatchObject({ valid: false, status: 403, code: 'IP_NOT_ALLOWED' });
        expect(await TransportSecurity.authenticate(guard, authenticate, { socketAddress: '10.5.1.1', headers: { 'x-api-key': 'bob' } })).toMatchObject({ valid: true });
        // no guard: authentication alone
        expect(await TransportSecurity.authenticate(null, authenticate, { socketAddress: '8.8.8.8', headers: { 'x-api-key': 'ana' } })).toMatchObject({ valid: true });
    });
});

describe('HTTPS / mTLS on the HTTP transport (real sockets on 127.0.0.1)', () => {
    let logSpy;
    beforeAll(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterAll(() => logSpy.mockRestore());

    async function start(tls) {
        const ai = { llmListAllModels: jest.fn(async () => [{ id: 'm', adapterId: 'X' }]), getStatus: async () => ({ status: 'ok' }) };
        const adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', swaggerEnabled: false, tls: TransportSecurity.tlsOptions(tls) });
        await adapter.start();
        return { adapter, ai, port: adapter._server.info.port };
    }

    const get = (port, client = {}) => new Promise((resolve, reject) => {
        const req = https.request({ host: '127.0.0.1', port, path: '/v1/models', method: 'GET', ca: read('ca.crt'), servername: 'localhost', agent: false, ...client }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.end();
    });

    const TLS = { cert: file('server.crt'), key: file('server.key'), ca: file('ca.crt'), requestCert: true };

    test('a client certificate signed by the CA: 200, and its identity reaches metadata.host.clientCert', async () => {
        const { adapter, ai, port } = await start(TLS);
        try {
            const res = await get(port, { cert: read('client.crt'), key: read('client.key') });
            expect(res.status).toBe(200);
            const host = ai.llmListAllModels.mock.calls[0][0].host;
            expect(host.protocol).toBe('https');
            expect(host.clientCert).toEqual({
                subject: 'svc-client',
                san: 'DNS:client.example.test',
                fingerprint256: expect.stringMatching(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/),
                authorized: true,
            });
        } finally { await adapter.stop(); }
    });

    test('rejectUnauthorized (default with requestCert): no certificate or one from another CA → handshake refused', async () => {
        const { adapter, ai, port } = await start(TLS);
        try {
            await expect(get(port)).rejects.toThrow();
            await expect(get(port, { cert: read('rogue.crt'), key: read('rogue.key') })).rejects.toThrow();
            expect(ai.llmListAllModels).not.toHaveBeenCalled();
        } finally { await adapter.stop(); }
    });

    test('rejectUnauthorized: false lets it in, marked authorized: false', async () => {
        const { adapter, ai, port } = await start({ ...TLS, rejectUnauthorized: false });
        try {
            expect((await get(port, { cert: read('rogue.crt'), key: read('rogue.key') })).status).toBe(200);
            expect(ai.llmListAllModels.mock.calls[0][0].host.clientCert).toMatchObject({ subject: 'rogue', authorized: false });
            expect((await get(port)).status).toBe(200);
            expect(ai.llmListAllModels.mock.calls[1][0].host.clientCert).toBeUndefined();
        } finally { await adapter.stop(); }
    });

    test('TLS without client certificates: plain HTTPS, no clientCert', async () => {
        const { adapter, ai, port } = await start({ cert: file('server.crt'), key: file('server.key') });
        try {
            expect((await get(port)).status).toBe(200);
            expect(ai.llmListAllModels.mock.calls[0][0].host).toMatchObject({ protocol: 'https' });
            expect(ai.llmListAllModels.mock.calls[0][0].host.clientCert).toBeUndefined();
        } finally { await adapter.stop(); }
    });
});
