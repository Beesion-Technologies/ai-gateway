// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const path = require('path');
const http = require('http');
const { render, METHOD_GROUPS } = require('./McpWebSocketDocsPage.js');
const McpServerWebSocketAdapter = require('./McpServerWebSocketAdapter.js');

const documented = METHOD_GROUPS.flatMap(g => g.methods.map(m => m.method));

describe('McpWebSocketDocsPage', () => {
  test('documents every method McpServerWebSocketAdapter dispatches', () => {
    const source = fs.readFileSync(path.join(__dirname, 'McpServerWebSocketAdapter.js'), 'utf8');
    const dispatched = [...source.matchAll(/case '([a-z/A-Z]+)':/g)].map(m => m[1]);
    expect(dispatched.length).toBeGreaterThan(0);
    expect(documented.sort()).toEqual([...new Set(dispatched)].sort());
  });

  test('escapes the server name and points the console at {basePath}/mcp', () => {
    const html = render({ name: '<b>Crm</b>', version: '1.0.0', basePath: '/api' });
    expect(html).toContain('&lt;b&gt;Crm&lt;/b&gt;');
    expect(html).not.toContain('<b>Crm</b>');
    expect(html).toContain('"wsPath":"/api/mcp"');
  });

  test('is self-contained: loads nothing from a CDN', () => {
    expect(render({ name: 'Crm', version: '1.0.0' })).not.toMatch(/<(script|link)[^>]+(src|href)="https?:/);
  });

  test('GET /asyncapi serves it; disabled docs answer 404', async () => {
    const get = (port, url) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: url }, res => {
        let body = '';
        res.on('data', c => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
      }).on('error', reject);
    });
    const enabled = new McpServerWebSocketAdapter({ mcpServer: {}, port: 0, host: '127.0.0.1', name: 'Crm' });
    const disabled = new McpServerWebSocketAdapter({ mcpServer: {}, port: 0, host: '127.0.0.1', name: 'Crm', asyncapiEnabled: false });
    await enabled.start(); await disabled.start();
    try {
      const page = await get(enabled._httpServer.address().port, '/asyncapi');
      expect(page.status).toBe(200);
      expect(page.type).toMatch(/^text\/html/);
      expect(page.body).toContain('Live console');
      expect((await get(disabled._httpServer.address().port, '/asyncapi')).status).toBe(404);
    } finally {
      await enabled.stop(); await disabled.stop();
    }
  });
});
