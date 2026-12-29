// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const mcpEndpoint = require('./McpEndpoint.js');

test.each([
    ['http://host:9081', undefined, 'http://host:9081/mcp'],
    ['http://host:9081/', undefined, 'http://host:9081/mcp'],
    ['https://host/mcp', undefined, 'https://host/mcp'],
    ['https://host/mcp/', undefined, 'https://host/mcp'],
    ['https://host/my-mcp', undefined, 'https://host/my-mcp/mcp'],
    ['https://host', '/billing', 'https://host/billing/mcp'],
    ['https://host/mcp', '/billing', 'https://host/mcp/billing/mcp'],
])('%s + %s → %s', (url, prefix, expected) => expect(mcpEndpoint(url, prefix)).toBe(expected));
