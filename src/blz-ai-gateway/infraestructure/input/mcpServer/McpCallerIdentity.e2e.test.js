// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * The gateway as an MCP server (transports.mcpSse / mcpWebSocket) acts as whoever authenticated:
 * real builder, real transports, personal API keys (account-apikey next to keycloak-basic, as
 * deployed) and MCP clients over the wire. Only the backend MCP server is fake.
 */
const AiGatewayMcpWrapper = require('../../../application/facade/AiGatewayMcpWrapper');
const net = require('net');
const http = require('http');
const AiGatewayBuilder = require('../../build/AiGatewayBuilder.js');
const GatewayFactory = require('../../build/GatewayFactory.js');
const McpConnectionsConfigParser = require('../../build/McpConnectionsConfigParser.js');
const McpHttpSseClient = require('../../output/mcpClient/McpHttpSseClient.js');
const McpWebSocketClient = require('../../output/mcpClient/McpWebSocketClient.js');
const IdentityResolver = require('../../../application/helper/IdentityResolver.js');
const Helpers = require('@beesionllc/commons').Helpers;

const KEYS = { juan: 'bz_us_juan', sinrol: 'bz_us_sinrol' };

const web = { origin: { username: 'admin', roles: [] } };   // signed in on the console (JWT)

const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

class FakeMcpClient {
    constructor(calls) { this._calls = calls; this.isConnected = false; }
    async connect() { this.isConnected = true; }
    async close() { this.isConnected = false; }
    async listTools() {
        const inputSchema = { type: 'object', properties: {} };
        return { tools: ['getBill', 'listBills', 'payBill'].map(name => ({ name, description: name, inputSchema })), nextCursor: null };
    }
    async callTool(name) { this._calls.push(name); return { isError: false, content: [{ type: 'text', text: `ok ${name}` }] }; }
}

describe('MCP transports: the call runs as the authenticated caller', () => {
    let aiGateway, accounts, calls, ports, spies, clients;

    beforeAll(async () => {
        spies = ['log', 'info', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        ports = { sse: await freePort(), ws: await freePort() };
        const memory = { adapter: 'memory', prefix: 'test:' };
        const config = {
            security: { apiKeyEncryptionSecret: 'e2e-secret' },
            authentication: { adapter: 'keycloak-basic', host: 'http://127.0.0.1:1', realm: 'r', clientId: 'c', clientSecret: 'x' },
            authorization: {
                permissions: [{ name: 'bills-read', tools: ['bills__get*', 'bills__list*'] }],
                roles: [{ name: 'reader', permissions: ['bills-read'] }],
            },
            tenants: [
                { name: 'ACME', accounts: [{ name: 'main', users: [
                    { username: 'juan', apikey: KEYS.juan },
                    { username: 'sinrol', apikey: KEYS.sinrol },
                ] }] },
                { name: 'Otro', accounts: [{ name: 'main', users: [] }] },
            ],
            transports: {
                mcpSse: { port: ports.sse, host: '127.0.0.1', authentication: { adapter: 'keycloak-basic+account-apikey', header: 'X-Api-Key' } },
                mcpWebSocket: { port: ports.ws, host: '127.0.0.1' },
            },
            persistence: { usecases: {
                document: memory, mcp: memory, authorization: memory, trace: memory, approval: memory,
                conversation: memory, exchange: memory, exchangeTrace: memory, tenant: memory, account: memory,
            } },
        };
        const gf = new GatewayFactory({ config, helpers: Helpers, mcpConnectionsConfigParser: new McpConnectionsConfigParser() });
        aiGateway = await new AiGatewayBuilder().build({ factory: gf });
        accounts = gf._accountService;
        calls = [];
        aiGateway._mcpGateway.addTransport('fake', () => new FakeMcpClient(calls));
        await aiGateway.mcpAddConnection({ name: 'bills', transport: 'fake', implements: ['tools'], prefix: 'bills__' });
        await aiGateway.accountSetUserRoles((await accounts.getByUsername('juan')).id, 'juan', ['reader'], web);
        if (!aiGateway._transportAdapters) await gf.startTransports(aiGateway);
    });
    beforeEach(() => { calls.length = 0; clients = []; });
    afterEach(async () => { for (const c of clients) await c.close(); });
    afterAll(async () => {
        for (const a of aiGateway._transportAdapters ?? []) await a.stop();
        spies.forEach(s => s.mockRestore());
    });

    const connect = async (transport, key) => {
        const Client = transport === 'sse' ? McpHttpSseClient : McpWebSocketClient;
        const client = new Client({ url: `${transport === 'sse' ? 'http' : 'ws'}://127.0.0.1:${ports[transport]}`, headers: { 'X-Api-Key': key }, timeout: 3000 });
        await client.connect();
        clients.push(client);
        return client;
    };
    const names = ({ tools }) => tools.map(t => t.name).sort();

    describe.each(['sse', 'ws'])('%s', (transport) => {
        test('lists and calls only what the roles of the key owner grant', async () => {
            const client = await connect(transport, KEYS.juan);
            expect(names(await client.listTools())).toEqual(['bills__getBill', 'bills__listBills']);
            expect((await client.callTool('bills__getBill', {})).content[0].text).toBe('ok getBill');
            await expect(client.callTool('bills__payBill', {})).rejects.toThrow(/not allowed to call tool/);
            expect(calls).toEqual(['getBill']);
        });

        test('tools/list is paged: nextCursor until the last page, only with callable tools', async () => {
            const wrapper = new AiGatewayMcpWrapper(aiGateway, { pageSize: 1 });
            const caller = { principal: { username: 'juan', realm_access: { roles: ['reader'] } } };
            const read = jest.spyOn(aiGateway._mcpGateway, 'getTools');
            const first = await wrapper.listTools({}, caller);
            expect(names(first)).toEqual(['bills__getBill']);
            const last = await wrapper.listTools({ cursor: first.nextCursor }, caller);
            expect(names(last)).toEqual(['bills__listBills']);
            expect(last).not.toHaveProperty('nextCursor');
            expect(read.mock.calls.map(c => c[0])).toEqual([['bills__getBill'], ['bills__listBills']]); // only the page is read
            read.mockRestore();
        });

        test('a user without roles sees and calls nothing', async () => {
            const client = await connect(transport, KEYS.sinrol);
            expect(names(await client.listTools())).toEqual([]);
            await expect(client.callTool('bills__getBill', {})).rejects.toThrow(/not allowed to call tool/);
            expect(calls).toEqual([]);
        });

        test('the scopes of a managed key narrow the roles, never widen them', async () => {
            const { id: accountId } = await accounts.getByUsername('juan');
            const { apikey } = await accounts.createApiKey(accountId, 'juan', { scopes: { tools: ['bills__getBill', 'bills__payBill'] } });
            const client = await connect(transport, apikey);
            expect(names(await client.listTools())).toEqual(['bills__getBill']);
            await expect(client.callTool('bills__listBills', {})).rejects.toThrow(/may not use tool/);
            await expect(client.callTool('bills__payBill', {})).rejects.toThrow(/not allowed to call tool/);
        });

        test('a key with its own roles gets only what those grant, and cannot manage keys', async () => {
            const { id: accountId } = await accounts.getByUsername('juan');
            await aiGateway.a2aLoadAuthorization({
                permissions: [{ name: 'bills-pay', tools: ['bills__payBill'] }],
                roles: [{ name: 'payer', permissions: ['bills-pay'] }],
            }, web);
            await aiGateway.accountSetUserRoles(accountId, 'juan', ['reader', 'payer'], web);
            try {
                const { apikey } = await accounts.createApiKey(accountId, 'juan', { roles: ['payer'] });
                const client = await connect(transport, apikey);
                expect(names(await client.listTools())).toEqual(['bills__payBill']);
                expect((await client.callTool('bills__payBill', {})).content[0].text).toBe('ok payBill');
                await expect(client.callTool('bills__getBill', {})).rejects.toThrow(/not allowed to call tool/);

                const principal = { sub: 'juan', roles: ['payer'], realm_access: { roles: ['payer'] }, credentialId: 'ak_1', rolesLimited: true };
                const key = new IdentityResolver().resolve({ principal });
                const denied = { httpStatus: 403, code: 'API_KEY_NOT_ALLOWED' };
                await expect(aiGateway.meCreateApiKey({}, key)).rejects.toMatchObject(denied);
                await expect(aiGateway.accountRotateApiKey(accountId, 'juan', 'x', {}, key)).rejects.toMatchObject(denied);
                await expect(aiGateway.accountMyApiKey(key)).rejects.toMatchObject(denied);
                expect(await aiGateway.meListApiKeys({ origin: { username: 'juan', roles: [] } })).toMatchObject({ roles: ['reader', 'payer'] });
            } finally {
                await aiGateway.accountSetUserRoles(accountId, 'juan', ['reader'], web);
            }
        });

        test('an unknown key does not connect', async () => {
            await expect(connect(transport, 'bz_us_nope')).rejects.toThrow();
        });
    });

    test('a homonym created in another account gets none of the roles', async () => {
        const other = (await aiGateway.tenantList?.() ?? []).find(t => t.name === 'Otro');
        const account = await accounts.create(other?.id ?? 'otro', 'x');
        await accounts.addUser(account.id, 'juan', 'bz_us_homonym');
        expect((await accounts.resolveUserByApiKey('bz_us_homonym')).roles).toBeUndefined();
        expect((await accounts.resolveUserByApiKey(KEYS.juan)).roles).toEqual(['reader']);
        await accounts.remove(account.id);
    });

    test('roles of a user are listed, added and taken one by one', async () => {
        const { id } = await accounts.getByUsername('sinrol');
        expect(await aiGateway.accountListUserRoles(id, 'sinrol', web)).toMatchObject({ roles: [], available: expect.arrayContaining(['reader']) });
        await expect(aiGateway.accountAddUserRoles(id, 'sinrol', [], web)).rejects.toMatchObject({ code: 'INVALID_ROLES' });
        await expect(aiGateway.accountAddUserRoles(id, 'sinrol', ['nope'], web)).rejects.toMatchObject({ code: 'UNKNOWN_ROLE' });
        await aiGateway.accountAddUserRoles(id, 'sinrol', ['reader'], web);
        const listed = await aiGateway.accountListUserRoles(id, 'sinrol', web);
        expect(listed.roles).toEqual([{ name: 'reader', permissions: expect.any(Array), exists: true }]);
        expect(listed.available).not.toContain('reader');
        await aiGateway.accountRemoveUserRole(id, 'sinrol', 'reader', web);
        await expect(aiGateway.accountRemoveUserRole(id, 'sinrol', 'reader', web)).rejects.toMatchObject({ httpStatus: 404, code: 'ROLE_NOT_ASSIGNED' });
        const key = { origin: { username: 'juan', roles: ['reader'], credentialId: 'ak_1' } };
        await expect(aiGateway.accountAddUserRoles(id, 'sinrol', ['reader'], key)).rejects.toMatchObject({ code: 'API_KEY_NOT_ALLOWED' });
        await expect(aiGateway.accountRemoveUserRole(id, 'sinrol', 'reader', key)).rejects.toMatchObject({ code: 'API_KEY_NOT_ALLOWED' });
    });

    test('access: what a user or one key may use, through which role and permission, searched and paged', async () => {
        const { id } = await accounts.getByUsername('juan');
        const tools = await aiGateway.accountListAccess(id, 'juan', { kind: 'tools' }, web);
        expect(tools).toMatchObject({ enforced: true, roles: ['reader'], total: 2, limit: 20, offset: 0 });
        expect(tools.items.map(i => i.name)).toEqual(['bills__getBill', 'bills__listBills']);
        expect(tools.items.map(i => i.description)).toEqual((await aiGateway._mcpGateway.getTools(['bills__getBill', 'bills__listBills'])).map(t => t.description || null));
        expect(tools.items[0].via[0]).toMatchObject({ role: 'reader', permission: 'bills-read', path: ['reader', 'bills-read'] });
        const second = await aiGateway.accountListAccess(id, 'juan', { kind: 'tools', limit: '1', offset: '1' }, web);
        expect([second.items.map(i => i.name), second.total]).toEqual([['bills__listBills'], 2]);
        expect((await aiGateway.accountListAccess(id, 'juan', { kind: 'tools', q: 'LISTB' }, web)).total).toBe(1);
        expect((await aiGateway.accountListAccess(id, 'juan', { kind: 'tools', q: 'bills-read' }, web)).total).toBe(2);
        expect(await aiGateway.accountListAccess(id, 'juan', { kind: 'connections' }, web)).toMatchObject({ enforced: false, items: [{ name: 'bills', via: [] }] });

        const key = await accounts.createApiKey(id, 'juan', { roles: ['reader'], scopes: { tools: ['bills__getBill'] } });
        expect((await aiGateway.accountListAccess(id, 'juan', { kind: 'tools', apikey: key.id }, web)).items.map(i => i.name)).toEqual(['bills__getBill']);
        const asKey = { origin: { username: 'juan', roles: ['reader'], credentialId: key.id, scopes: key.scopes } };
        expect((await aiGateway.meListAccess({ kind: 'tools' }, asKey)).total).toBe(1);
        await accounts.revokeApiKey(id, 'juan', key.id);
        await expect(aiGateway.accountListAccess(id, 'juan', { kind: 'tools', apikey: key.id }, web)).rejects.toMatchObject({ httpStatus: 409, code: 'API_KEY_NOT_ACTIVE' });

        await expect(aiGateway.accountListAccess(id, 'juan', { kind: 'planets' }, web)).rejects.toMatchObject({ code: 'INVALID_ACCESS_KIND' });
        await expect(aiGateway.accountListAccess(id, 'juan', { kind: 'tools', limit: 'x' }, web)).rejects.toMatchObject({ code: 'INVALID_PAGE' });
        await expect(aiGateway.accountListAccess(id, 'juan', { kind: 'tools' }, { origin: { username: 'sinrol', credentialId: 'ak_1' } })).rejects.toMatchObject({ code: 'API_KEY_NOT_ALLOWED' });
    });

    test('grant options: patterns, names and what the permission already has; one failing kind does not stop the rest', async () => {
        await aiGateway.a2aAddPermission('opts', { tools: ['gone__tool'] }, web);
        const failing = jest.spyOn(aiGateway._mcpGateway, 'searchPrompts').mockRejectedValue(new Error('down'));
        try {
            const options = await aiGateway.a2aListGrantOptions({ permission: 'opts', role: 'reader' }, web);
            expect(options.tools).toEqual(expect.arrayContaining(['*', 'bills__*', 'bills__getBill', 'gone__tool']));
            expect(options.connections).toContain('bills');
            expect(options.permissions).not.toContain('opts');
            expect(options.roles).not.toContain('reader');
            expect(options.unavailable).toEqual(['prompts']);
        } finally {
            failing.mockRestore();
            await aiGateway.a2aDeletePermission('opts', web);
        }
    });

    test('roles are validated, survive re-seeding the user and can be removed', async () => {
        const { id } = await accounts.getByUsername('juan');
        await expect(aiGateway.accountSetUserRoles(id, 'juan', ['nope'], web)).rejects.toMatchObject({ httpStatus: 400, code: 'UNKNOWN_ROLE' });
        await expect(aiGateway.accountSetUserRoles(id, 'juan', 'reader', web)).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_ROLES' });
        await expect(aiGateway.accountSetUserRoles(id, 'nadie', ['reader'], web)).rejects.toMatchObject({ httpStatus: 404 });
        await accounts.addUser(id, 'juan', KEYS.juan);   // what the seeder does on every start
        expect((await aiGateway.accountListUsers(id, web)).find(u => u.username === 'juan').roles).toEqual(['reader']);
        await aiGateway.accountSetUserRoles(id, 'sinrol', ['reader'], web);
        expect(await aiGateway.accountSetUserRoles(id, 'sinrol', [], web)).not.toHaveProperty('roles');
    });

    test('an API key cannot widen its own access', async () => {
        const { id } = await accounts.getByUsername('juan');
        const key = { origin: { username: 'sinrol', roles: [], credentialId: 'ak_1' } };
        const denied = { httpStatus: 403, code: 'API_KEY_NOT_ALLOWED' };
        await expect(aiGateway.accountSetUserRoles(id, 'sinrol', ['reader'], key)).rejects.toMatchObject(denied);
        await expect(aiGateway.a2aUpdatePermission({ name: 'bills-read', tools: ['*'] }, key)).rejects.toMatchObject(denied);
        await expect(aiGateway.a2aAddRole('x', {}, key)).rejects.toMatchObject(denied);
        await expect(aiGateway.accountAddUser(id, 'juan', 'bz_us_mine', key)).rejects.toMatchObject(denied);
        await expect(aiGateway.accountGenerateApiKey(id, 'juan', key)).rejects.toMatchObject(denied);
        await expect(aiGateway.accountCreateApiKey(id, 'juan', {}, key)).rejects.toMatchObject(denied);
        const scoped = { origin: { ...key.origin, scopes: { tools: ['bills__getBill'] } } };
        await expect(aiGateway.meCreateApiKey({}, scoped)).rejects.toMatchObject(denied);
        await expect(aiGateway.accountMyApiKey(scoped)).rejects.toMatchObject(denied);
        // Without roles of its own, a user's key has none to choose; with them, choosing is required.
        expect((await aiGateway.meCreateApiKey({}, key)).apikey).toMatch(/^bz_us_/);
        const juan = { origin: { username: 'juan', roles: ['reader'], credentialId: 'ak_2' } };
        await expect(aiGateway.meCreateApiKey({ roles: [] }, juan)).rejects.toMatchObject({ httpStatus: 400, code: 'ROLES_REQUIRED' });
        expect((await aiGateway.meCreateApiKey({ roles: ['reader'] }, juan)).roles).toEqual(['reader']);
    });

    test('security.userRoleAdminRoles, when set, limits who assigns roles', async () => {
        const { id } = await accounts.getByUsername('juan');
        aiGateway._userRoleAdminRoles = ['gateway-admin'];
        try {
            await expect(aiGateway.accountSetUserRoles(id, 'juan', ['reader'], web)).rejects.toMatchObject({ code: 'USER_ROLES_FORBIDDEN' });
            await aiGateway.accountSetUserRoles(id, 'juan', ['reader'], { origin: { username: 'root', roles: ['gateway-admin'] } });
        } finally { aiGateway._userRoleAdminRoles = null; }
    });

    test('sse: a session only takes messages from the user who opened it', async () => {
        const open = (key) => new Promise((resolve, reject) => {
            const req = http.get({ host: '127.0.0.1', port: ports.sse, path: '/mcp', headers: { 'X-Api-Key': key } }, (res) => {
                res.once('data', (d) => resolve({ req, path: /data: (\S+)/.exec(String(d))[1] }));
                res.on('error', () => {});
            });
            req.on('error', reject);
        });
        const post = (path, key) => fetch(`http://127.0.0.1:${ports.sse}${path}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': key }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        }).then(r => r.status);
        const session = await open(KEYS.juan);
        try {
            expect(await post(session.path, KEYS.juan)).toBe(202);
            expect(await post(session.path, KEYS.sinrol)).toBe(403);
            expect(await post('/mcp', KEYS.sinrol)).toBe(400);   // no session of its own to fall back to
            expect(await post('/mcp', KEYS.juan)).toBe(202);
        } finally { session.req.destroy(); }
    });
});
