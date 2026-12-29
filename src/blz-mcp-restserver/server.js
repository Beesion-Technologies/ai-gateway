#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// Must run before any other require() — OTel auto-instrumentation (mongodb/
// redis/axios/http) only patches a module if the SDK starts before that
// module is first required. No-op unless TELEMETRY_ADAPTER=otel.
require('../blz-ai-gateway/infraestructure/output/telemetry/OtelSdkSingleton.js')
  .startFromEnv({ serviceName: 'blz-mcp-restserver' });

const McpRestServerBuilder = require('./infraestructure/build/McpRestServerBuilder.js');
const McpServerStdioAdapter = require('../blz-ai-gateway/infraestructure/input/mcpServer/McpServerStdioAdapter.js');

async function main() {
  try {
    const mongoDbConnection = 
    
    JSON.parse(process.env.MONGODB_CONNECTION);
    const redisConnection = JSON.parse(process.env.REDIS_CONNECTION);
    const timeout = process.env.REST_SERVER_TIMEOUT ? parseInt(process.env.REST_SERVER_TIMEOUT) : 120000;
    const prefix = process.env.REST_SERVER_PREFIX || 'McpRestServer';

    if (!mongoDbConnection) {
      console.error('[server] Missing MONGODB_CONNECTION environment variable');
      process.exit(1);
    }

    if (!redisConnection) {
      console.error('[server] Missing REDIS_CONNECTION environment variable');
      process.exit(1);
    }
    const config = {
      "server": {
        "prefix": prefix,
        "timeout": timeout
      },
      "persistence": {
        "usecases": {
          "service":  { "adapter": "mongodb", "collection": process.env.MCP_SERVICE_COLLECTION  || "McpServices"  },
          "tool":     { "adapter": "mongodb", "collection": process.env.MCP_TOOL_COLLECTION     || "McpTools"     },
          "prompt":   { "adapter": "mongodb", "collection": process.env.MCP_PROMPT_COLLECTION   || "McpPrompts"   },
          "resource": { "adapter": "mongodb", "collection": process.env.MCP_RESOURCE_COLLECTION || "McpResources" },
          "session":  { "adapter": "redis",   "prefix":     process.env.MCP_SESSION_PREFIX      || "mcp:sessions:" }
        },
        "connections": {
          "mongodb": mongoDbConnection,
          "redis": redisConnection
        }
      },
      "telemetry": {
        "adapter": process.env.TELEMETRY_ADAPTER || "noop",
        "serviceName": "blz-mcp-restserver"
      }
    }

    const mcpRestServer = await (new McpRestServerBuilder()).build({ config });
    const adapter = new McpServerStdioAdapter({
      mcpServer: mcpRestServer,
      name: 'blz-mcp-restserver',
      version: '1.0.7'
    });

    await adapter.start();
  } catch (err) {
    console.error('[server] Fatal error during initialization:', err);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('[server] Fatal error:', err);
  process.exit(1);
});