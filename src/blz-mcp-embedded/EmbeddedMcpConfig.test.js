// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { loadEmbeddedMcpConfig, normalizeTransports } = require('./EmbeddedMcpConfig');

// Ports only, to keep expectations short.
const ports = (cfg) => Object.fromEntries(Object.entries(cfg.transports).map(([k, t]) => [k, t.port]));

const SYS = { name: 'MsOrders', port: 9012 };
const load = (systemConfig, env = {}) => loadEmbeddedMcpConfig({ ...SYS, ...systemConfig }, { env });

let tmp;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-mcp-config-')); });
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const writeFile = (name, text) => { const p = path.join(tmp, name); fs.writeFileSync(p, text); return p; };

describe('enabled', () => {
    test('off by default; nothing validated', () => {
        const cfg = load({ mcpTransports: [{ protocol: 'WS', port: 9012 }] }); // REST port, but disabled
        expect(cfg.enabled).toBe(false);
    });

    test('enableMcpServer true / "true"', () => {
        expect(load({ enableMcpServer: true }).enabled).toBe(true);
        expect(load({ enableMcpServer: 'true' }).enabled).toBe(true);
    });

    test('an explicit `enabled` in the file/inline wins over enableMcpServer', () => {
        expect(load({ enableMcpServer: true }, { BLZ_MCP_CONFIG: 'enabled: false' }).enabled).toBe(false);
        expect(load({}, { BLZ_MCP_CONFIG: '{"enabled":true}' }).enabled).toBe(true);
    });

    test('a file/inline without `enabled` keeps enableMcpServer', () => {
        expect(load({}, { BLZ_MCP_CONFIG: 'transports: { http: { port: 10000 } }' }).enabled).toBe(false);
    });
});

describe('BuildConfig — legacy fields (unchanged ports)', () => {
    test('no transports → httpSse alone on REST port + 1000', () => {
        expect(ports(load({ enableMcpServer: true }))).toEqual({ httpSse: 10012 });
    });

    test('["sse","websocket"] + mcpServerPort → base, base+1', () => {
        expect(ports(load({ enableMcpServer: true, mcpTransports: ['websocket', 'sse'], mcpServerPort: 9080 })))
            .toEqual({ httpSse: 9080, webSocket: 9081 });
    });

    test('["websocket"] alone lands on the base', () => {
        expect(ports(load({ enableMcpServer: true, mcpTransports: ['websocket'] }))).toEqual({ webSocket: 10012 });
    });

    test('JSON-stringified list (blz_<System>_mcpTransports env var)', () => {
        expect(ports(load({ enableMcpServer: 'true', mcpTransports: '["sse","websocket"]', mcpServerPort: '9080' })))
            .toEqual({ httpSse: 9080, webSocket: 9081 });
    });

    test('old singular `mcpTransport`', () => {
        expect(ports(load({ enableMcpServer: true, mcpTransport: 'websocket' }))).toEqual({ webSocket: 10012 });
    });

    test('mcpAuth / mcpGatewayPrefix → service', () => {
        const cfg = load({ enableMcpServer: true, mcpAuth: '{"type":"bearer","value":"t"}', mcpGatewayPrefix: 'orders' });
        expect(cfg.service).toEqual({ auth: { type: 'bearer', value: 't' }, gatewayPrefix: 'orders' });
    });
});

describe('BuildConfig — new list form', () => {
    test('explicit ports and hosts, labels as in Additional Ports', () => {
        const cfg = load({ enableMcpServer: true, mcpTransports: [
            { protocol: 'Http SSE', port: 10012 },
            { protocol: 'WS', port: 10013 },
            { protocol: 'Http', port: 10014, host: '127.0.0.1' },
        ] });
        expect(cfg.transports).toEqual({
            http:      { host: '127.0.0.1', port: 10014 },
            httpSse:   { host: '0.0.0.0',   port: 10012 },
            webSocket: { host: '0.0.0.0',   port: 10013 },
        });
    });

    test('mixed: missing ports are filled from the base in httpSse, webSocket, http order', () => {
        expect(ports(load({ enableMcpServer: true, mcpServerPort: 9080, mcpTransports: [{ protocol: 'Http' }, { protocol: 'WS', port: 9500 }] })))
            .toEqual({ webSocket: 9500, http: 9081 });
    });

    test('mcpAuthentication / mcpTrustedCallerUsernames / mcpTelemetry → canonical keys', () => {
        const cfg = load({
            enableMcpServer: true,
            mcpAuthentication: { adapter: 'local', type: 'apikey', header: 'X-Mcp-Api-Key', value: 'k' },
            mcpTrustedCallerUsernames: 'ai-gateway, other',
            mcpTelemetry: '{"adapter":"otel","serviceName":"orders-mcp"}',
        });
        expect(cfg.authentication).toEqual({ adapter: 'local', type: 'apikey', header: 'X-Mcp-Api-Key', value: 'k' });
        expect(cfg.security.trustedCallerUsernames).toEqual(['ai-gateway', 'other']);
        expect(cfg.telemetry).toEqual({ adapter: 'otel', serviceName: 'orders-mcp' });
    });

    test('only ${VAR} is resolved — a bare "$" stays literal', () => {
        const cfg = load({ enableMcpServer: true, mcpAuth: { type: 'basic', value: 'u:${PASS}' }, mcpGatewayPrefix: 'a$b' }, { PASS: 'abc$123' });
        expect(cfg.service).toEqual({ auth: { type: 'basic', value: 'u:abc$123' }, gatewayPrefix: 'a$b' });
    });

    test('unknown protocol / repeated protocol → error', () => {
        expect(() => load({ enableMcpServer: true, mcpTransports: [{ protocol: 'gRPC', port: 1 }] })).toThrow(/unknown protocol "gRPC"/);
        expect(() => load({ enableMcpServer: true, mcpTransports: [{ protocol: 'WS', port: 1 }, { protocol: 'websocket', port: 2 }] }))
            .toThrow(/appears more than once/);
    });
});

describe('inline document (env var)', () => {
    const YAML = [
        'enabled: true',
        'authentication:',
        '  adapter: local',
        '  type:    apikey',
        '  header:  X-Mcp-Api-Key',
        '  value:   $MCP_KEY',
        'security:',
        '  trustedCallerUsernames: [ai-gateway]',
        'transports:',
        '  http:      { port: 8080, host: 0.0.0.0 }',
        '  httpSse:   { port: 8081 }',
        '  webSocket: { port: "${WS_PORT}" }',
    ].join('\n');

    test('YAML in blz_<System>_mcpConfig, with $VAR and ${VAR}', () => {
        const cfg = load({}, { blz_MsOrders_mcpConfig: YAML, MCP_KEY: 'secret', WS_PORT: '8082' });
        expect(cfg.enabled).toBe(true);
        expect(cfg.authentication.value).toBe('secret');
        expect(cfg.security.trustedCallerUsernames).toEqual(['ai-gateway']);
        expect(ports(cfg)).toEqual({ http: 8080, httpSse: 8081, webSocket: 8082 });
    });

    test('JSON is accepted too', () => {
        expect(ports(load({}, { BLZ_MCP_CONFIG: '{"enabled":true,"transports":{"http":{"port":8080}}}' }))).toEqual({ http: 8080 });
    });

    test('blz_<System>_mcpConfig wins over BLZ_MCP_CONFIG', () => {
        const cfg = load({}, { blz_MsOrders_mcpConfig: 'enabled: true', BLZ_MCP_CONFIG: 'enabled: false' });
        expect(cfg.enabled).toBe(true);
    });

    test('config.mcpConfig (dev servers, no env var) is used when the env var is absent', () => {
        expect(load({ mcpConfig: 'enabled: true' }).enabled).toBe(true);
    });

    test('the raw env var is preferred over config.mcpConfig, so a "$" inside a substituted secret survives', () => {
        // BlzConfig would have turned ${PASS} into abc$123 in config.mcpConfig; re-reading
        // that as YAML would then see "$123" as a variable.
        const cfg = load(
            { mcpConfig: 'enabled: true\nservice: { auth: { type: basic, value: "u:abc$123" } }' },
            { blz_MsOrders_mcpConfig: 'enabled: true\nservice: { auth: { type: basic, value: "u:${PASS}" } }', PASS: 'abc$123' },
        );
        expect(cfg.service.auth.value).toBe('u:abc$123');
    });

    test('invalid YAML / not an object → error naming the variable', () => {
        expect(() => load({}, { blz_MsOrders_mcpConfig: 'a: [1, 2' })).toThrow(/blz_MsOrders_mcpConfig is not valid YAML\/JSON/);
        expect(() => load({}, { BLZ_MCP_CONFIG: '- a\n- b' })).toThrow(/BLZ_MCP_CONFIG must be a YAML\/JSON object/);
    });

    test('transports may also be written in list form', () => {
        expect(ports(load({}, { BLZ_MCP_CONFIG: 'enabled: true\ntransports: [{ protocol: WS, port: 8082 }]' }))).toEqual({ webSocket: 8082 });
    });

    test('unknown transport key → error', () => {
        expect(() => load({}, { BLZ_MCP_CONFIG: 'enabled: true\ntransports: { grpc: { port: 1 } }' })).toThrow(/grpc is not a transport/);
    });
});

describe('file (volume)', () => {
    test('overrides only what it declares — per-transport merge over the BuildConfig', () => {
        const file = writeFile('override.yaml', 'transports:\n  webSocket:\n    port: 10020\n');
        const cfg = load({
            enableMcpServer: true,
            mcpTransports: [{ protocol: 'Http SSE', port: 10012 }, { protocol: 'WS', port: 10013, host: '127.0.0.1' }],
            mcpAuth: { type: 'apiKey', value: 'k' },
        }, { blz_MsOrders_mcpConfigFile: file });
        expect(cfg.transports).toEqual({
            httpSse:   { host: '0.0.0.0',   port: 10012 },
            webSocket: { host: '127.0.0.1', port: 10020 },
        });
        expect(cfg.service.auth).toEqual({ type: 'apiKey', value: 'k' });
    });

    test('precedence: BuildConfig < inline < file', () => {
        const file = writeFile('precedence.yaml', 'server: { timeout: 3 }');
        const cfg = load({ enableMcpServer: true }, {
            BLZ_MCP_CONFIG: 'server: { timeout: 2 }\ntelemetry: { adapter: otel }',
            BLZ_MCP_CONFIG_FILE: file,
        });
        expect(cfg.server.timeout).toBe(3);
        expect(cfg.telemetry).toEqual({ adapter: 'otel' });
    });

    test('a transport can be switched off from the file', () => {
        const file = writeFile('off.yaml', 'transports: { http: { enabled: false } }');
        const cfg = load({ enableMcpServer: true, mcpTransports: [{ protocol: 'Http', port: 10014 }, { protocol: 'WS', port: 10013 }] },
            { BLZ_MCP_CONFIG_FILE: file });
        expect(ports(cfg)).toEqual({ webSocket: 10013 });
    });

    test('config.mcpConfigFile (dev servers) works too', () => {
        const file = writeFile('dev.yaml', 'enabled: true');
        expect(load({ mcpConfigFile: file }).enabled).toBe(true);
    });

    test('missing file → error naming the variable and the path', () => {
        expect(() => load({}, { blz_MsOrders_mcpConfigFile: path.join(tmp, 'nope.yaml') }))
            .toThrow(/blz_MsOrders_mcpConfigFile points to ".*nope\.yaml", which can't be read/);
    });

    test('unparseable file → error', () => {
        const file = writeFile('broken.yaml', 'a: [1, 2');
        expect(() => load({}, { BLZ_MCP_CONFIG_FILE: file })).toThrow(/broken\.yaml" is not valid YAML\/JSON/);
    });
});

describe('port validation (only when enabled)', () => {
    test('duplicated port', () => {
        expect(() => load({ enableMcpServer: true, mcpTransports: [{ protocol: 'Http', port: 10012 }, { protocol: 'WS', port: 10012 }] }))
            .toThrow(/both use port 10012/);
    });

    test('a derived port colliding with an explicit one is caught too', () => {
        expect(() => load({ enableMcpServer: true, mcpServerPort: 9080, mcpTransports: [{ protocol: 'Http SSE' }, { protocol: 'WS', port: 9080 }] }))
            .toThrow(/both use port 9080/);
    });

    test('the REST port', () => {
        expect(() => load({ enableMcpServer: true, mcpTransports: [{ protocol: 'Http', port: 9012 }] }))
            .toThrow(/transports\.http uses port 9012, which is the system's REST port/);
    });

    test('invalid port (e.g. an unset $VAR)', () => {
        expect(() => load({}, { BLZ_MCP_CONFIG: 'enabled: true\ntransports: { http: { port: $UNSET_PORT } }' }))
            .toThrow(/transports\.http\.port must be an integer/);
    });

    test('no explicit port and no base to derive it from', () => {
        expect(() => loadEmbeddedMcpConfig({ name: 'X', enableMcpServer: true }, { env: {} })).toThrow(/has no port/);
    });

    test('restPort option overrides systemConfig.port', () => {
        expect(ports(loadEmbeddedMcpConfig({ name: 'X', enableMcpServer: true }, { env: {}, restPort: 3000 }))).toEqual({ httpSse: 4000 });
    });
});

describe('per-transport port env vars (blz_<System>_mcpHttpPort / _mcpHttpSsePort / _mcpWsPort)', () => {
    const BUILD = { enableMcpServer: true, mcpTransports: '[{"protocol":"Http","port":9081}]' };

    test('override the BuildConfig port of that transport', () => {
        expect(ports(load(BUILD, { blz_MsOrders_mcpHttpPort: '9500' }))).toEqual({ http: 9500 });
    });

    test('win over the inline and file documents', () => {
        const file = writeFile('ports.yaml', 'transports: { http: { port: 9600 } }');
        expect(ports(load(BUILD, { BLZ_MCP_CONFIG_FILE: file, BLZ_MCP_CONFIG: 'transports: { http: { port: 9700 } }', blz_MsOrders_mcpHttpPort: '9500' })))
            .toEqual({ http: 9500 });
    });

    test('add a transport the BuildConfig did not have, keeping the others', () => {
        expect(ports(load(BUILD, { blz_MsOrders_mcpWsPort: '9083', blz_MsOrders_mcpHttpSsePort: '9082' })))
            .toEqual({ http: 9081, httpSse: 9082, webSocket: 9083 });
    });

    test('turn the server on with no MCP in the BuildConfig', () => {
        const cfg = load({}, { blz_MsOrders_mcpHttpPort: '9081' });
        expect(cfg.enabled).toBe(true);
        expect(ports(cfg)).toEqual({ http: 9081 });
    });

    test('an explicit enabled: false still wins', () => {
        expect(load({}, { blz_MsOrders_mcpHttpPort: '9081', BLZ_MCP_CONFIG: 'enabled: false' }).enabled).toBe(false);
    });

    test('"false" / "off" turn that transport off; empty is ignored', () => {
        const cfg = load({ enableMcpServer: true, mcpTransports: [{ protocol: 'Http', port: 9081 }, { protocol: 'WS', port: 9083 }] },
            { blz_MsOrders_mcpWsPort: 'off', blz_MsOrders_mcpHttpPort: '' });
        expect(ports(cfg)).toEqual({ http: 9081 });
        expect(load({}, { blz_MsOrders_mcpHttpPort: 'false' }).enabled).toBe(false);
    });

    test('read from the system config too (BlzConfig passthrough) and resolve ${VAR}', () => {
        expect(ports(load({ mcpHttpPort: '${MCP_PORT}' }, { MCP_PORT: '9900' }))).toEqual({ http: 9900 });
        expect(ports(load({ mcpHttpPort: 9901 }))).toEqual({ http: 9901 });
    });

    test('only the own system\'s vars count', () => {
        expect(load({}, { blz_MsOther_mcpHttpPort: '9081' }).enabled).toBe(false);
    });

    test('invalid value → error naming the variable', () => {
        expect(() => load({}, { blz_MsOrders_mcpHttpPort: 'abc' })).toThrow(/blz_MsOrders_mcpHttpPort must be a port number/);
        expect(() => load({}, { blz_MsOrders_mcpWsPort: '70000' })).toThrow(/blz_MsOrders_mcpWsPort/);
    });

    test('still validated against the REST port', () => {
        expect(() => load({}, { blz_MsOrders_mcpHttpPort: '9012' })).toThrow(/REST port/);
    });
});

describe('host env var (blz_<System>_mcpHost)', () => {
    const hosts = (cfg) => Object.fromEntries(Object.entries(cfg.transports).map(([k, t]) => [k, t.host]));
    const BUILD = { enableMcpServer: true, mcpTransports: [{ protocol: 'Http', port: 9081, host: '127.0.0.1' }, { protocol: 'WS', port: 9083 }] };

    test('sets the host of every active transport, over the BuildConfig host', () => {
        expect(hosts(load(BUILD, { blz_MsOrders_mcpHost: '0.0.0.0' }))).toEqual({ http: '0.0.0.0', webSocket: '0.0.0.0' });
    });

    test('also applies to transports added by the port vars and to the default transport', () => {
        expect(hosts(load({}, { blz_MsOrders_mcpHttpPort: '9081', blz_MsOrders_mcpHost: '10.0.0.5' }))).toEqual({ http: '10.0.0.5' });
        expect(hosts(load({ enableMcpServer: true }, { blz_MsOrders_mcpHost: '10.0.0.5' }))).toEqual({ httpSse: '10.0.0.5' });
    });

    test('does not turn the server on by itself; empty is ignored', () => {
        expect(load({}, { blz_MsOrders_mcpHost: '0.0.0.0' }).enabled).toBe(false);
        expect(hosts(load(BUILD, { blz_MsOrders_mcpHost: '' }))).toEqual({ http: '127.0.0.1', webSocket: '0.0.0.0' });
    });

    test('read from the system config too and resolve ${VAR}', () => {
        expect(hosts(load({ ...BUILD, mcpHost: '${POD_IP}' }, { POD_IP: '10.1.2.3' }))).toEqual({ http: '10.1.2.3', webSocket: '10.1.2.3' });
    });

    test('IPv6 is accepted; a URL or host:port is rejected', () => {
        expect(hosts(load(BUILD, { blz_MsOrders_mcpHost: '::' }))).toEqual({ http: '::', webSocket: '::' });
        expect(() => load(BUILD, { blz_MsOrders_mcpHost: 'http://x' })).toThrow(/blz_MsOrders_mcpHost must be a host/);
        expect(() => load(BUILD, { blz_MsOrders_mcpHost: 'localhost:9081' })).toThrow(/blz_MsOrders_mcpHost/);
    });
});

describe('normalizeTransports', () => {
    test('empty values → undefined', () => {
        expect(normalizeTransports(undefined)).toBeUndefined();
        expect(normalizeTransports('')).toBeUndefined();
    });

    test('map form passes through; `true` / null mean "on, all defaults"', () => {
        expect(normalizeTransports({ httpSse: true, webSocket: null })).toEqual({ httpSse: {}, webSocket: {} });
    });
});
