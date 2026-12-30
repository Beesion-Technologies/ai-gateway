#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const yaml = require('js-yaml');
const ai = require('./beesion-ai.js');

/**
 * blz-mcp-restserver — REST→MCP bridge container.
 *
 * All configuration (persistence, inbound transports, and the REST services
 * to expose as MCP tools) comes from a single mounted YAML file — never
 * baked into the image — plus an optional top-level `services:` array.
 * $VAR placeholders inside that file are resolved from this container's own
 * env vars — McpRestServerFactory does this internally (Helpers.resolveEnvDeep), so this entrypoint doesn't
 * need to parse or build the config object itself, only load the YAML file
 * and hand it off as-is.
 *
 * REST services are registered at boot from `config.services` — there is no
 * network API for this (unlike blz-agent-server's POST /agents/load), so
 * it has to happen here, once, when the container starts. Each entry's
 * `transformConfig` can be inline, or — since a real transform config can run
 * hundreds of lines — a `transformConfigPath` pointing at its own mounted file instead.
 */
async function main() {
  const configPath = process.env.MCP_RESTSERVER_CONFIG_PATH || '/config/mcp-restserver.config.yaml';

  if (!fs.existsSync(configPath)) {
    console.error(`[entrypoint] Config file not found: ${configPath} (mount it as a volume — set MCP_RESTSERVER_CONFIG_PATH to override the path)`);
    process.exit(1);
  }

  const config = yaml.load(fs.readFileSync(configPath, 'utf8'));
  const mcpRestServer = await (new ai.McpRestServerBuilder()).build({ config });

  for (const service of config.services || []) {
    try {
      const { transformConfigPath, ...svc } = service;
      if (transformConfigPath) {
        svc.transformConfig = yaml.load(fs.readFileSync(transformConfigPath, 'utf8'));
      }
      await mcpRestServer.registerService(svc);
      console.log(`[entrypoint] Registered service: ${svc.name}`);
    } catch (err) {
      console.error(`[entrypoint] Error registering service "${service.name}":`, err.message);
    }
  }

  console.log(`[entrypoint] blz-mcp-restserver ready (config: ${configPath})`);

  const shutdown = (signal) => {
    console.log(`[entrypoint] Received ${signal}, shutting down`);
    process.exit(process.exitCode ?? 0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Last resort, for an error nobody handled: one request's failed promise must not end the calls of everybody
// else. After an exception the state is unknown: it ends, in order, and the orchestrator starts another one.
process.on('unhandledRejection', (err) => console.error('[entrypoint] Unhandled rejection:', err));
process.on('uncaughtException', (err) => {
  console.error('[entrypoint] Uncaught exception, shutting down:', err);
  process.exitCode = 1;
  if (!process.emit('SIGTERM')) process.exit(1);
});

main().catch(err => {
  console.error('[entrypoint] Fatal error:', err);
  process.exit(1);
});
