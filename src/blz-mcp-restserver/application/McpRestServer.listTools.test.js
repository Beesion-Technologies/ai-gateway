// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const McpRestServer = require('./McpRestServer');

const tool = (name) => ({ name, description: `desc ${name}`, inputSchema: { type: 'object', properties: {} }, internal: 'x' });

function setup({ records, services, nextCursor = null }) {
    const toolRepository = { list: jest.fn(async () => ({ records, nextCursor })) };
    const serviceRepository = { get: jest.fn(async (name) => services[name] ?? null) };
    const server = new McpRestServer({ toolRepository, serviceRepository });
    return { server, toolRepository, serviceRepository };
}

describe('McpRestServer.listTools', () => {
    test('reads each service once per page, not once per tool', async () => {
        const records = [tool('billing__a'), tool('billing__b'), tool('billing__c'), tool('crm__x'), tool('crm__y')];
        const { server, serviceRepository } = setup({ records, services: { billing: { name: 'billing' }, crm: { name: 'crm' } } });

        const { tools } = await server.listTools({});

        expect(serviceRepository.get).toHaveBeenCalledTimes(2);
        expect(serviceRepository.get.mock.calls.map(c => c[0]).sort()).toEqual(['billing', 'crm']);
        expect(tools.map(t => t.name)).toEqual(['billing__a', 'billing__b', 'billing__c', 'crm__x', 'crm__y']);
    });

    test('reads only the healthy flag of each service, not the whole document', async () => {
        const { server, serviceRepository } = setup({ records: [tool('billing__a')], services: { billing: { healthy: true } } });

        await server.listTools({});

        expect(serviceRepository.get).toHaveBeenCalledWith('billing', { projection: { _id: 0, healthy: 1 } });
    });

    test('excludes tools of unhealthy services and keeps tools of unknown ones', async () => {
        const records = [tool('billing__a'), tool('crm__x'), tool('orphan__z')];
        const { server } = setup({ records, services: { billing: { healthy: false }, crm: { healthy: true } } });

        const { tools } = await server.listTools({});

        expect(tools.map(t => t.name)).toEqual(['crm__x', 'orphan__z']);
    });

    test('returns only name, description and inputSchema, and passes the cursor through', async () => {
        const { server } = setup({ records: [tool('crm__x')], services: { crm: {} }, nextCursor: 'next' });

        const result = await server.listTools({ cursor: 'c1' });

        expect(result).toEqual({
            tools: [{ name: 'crm__x', description: 'desc crm__x', inputSchema: { type: 'object', properties: {} } }],
            nextCursor: 'next',
        });
    });

    test('standaloneService: publishes its tools without the service prefix, others unchanged', async () => {
        const toolRepository = { list: jest.fn(async () => ({ records: [tool('MsOrders__getOrder'), tool('other__x')], nextCursor: null })) };
        const serviceRepository = { get: jest.fn(async () => ({})) };
        const server = new McpRestServer({ toolRepository, serviceRepository, standaloneService: 'MsOrders' });

        const { tools } = await server.listTools({});

        expect(tools.map(t => t.name)).toEqual(['getOrder', 'other__x']);
        expect(serviceRepository.get.mock.calls.map(c => c[0]).sort()).toEqual(['MsOrders', 'other']);
    });

    test('standaloneService: getTool and the name parsing accept bare and prefixed names', async () => {
        const stored = tool('MsOrders__getOrder');
        const toolRepository = { get: jest.fn(async (name) => (name === stored.name ? stored : null)) };
        const server = new McpRestServer({ toolRepository, serviceRepository: {}, standaloneService: 'MsOrders' });

        expect((await server.getTool('getOrder')).name).toBe('getOrder');
        expect((await server.getTool('MsOrders__getOrder')).name).toBe('getOrder');
        expect(server._parseToolName(server._qualifyToolName('getOrder'))).toEqual({ serviceName: 'MsOrders', originalName: 'getOrder' });
        expect(server._parseToolName(server._qualifyToolName('MsOrders__getOrder'))).toEqual({ serviceName: 'MsOrders', originalName: 'getOrder' });
    });

    test('without standaloneService names are untouched', async () => {
        const server = new McpRestServer({ toolRepository: {}, serviceRepository: {} });
        expect(server._qualifyToolName('getOrder')).toBe('getOrder');
        expect(server._publicToolName('billing__a')).toBe('billing__a');
    });
});
