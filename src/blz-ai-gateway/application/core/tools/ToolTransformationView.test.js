// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ToolTransformationView = require('./ToolTransformationView.js');
const ToolTransformationRuntime = require('./ToolTransformationRuntime.js');
const UpstreamError = require('../../helper/UpstreamError.js');

const TOOLS = {
    a__list: { name: 'a__list', inputSchema: { type: 'object', properties: { id: { type: 'string' }, app: { type: 'string' } }, required: ['id', 'app'] } },
    a__hidden: { name: 'a__hidden', inputSchema: { type: 'object', properties: {} } },
    a__plain: { name: 'a__plain', inputSchema: { type: 'object', properties: {} } },
    a__pay: { name: 'a__pay', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
};
const DOC = {
    tools: {
        a__list: { rename: 'listar', inputSchema: { exclude: ['app'], fields: { gone: { description: 'x' } } }, requestMapping: { app: "'BEE'" } },
        a__hidden: { hidden: true },
        a__pay: { errorMapping: { 404: { mensaje: 'no existe' }, default: '{ "falla": $ }' } },
    },
};

function build({ tenantRef = { configuration: 'c', version: '1.0.0' } } = {}) {
    const runtimes = {};
    const runtimeOf = (ref) => {
        const key = typeof ref === 'string' ? ref : `${ref.configuration}@${ref.version}`;
        const [configuration, version] = key.split('@');
        runtimes[key] ??= new ToolTransformationRuntime(DOC, { ref: { configuration, version } });
        return runtimes[key];
    };
    const service = {
        resolve: jest.fn(async () => (tenantRef ? runtimeOf(tenantRef) : null)),
        refFor: jest.fn(async () => tenantRef),
        runtimeFor: jest.fn(async (ref) => runtimeOf(ref)),
    };
    const view = new ToolTransformationView({ service, getTool: async (name) => TOOLS[name] ?? null });
    return { view, service };
}

describe('ToolTransformationView', () => {
    test('a pinned version wins over the Tenant; null pins "none"', async () => {
        const { view, service } = build();
        expect((await view.runtime({ toolTransformation: 'c@2.0.0' })).ref).toEqual({ configuration: 'c', version: '2.0.0' });
        expect(await view.runtime({ toolTransformation: null })).toBeNull();
        expect((await view.runtime({ origin: { username: 'u' } })).ref.version).toBe('1.0.0');
        expect(service.resolve).toHaveBeenCalledTimes(1);
        expect(await view.pinFor({ origin: { username: 'u' } })).toBe('c@1.0.0');
        expect(await view.pinFor({ toolTransformation: null })).toBeNull();
        expect(await build({ tenantRef: null }).view.pinFor({})).toBeNull();
    });

    test('page: transformed, hidden ones out of the page and of the total', async () => {
        const { view } = build();
        const page = await view.page({ tools: Object.values(TOOLS), total: 10 }, {});
        expect(page.tools.map(t => t.name)).toEqual(['listar', 'a__plain', 'a__pay']);
        expect(page.total).toBe(9);
        expect(await build({ tenantRef: null }).view.page({ tools: [TOOLS.a__list] }, {})).toEqual({ tools: [TOOLS.a__list] });
    });

    test('prepare: original name and args; unknown names for the Tenant are 404; stale is reported once', async () => {
        const { view } = build();
        const runtime = await view.runtime({});
        const call = await view.prepare(runtime, 'listar', { id: '1' });
        expect(call).toMatchObject({ originalName: 'a__list', originalArgs: { id: '1', app: 'BEE' }, transformation: { configuration: 'c', version: '1.0.0', exposedAs: 'listar', stale: true }, staleFirstSeen: true });
        expect((await view.prepare(runtime, 'listar', { id: '2' })).staleFirstSeen).toBe(false);
        await expect(view.prepare(runtime, 'a__list', {})).rejects.toMatchObject({ httpStatus: 404, code: 'TOOL_NOT_FOUND' });
        await expect(view.prepare(runtime, 'a__hidden', {})).rejects.toMatchObject({ httpStatus: 404 });
        expect(await view.prepare(runtime, 'a__plain', { x: 1 })).toMatchObject({ originalName: 'a__plain', originalArgs: { x: 1 }, transformation: null });
    });

    test('errors: upstream status mapping keeps upstream; default maps error results; others pass', async () => {
        const { view } = build();
        const runtime = await view.runtime({});
        const call = await view.prepare(runtime, 'a__pay', { id: '1' });
        const err = new UpstreamError({ status: 404, source: 'backend' }, { content: [{ type: 'text', text: '{"e":1}' }] });
        expect(await view.error(call, err)).toMatchObject({ structuredContent: { httpStatus: 404, mensaje: 'no existe' }, upstream: { status: 404 } });
        expect(await view.error(call, new Error('boom'))).toBeNull();
        expect(await view.result(call, { isError: true, content: [{ type: 'text', text: '{"code":"X"}' }] })).toMatchObject({ structuredContent: { falla: { code: 'X' } } });
        expect(await view.result(call, { isError: false, content: [] })).toEqual({ isError: false, content: [] });
        const plain = await view.prepare(runtime, 'a__plain', {});
        expect(await view.error(plain, err)).toBeNull();
    });
});
