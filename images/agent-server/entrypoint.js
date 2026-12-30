#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const yaml = require('js-yaml');
const ai = require('./beesion-ai.js');

/**
 * blz-agent-server — thin client container.
 *
 * All configuration (gateway connection, persistence, inbound transports)
 * comes from a single mounted agent-server.config.yaml — never baked into
 * the image (see config/ for an example).
 * $VAR placeholders inside that file are resolved from this container's own
 * env vars — AgentServerFactory does this internally (Helpers.resolveEnvDeep), so this entrypoint doesn't
 * need to parse or build the config object itself, only load the YAML file
 * and hand it off as-is.
 *
 * Runs only AgentServer (agent config + task state + the LLM orchestration
 * loop) — it does NOT embed its own AiGateway. All LLM/MCP/trace/approval
 * concerns are delegated over the network to an already deployed
 * blz-ai-gateway, via the config file's `gateway:` block.
 */
async function main() {
  const configPath = process.env.AGENT_SERVER_CONFIG_PATH || '/config/agent-server.config.yaml';

  if (!fs.existsSync(configPath)) {
    console.error(`[entrypoint] Config file not found: ${configPath} (mount it as a volume — set AGENT_SERVER_CONFIG_PATH to override the path)`);
    process.exit(1);
  }

  const config = yaml.load(fs.readFileSync(configPath, 'utf8'));
  await (new ai.AgentServerBuilder()).build({ config });
  console.log(`[entrypoint] blz-agent-server ready (config: ${configPath})`);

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
