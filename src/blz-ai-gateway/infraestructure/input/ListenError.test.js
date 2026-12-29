// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Regression: every inbound adapter's start() must REJECT when its port can't
// be bound. listen()'s callback is only the "listening" listener — it never
// receives an error — so a bind failure used to surface as an unhandled
// 'error' event that crashed the process instead.
const net = require('net');

const ADAPTERS = [
    './aiGateway/AiGatewayWebSocketAdapter.js',
    './aiGateway/AiGatewayHttpSseAdapter.js',
    './agentServer/AgentServerHttpAdapter.js',
    './agentServer/AgentServerHttpSseAdapter.js',
    './agentServer/AgentServerWebSocketAdapter.js',
    './mcpServer/McpServerHttpAdapter.js',
    './mcpServer/McpServerHttpSseAdapter.js',
    './mcpServer/McpServerWebSocketAdapter.js',
];

let blocker;
let busyPort;

beforeAll(async () => {
    blocker = net.createServer();
    await new Promise(resolve => blocker.listen(0, '0.0.0.0', resolve));
    busyPort = blocker.address().port;
});

afterAll(() => new Promise(resolve => blocker.close(resolve)));

describe.each(ADAPTERS)('%s', (modulePath) => {
    const Adapter = require(modulePath);
    const opts = (port) => ({ aiGateway: {}, agentServer: {}, mcpServer: {}, port });

    test('start() rejects with EADDRINUSE on a busy port', async () => {
        await expect(new Adapter(opts(busyPort)).start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    });
});
