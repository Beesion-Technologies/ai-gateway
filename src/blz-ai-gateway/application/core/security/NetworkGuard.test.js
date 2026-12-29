// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const NetworkGuard = require('./NetworkGuard');
const AiGatewayHttpAdapter = require('../../../infraestructure/input/aiGateway/AiGatewayHttpAdapter');
const AiGatewayWebSocketAdapter = require('../../../infraestructure/input/aiGateway/AiGatewayWebSocketAdapter');
const WebSocket = require('ws');

describe('NetworkGuard', () => {
    test('IPv4 / IPv6 CIDRs, IPv4-mapped addresses, single hosts', () => {
        const g = new NetworkGuard({ allowedCidrs: ['10.0.0.0/8', '192.168.1.7', '2001:db8::/32'] });
        expect(g.checkGlobal('10.20.30.40').allowed).toBe(true);
        expect(g.checkGlobal('::ffff:10.1.1.1').allowed).toBe(true);
        expect(g.checkGlobal('192.168.1.7').allowed).toBe(true);
        expect(g.checkGlobal('192.168.1.8')).toMatchObject({ allowed: false, code: 'IP_NOT_ALLOWED' });
        expect(g.checkGlobal('2001:db8::1').allowed).toBe(true);
        expect(g.checkGlobal(null).allowed).toBe(false);
        expect(new NetworkGuard().checkGlobal('8.8.8.8').allowed).toBe(true); // no list = everyone
        expect(() => new NetworkGuard({ allowedCidrs: ['10.0.0.0/33'] })).toThrow(/not a valid CIDR/);
        expect(() => NetworkGuard.validate(['nope'])).toThrow(expect.objectContaining({ httpStatus: 400, code: 'INVALID_CIDR' }));
    });

    test('X-Forwarded-For only behind a trusted proxy, and then the entry the proxy appended', () => {
        const headers = { 'x-forwarded-for': '10.9.9.9, 203.0.113.5' }; // client-supplied first entry, proxy-appended last
        expect(new NetworkGuard().clientIp('172.16.0.2', headers)).toBe('172.16.0.2');
        expect(new NetworkGuard({ trustProxy: true }).clientIp('172.16.0.2', headers)).toBe('203.0.113.5');
        expect(new NetworkGuard({ trustProxy: 2 }).clientIp('172.16.0.2', headers)).toBe('10.9.9.9');
        expect(new NetworkGuard({ trustProxy: true }).clientIp('172.16.0.2', {})).toBe('172.16.0.2');
    });

    test('per Tenant: the caller\'s list (cached until invalidate), none = allowed', async () => {
        let tenant = { network: { allowedCidrs: ['10.0.0.0/8'] } };
        const tenantLookup = jest.fn(async () => tenant);
        const g = new NetworkGuard({ tenantLookup });
        expect((await g.checkTenant('10.1.2.3', 'ana')).allowed).toBe(true);
        expect(await g.checkTenant('8.8.8.8', 'ana')).toMatchObject({ allowed: false, code: 'IP_NOT_ALLOWED' });
        tenant = { network: null };
        expect((await g.checkTenant('8.8.8.8', 'ana')).allowed).toBe(false); // cached
        g.invalidate();
        expect((await g.checkTenant('8.8.8.8', 'ana')).allowed).toBe(true);
        expect((await g.checkTenant('8.8.8.8', null)).allowed).toBe(true);
        expect(tenantLookup).toHaveBeenCalledTimes(2);
    });
});

describe('Transports with the guard (real sockets on 127.0.0.1)', () => {
    let logSpy;
    beforeAll(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterAll(() => logSpy.mockRestore());

    const ai = { llmListAllModels: jest.fn(async () => [{ id: 'm', adapterId: 'X' }]), getStatus: async () => ({ status: 'ok' }) };
    const auth = { authenticate: async (h) => (h['x-api-key'] ? { valid: true, principal: { sub: h['x-api-key'] } } : { valid: false, reason: 'Unauthorized' }) };

    async function http(guard) {
        const adapter = new AiGatewayHttpAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, swaggerEnabled: false, networkGuard: guard });
        await adapter.start();
        return { adapter, url: `http://127.0.0.1:${adapter._server.info.port}` };
    }

    test('HTTP: outside the global list → 403 before authentication; a forged X-Forwarded-For does not help', async () => {
        const { adapter, url } = await http(new NetworkGuard({ allowedCidrs: ['10.0.0.0/8'] }));
        try {
            const r = await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'ana', 'x-forwarded-for': '10.1.1.1' } });
            expect(r.status).toBe(403);
            expect((await r.json()).error).toMatchObject({ type: 'permission_error', code: 'IP_NOT_ALLOWED' });
            expect((await fetch(`${url}/v1/models`)).status).toBe(403); // even unauthenticated: 403, not 401
        } finally { await adapter.stop(); }
    });

    test('HTTP: behind a trusted proxy the proxy-appended address counts; the Tenant list after authentication', async () => {
        const tenantLookup = async (username) => (username === 'bob' ? { network: { allowedCidrs: ['10.5.0.0/16'] } } : null);
        const { adapter, url } = await http(new NetworkGuard({ allowedCidrs: ['10.0.0.0/8'], trustProxy: true, tenantLookup }));
        try {
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'ana', 'x-forwarded-for': '10.1.1.1' } })).status).toBe(200);
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'bob', 'x-forwarded-for': '10.1.1.1' } })).status).toBe(403);
            expect((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'bob', 'x-forwarded-for': '10.5.3.3' } })).status).toBe(200);
        } finally { await adapter.stop(); }
    });

    test('WebSocket: the handshake is refused with 403', async () => {
        const adapter = new AiGatewayWebSocketAdapter({ aiGateway: ai, port: 0, host: '127.0.0.1', authenticationService: auth, asyncapiEnabled: false, networkGuard: new NetworkGuard({ allowedCidrs: ['10.0.0.0/8'] }) });
        await adapter.start();
        try {
            const port = adapter._httpServer.address().port;
            const status = await new Promise((resolve) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { 'x-api-key': 'ana' } });
                ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
                ws.on('open', () => { ws.close(); resolve(101); });
                ws.on('error', () => {});
            });
            expect(status).toBe(403);
        } finally { await adapter.stop(); }
    });
});
