// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../blz-ai-gateway/application/helper/Log.js').get('GatewayClientBuilder');

const GatewayClient        = require('../../application/GatewayClient.js');
const GatewayClientFactory = require('./GatewayClientFactory.js');
const McpGatewayBuilder    = require('../../../blz-ai-gateway/infraestructure/build/McpGatewayBuilder.js');
const TelemetryResolver    = require('../../../blz-ai-gateway/infraestructure/build/TelemetryResolver.js');
const UpstreamError        = require('../../../blz-ai-gateway/application/helper/UpstreamError.js');
const Helpers              = require('@blazedpath/commons').Helpers;

/**
 * GatewayClientBuilder — reads gateway-client.config.yaml and builds a GatewayClient.
 *
 * Config shape:
 *   gateway:
 *     host:         localhost
 *     wsPort:       5003
 *     httpPort:     5001
 *     ssePort:      5002
 *     transport:    websocket
 *     name:         "workspace/solution"
 *     username:     test-admin
 *     password:     $BLZ_AI_GATEWAY_TEST_ADMIN_PASSWORD
 *     timeout:      30000
 *     pingInterval: 60000
 *
 *   telemetry:                 # optional — defaults to { adapter: 'noop' }
 *     adapter: otel            # noop | otel
 *     serviceName: mcp-restserver-local
 */

/**
 * Dispatches incoming MCP requests from the gateway to the local McpGateway.
 *
 * @param {object} localMcpGateway
 * @param {object} msg - { method, params }
 * @param {object} [telemetry] - ITelemetryAdapter.
 *   Only 'tools/call' opens a span: it's the one case where `params.traceparent`
 *   (forwarded by McpWebSocketReverseClient.callTool, the gateway-side counterpart
 *   of this relay) carries the caller's active trace across the process boundary.
 */
async function _dispatchMcp(localMcpGateway, msg, telemetry = null) {
    const { method, params = {} } = msg;
    switch (method) {

        case 'tools/list': {
            const names = await localMcpGateway.listConnectionNames();
            const allTools = [];
            for (const name of names) {
                try {
                    let cursor = null;
                    do {
                        const result = await localMcpGateway.listTools(name, { cursor });
                        allTools.push(...(result.tools ?? []));
                        cursor = result.nextCursor;
                    } while (cursor);
                } catch (e) {
                    log.warn(`tools/list failed for "${name}": ${e.message}`);
                }
            }
            return { tools: allTools };
        }

        case 'tools/call': {
            // Confirms the reverse-relay tools/call actually arrived here (from
            // ai-gateway, over the /sessions socket) before being forwarded to
            // the locally-spawned mcp-restserver over stdio — useful to see live
            // without needing a breakpoint, e.g. for configDir: 'dockerAndMcpLocal'
            // where ai-gateway itself runs in a container and can't be debugged
            // from this process.
            log.info(`tools/call received → ${params.name}`);
            if (log.isLevelEnabled('debug')) log.debug(`tools/call arguments → ${params.name}`, { arguments: params.arguments ?? {} });

            // Joins the caller's trace (was the
            // one hop left dark: the gateway's tool.call span already carries a
            // traceparent, but nothing on this side opened a child span for the
            // work actually done here). No-op without telemetry configured.
            const span = telemetry?.startSpan('tool.call', { 'tool.name': params.name, 'tool.side': 'local' }, params.traceparent ?? null);
            try {
                const result = await localMcpGateway.callTool(params.name, params.arguments ?? {});
                span?.setAttribute('tool.is_error', !!result?.isError);
                span?.setStatus(result?.isError ? 'ERROR' : 'OK');
                span?.end();
                return result;
            } catch (err) {
                span?.recordException(err);
                span?.setStatus('ERROR');
                span?.end();
                // Upstream HTTP error → MCP `isError` result with `_meta.upstream`
                // (see UpstreamError.toMcpResult), as the MCP spec wants.
                if (err instanceof UpstreamError) return err.toMcpResult();
                throw err;
            }
        }

        case 'resources/list': {
            const names = await localMcpGateway.listConnectionNames();
            const all = [];
            for (const name of names) {
                try {
                    let cursor = null;
                    do {
                        const result = await localMcpGateway.listResources(name, { cursor });
                        all.push(...(result.resources ?? []));
                        cursor = result.nextCursor;
                    } while (cursor);
                } catch (e) {
                    log.warn(`resources/list failed for "${name}": ${e.message}`);
                }
            }
            return { resources: all };
        }

        case 'resources/read':
            return localMcpGateway.readResource(params.uri);

        case 'prompts/list': {
            const names = await localMcpGateway.listConnectionNames();
            const all = [];
            for (const name of names) {
                try {
                    let cursor = null;
                    do {
                        const result = await localMcpGateway.listPrompts(name, { cursor });
                        all.push(...(result.prompts ?? []));
                        cursor = result.nextCursor;
                    } while (cursor);
                } catch (e) {
                    log.warn(`prompts/list failed for "${name}": ${e.message}`);
                }
            }
            return { prompts: all };
        }

        case 'prompts/get':
            return localMcpGateway.getPrompt(params.name, params.arguments ?? {});

        case 'ping':
            return {};

        default:
            throw new Error(`[GatewayClient] Unknown MCP method: "${method}"`);
    }
}

module.exports = class GatewayClientBuilder {

    async build({ config } = {}) {
        const cfg = Helpers.resolveEnvDeep(config ?? {});
        const gf  = new GatewayClientFactory(cfg);

        const rpcTransport     = gf.buildRpcTransport();
        const sessionTransport = gf.buildSessionTransport();
        const telemetry        = await TelemetryResolver.build(cfg.telemetry ?? {});

        // ── Local MCP gateway ─────────────────────────────────────────────────
        let localMcpGateway = null;
        if (cfg.mcpServers && Object.keys(cfg.mcpServers).length > 0 && sessionTransport) {
            // No local RBAC: these are the user's own MCP servers, reached only through
            // the cloud gateway (websocket-reverse), which already authorizes every
            // tool call by role before forwarding it here. Building an AccessPolicy
            // would also require persistence.usecases.authorization in the client
            // config and, with no roles loaded, deny every call.
            localMcpGateway = await new McpGatewayBuilder().build({
                config: { mcpServers: cfg.mcpServers, persistence: cfg.persistence },
                accessPolicy: false
            });

            for (const name of Object.keys(cfg.mcpServers)) {
                try {
                    await localMcpGateway.refreshConnection(name);
                    log.info(`Local MCP server "${name}" registered ✔`);
                } catch (err) {
                    log.error(
                        `ERROR registering local MCP server "${name}": ${err.message}`, { err }
                    );
                }
            }

            sessionTransport.onIncoming((msg) => _dispatchMcp(localMcpGateway, msg, telemetry));
        }

        return new GatewayClient({ rpcTransport, sessionTransport, localMcpGateway, telemetry });
    }
};