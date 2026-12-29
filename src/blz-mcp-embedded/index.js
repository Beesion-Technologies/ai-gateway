// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../blz-ai-gateway/application/helper/Log.js').get('blz-mcp-embedded');

// Everything startEmbeddedMcpServer needs (McpRestServer, the MCP SDK, ws) is required inside
// it, and loadEmbeddedMcpConfig loads no transport either, so buildSwaggerFromFunctions and
// the config loader stay cheap for systems that never start an MCP server.

/**
 * Builds the Auth B config McpRestServer.registerService() expects, from the
 * simplified { type, value } shape the BuildConfig UI collects (CmpBuildConfig.js).
 *
 * - apiKey : fixed 'X-Api-Key' header, value as-is.
 * - bearer : value is the raw token.
 * - basic  : value is 'username:password'.
 *
 * @param {{type: 'apiKey'|'bearer'|'basic', value: string}|null|undefined} mcpAuth
 * @returns {object|null}
 */
function toServiceAuth(mcpAuth) {
  // Production burns thread BuildConfig values through as environment variables
  // (see BlzConfig's generic blz_<systemName>_<field> passthrough), so an object
  // field like mcpAuth may arrive JSON-stringified rather than as a real object.
  if (typeof mcpAuth === 'string') {
    try { mcpAuth = JSON.parse(mcpAuth); } catch { return null; }
  }
  if (!mcpAuth || !mcpAuth.type) return null;
  switch (mcpAuth.type) {
    case 'bearer': return { type: 'bearer', token: mcpAuth.value };
    case 'apiKey': return { type: 'apikey', header: 'X-Api-Key', value: mcpAuth.value };
    case 'basic': {
      const [username, password] = String(mcpAuth.value || '').split(':');
      return { type: 'basic', username, password };
    }
    default: return null;
  }
}

const ROUTING_TYPE_TO_SCHEMA_TYPE = {
  string: 'string', integer: 'integer', decimal: 'number', boolean: 'boolean',
  datetime: 'string', date: 'string', time: 'string'
};

/**
 * Synthesizes a minimal OpenAPI-shaped doc from a system's `buildSystem.functions`
 * map — enough for Transformers.compile() to derive MCP tools from it (path/query/
 * header parameters only, matching the declarative `routing.parameters` shape every
 * generated system already has).
 *
 * Used for system types (currently: WebFrontend/MobileApp BFFs) that don't build a
 * real swagger doc the way Microservice does — mirrors the same trick blz-commons's
 * builder already uses to give ProcessEngine's fixed routes a swagger shadow.
 *
 * Known limitation: `routing.parameters` only describes path/query/header params,
 * never a request body, so a synthesized operation never declares `requestBody` —
 * a route whose behavior depends on its POST body payload (rather than only on
 * path/query/header params) won't have that payload reflected in its MCP tool's
 * inputSchema.
 *
 * @param {Record<string, {name: string, routing?: {path: string, method: string, parameters?: Array}}>} functions
 * @returns {{ paths: object }}
 */
function buildSwaggerFromFunctions(functions) {
  const paths = {};
  for (const fn of Object.values(functions || {})) {
    if (!fn.routing) continue;
    const parameters = (fn.routing.parameters || [])
      .filter(p => ['Path', 'Query', 'Header'].includes(p.in))
      .map(p => ({
        name: p.name,
        in: p.in.toLowerCase(),
        required: p.in === 'Path',
        schema: { type: ROUTING_TYPE_TO_SCHEMA_TYPE[p.type] || (String(p.type || '').startsWith('list') ? 'array' : 'string') }
      }));
    paths[fn.routing.path] = paths[fn.routing.path] || {};
    paths[fn.routing.path][fn.routing.method.toLowerCase()] = {
      operationId: fn.name,
      summary: fn.name,
      parameters
    };
  }
  return { paths };
}

/** Canonical transport key → the transport name AiGateway's McpGatewayBuilder registers. */
const GATEWAY_TRANSPORT = { http: 'http', httpSse: 'httpsse', webSocket: 'websocket' };

/**
 * Logs a ready-to-paste connection descriptor for this system's embedded MCP
 * server, using the transport keys McpGatewayBuilder actually registers
 * ('http'/'httpsse'/'websocket' — NOT the 'sse'/'ws' shown in
 * McpConnectionsConfigParser's stale doc comments). AiGateway is a pull model:
 * it is always the one that dials out to a registered connection's url
 * (ConnectionService.getClient() -> transport client -> client.connect()),
 * whether that connection was declared in AiGateway's own startup config
 * (mcpServers/mcpConnections, auto-wired at boot) or added later via its admin
 * API. Either way, nothing needs to be pushed from here — this is purely
 * informational for whoever maintains that gateway config.
 *
 * @param {object} opts
 * @param {string} opts.systemName
 * @param {'http'|'httpSse'|'webSocket'} opts.transport - Canonical transport key.
 * @param {string} opts.mcpUrl - This process's own MCP connect URL.
 * @param {string} [opts.gatewayPrefix]
 */
function logGatewayConnectionDescriptor({ systemName, transport, mcpUrl, gatewayPrefix }) {
  const descriptor = {
    name: systemName,
    transport: GATEWAY_TRANSPORT[transport],
    url: mcpUrl,
    prefix: gatewayPrefix || systemName
  };
  log.info(`To register "${systemName}" with an AiGateway, add to its mcpConnections config:\n` + JSON.stringify(descriptor));
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Starts an embedded MCP server for a generated system (microservice, BFF,
 * process-engine, runtime-process-engine), running side-by-side with that
 * system's own REST hapi server in the same process.
 *
 * Reuses the existing Swagger→MCP bridge (McpRestServer/Transformers) as-is:
 * the system's own in-memory swagger doc is registered directly (no self-HTTP
 * fetch), and MCP tool calls are executed as loopback HTTP calls back into the
 * system's own REST routes on `baseUrl` — so every tool call re-enters the
 * exact same route, auth check, param validation, and business logic a normal
 * REST call would, with nothing duplicated.
 *
 * No MongoDB/Redis is required: tools are re-derived from the passed-in
 * swagger doc on every call to this function, so nothing needs to survive a
 * process restart. The same McpRestServer — tools, inbound authentication,
 * trusted callers, telemetry — is shared across every transport; only the
 * listener (and its host/port) differs. Here `transports.http` is the MCP
 * JSON-RPC transport (McpServerHttpAdapter), not blz-mcp-restserver's admin API.
 *
 * Two call shapes:
 *
 *   - `config` — the canonical config from loadEmbeddedMcpConfig(). Used by current startups.
 *   - legacy `port` / `transports` / `auth` / `gatewayPrefix` — what startups
 *     generated before the canonical config pass. They are run through
 *     loadEmbeddedMcpConfig() too, so the env/volume overrides
 *     (`blz_<System>_mcpConfig[File]`, `BLZ_MCP_CONFIG[_FILE]`) apply to those
 *     systems as soon as they run on this version of commons.
 *
 * Either way, an `enabled: false` from the config (e.g. an env override) means
 * nothing is started.
 *
 * @param {object}        opts
 * @param {string}        opts.systemName    - Used as the MCP tool name prefix.
 * @param {object}        opts.swagger       - This system's own in-memory Swagger/OpenAPI doc.
 * @param {string}        opts.baseUrl       - Base URL of this system's own REST server (loopback).
 * @param {object}        [opts.config]      - Canonical config (loadEmbeddedMcpConfig()).
 * @param {number}        [opts.port]        - Legacy: base port (default REST port + 1000).
 * @param {{type: 'apiKey'|'bearer'|'basic', value: string}|string} [opts.auth] - Legacy: loopback credential (`mcpAuth`).
 * @param {('sse'|'websocket')[]|string} [opts.transports] - Legacy: `mcpTransports`.
 * @param {string}        [opts.gatewayPrefix]  - Legacy: prefix shown in the logged AiGateway descriptor.
 * @param {string}        [opts.resourcesPath] - Folder whose .md files are published as MCP resources
 *   (blz: the system's Resources/McpResources; optional index.yaml with titles/descriptions). See McpFolderContent.js.
 * @param {string}        [opts.promptsPath]   - Folder whose .md files (YAML frontmatter + Handlebars body)
 *   are published as MCP prompts (blz: Resources/McpPrompts). See McpFolderContent.js.
 * @returns {Promise<{ mcpRestServer: import('../blz-mcp-restserver/application/McpRestServer.js')|null, servers: Array<{ transport: 'http'|'httpSse'|'webSocket', adapter: { start: Function, stop: Function }, host: string, port: number, docsUrl: string|null }> }>}
 *   `mcpRestServer` is null and `servers` empty when the config says `enabled: false`.
 * @throws {Error} Invalid config, or a listener that can't start (e.g. port in use) — the
 *   listeners already started are closed first.
 */
async function startEmbeddedMcpServer({ systemName, swagger, baseUrl, config, port, auth, transports, gatewayPrefix, resourcesPath, promptsPath }) {
  const { loadEmbeddedMcpConfig } = require('./EmbeddedMcpConfig.js');
  const restPort = Number(new URL(baseUrl).port || 80);

  if (!config) {
    config = loadEmbeddedMcpConfig({
      name: systemName,
      enableMcpServer: true, // the legacy caller only gets here when it is enabled
      mcpServerPort: port,
      mcpTransports: transports,
      mcpAuth: auth,
      mcpGatewayPrefix: gatewayPrefix
    }, { restPort });
  }
  if (!config.enabled) {
    log.info(`${systemName}: MCP server disabled by configuration`);
    return { mcpRestServer: null, servers: [] };
  }

  const McpRestServer = require('../blz-mcp-restserver/application/McpRestServer.js');
  const AuthResolver = require('../blz-mcp-restserver/application/helper/AuthResolver.js');
  const AuthenticationResolver = require('../blz-ai-gateway/infraestructure/build/AuthenticationResolver.js');
  const TelemetryResolver = require('../blz-ai-gateway/infraestructure/build/TelemetryResolver.js');
  const { startMcpTransports } = require('../blz-ai-gateway/infraestructure/build/McpServerTransportsStarter.js');
  const Helpers = require('@blazedpath/commons').Helpers;
  const InMemoryEntityRepository = require('./InMemoryEntityRepository.js');
  const { loadResources, loadPrompts } = require('./McpFolderContent.js');

  const warn = (msg) => log.warn(`${systemName}: ${msg}`);
  const resourceRepository = new InMemoryEntityRepository({ key: 'uri' });
  const promptRepository = new InMemoryEntityRepository();
  await resourceRepository.saveMany(loadResources(resourcesPath, { warn }));
  await promptRepository.saveMany(loadPrompts(promptsPath, { warn }));

  const authenticationService = AuthenticationResolver.build(config.authentication ?? {});
  const mcpRestServer = new McpRestServer({
    serviceRepository: new InMemoryEntityRepository(),
    toolRepository: new InMemoryEntityRepository(),
    resourceRepository,
    promptRepository,
    authResolver: new AuthResolver(),
    authenticationService,
    trustedCallerUsernames: config.security?.trustedCallerUsernames ?? [],
    // A system's embedded MCP server is a standard MCP server: tools are published without the
    // '{systemName}__' prefix (an AI Gateway registering it adds its own prefix).
    standaloneService: systemName,
    telemetry: await TelemetryResolver.build(config.telemetry ?? {}),
    timeout: config.server?.timeout,
    helpers: Helpers
  });

  await mcpRestServer.registerService({
    name: systemName,
    swaggerUrl: swagger,
    baseUrl,
    auth: toServiceAuth(config.service?.auth),
    transformConfig: { bodyEnvelope: false }
  });

  const resourcesCount = (await resourceRepository.search({ limit: 1 })).total;
  const promptsCount = (await promptRepository.search({ limit: 1 })).total;
  if (resourcesCount || promptsCount) log.info(`${systemName} MCP: ${resourcesCount} resource(s), ${promptsCount} prompt(s)`);

  const listeners = await startMcpTransports({ mcpServer: mcpRestServer, transports: config.transports, name: systemName });

  if (!authenticationService) {
    const exposed = listeners.filter(l => !LOOPBACK_HOSTS.has(l.host)).map(l => `${l.key} (${l.host}:${l.port})`);
    if (exposed.length)
      log.warn(`${systemName}: MCP transport(s) ${exposed.join(', ')} accept connections without authentication — configure mcpAuthentication (or "authentication" in the MCP config) to protect them`);
  }

  const servers = listeners.map(({ key, host, port: listenPort, adapter }) => {
    // Every adapter ships a built-in browser docs page for its wire protocol
    // (AsyncAPI for WebSocket, Swagger/OpenAPI for HTTP and SSE) — same pages the
    // standalone blz-mcp-restserver deployments expose — unless switched off.
    const cfg = config.transports[key] ?? {};
    const isWebSocket = key === 'webSocket';
    const docsEnabled = isWebSocket ? (cfg.asyncapi?.enabled ?? true) : (cfg.swagger?.enabled ?? true);
    const docsUrl = docsEnabled ? `http://localhost:${listenPort}/${isWebSocket ? 'asyncapi' : 'swagger'}` : null;
    if (docsUrl) log.info(`${systemName} MCP docs (${key}): ${docsUrl}`);

    logGatewayConnectionDescriptor({
      systemName,
      transport: key,
      mcpUrl: `${isWebSocket ? 'ws' : 'http'}://localhost:${listenPort}/mcp`,
      gatewayPrefix: config.service?.gatewayPrefix
    });

    return { transport: key, adapter, host, port: listenPort, docsUrl };
  });

  return { mcpRestServer, servers };
}

/** See EmbeddedMcpConfig.js. Lazy, like everything else here. */
function loadEmbeddedMcpConfig(systemConfig, opts) {
  return require('./EmbeddedMcpConfig.js').loadEmbeddedMcpConfig(systemConfig, opts);
}

module.exports = { startEmbeddedMcpServer, buildSwaggerFromFunctions, loadEmbeddedMcpConfig };
