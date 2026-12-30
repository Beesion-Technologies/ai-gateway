// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ConnectionService = require('./ConnectionService.js');

const setup = (opts, client = () => ({})) => {
    const made = [];
    const repo = { get: async name => ({ name, transport: 'http' }), save: async () => {}, search: async () => ({ items: [] }) };
    const service = new ConnectionService(repo, { resolveEnvDeep: x => ({ ...x }) }, opts);
    service.addTransport('http', async (config, metadata) => {
        const c = { metadata, isConnected: false, connects: 0, closed: false, async connect() { this.connects++; await new Promise(r => setTimeout(r, 5)); this.isConnected = true; }, async close() { this.closed = true; }, ...client(made.length) };
        made.push(c);
        return c;
    });
    return { service, made };
};
const session = (id) => ({ origin: { sessionId: id } });

test('concurrent first calls, and concurrent reconnections, share one client and one connect()', async () => {
    const { service, made } = setup();
    await Promise.all(Array.from({ length: 50 }, () => service.getClient('crm')));
    expect([made.length, made[0].connects]).toEqual([1, 1]);
    made[0].isConnected = false;
    await Promise.all(Array.from({ length: 50 }, () => service.getClient('crm')));
    expect([made.length, made[0].connects]).toEqual([1, 2]);
});

test('a client that could not connect is closed and not kept', async () => {
    const { service, made } = setup({}, n => (n === 0 ? { async connect() { throw new Error('refused'); } } : {}));
    await expect(service.getClient('crm')).rejects.toThrow('refused');
    await service.getClient('crm');
    expect([made.length, made[0].closed]).toEqual([2, true]);
});

test('clients of sessions are limited and closed when idle; the shared one stays', async () => {
    const { service, made } = setup({ maxSessionClients: 3 });
    await service.getClient('crm');
    for (let i = 0; i < 10; i++) await service.getClient('crm', session(`s${i}`));
    await new Promise(r => setTimeout(r, 5));
    expect(made.filter(c => !c.closed)).toHaveLength(4);
    expect(made[0].closed).toBe(false);
});

test('a stateless client is never shared: it carries its caller', async () => {
    const { service } = setup({}, () => ({ isStateless: true }));
    const clients = await Promise.all(['a', 'b', 'c'].map(async user => [user, await service.getClient('local', { user })]));
    for (const [user, c] of clients) expect(c.metadata.user).toBe(user);
});
