#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0

// Must run before any other require() — OTel auto-instrumentation (mongodb/
// redis/http/ws) only patches a module if the SDK starts before that module
// is first required. No-op unless TELEMETRY_ADAPTER=otel. This process
// builds an in-process AiGateway below (see AiGatewayBuilder), so this is
// also the one place the SDK is started for that gateway instance —
// OtelTelemetryAdapter/OtelSdkSingleton tolerate being initialized again
// later without double-starting it.
require('../blz-ai-gateway/infraestructure/output/telemetry/OtelSdkSingleton.js')
  .startFromEnv({ serviceName: 'blz-agent-server' });

const AgentServerBuilder = require('./infraestructure/build/AgentServerBuilder.js');
const AgentServerStdioAdapter = require('../blz-ai-gateway/infraestructure/input/agentServer/AgentServerStdioAdapter.js');
const AiGatewayBuilder = require('../blz-ai-gateway/infraestructure/build/AiGatewayBuilder.js');
const AiExecutionService = require('../blz-ai-gateway/application/facade/AiExecutionService.js');

async function main() {
  const agentServerConfig = JSON.parse(process.env.AGENT_SERVER_CONFIG);
  const mongoDbConnection = JSON.parse(process.env.MONGODB_CONNECTION);
  const redisConnection = JSON.parse(process.env.REDIS_CONNECTION);
  const aiCredentials = JSON.parse(process.env.AI_CREDENTIALS || '[]');

  if (!agentServerConfig) {
    console.error('[server] Missing AGENT_SERVER_CONFIG environment variable');
    process.exit(1);
  }

  if (!mongoDbConnection) {
    console.error('[server] Missing MONGODB_CONNECTION environment variable');
    process.exit(1);
  }

  if (!redisConnection) {
    console.error('[server] Missing REDIS_CONNECTION environment variable');
    process.exit(1);
  }

  

  // Config for AgentServer (agent, task, state repositories)
  const agentConfig = {
    "persistence": {
      "usecases": {
        "agent": { "adapter": "mongodb", "collection": "AgentConfigs"  },
        "task":  { "adapter": "redis",   "prefix":     "agent:tasks:"  },
        "state": { "adapter": "redis",   "prefix":     "agent:state:"  }
      },
      "connections": {
        "mongodb": mongoDbConnection,
        "redis":   redisConnection
      }
    },
    "telemetry": {
      "adapter":     process.env.TELEMETRY_ADAPTER || "noop",
      "serviceName": "blz-agent-server"
    }
  };

  // Config for AiGateway (all gateway usecases)
  const gatewayConfig = {
    "persistence": {
      "usecases": {
        "document":      { "adapter": "mongodb", "collection": "GatewayConnections"   },
        "approval":      { "adapter": "redis",   "prefix":     "gw:approvals:"        },
        "conversation":  { "adapter": "mongodb", "prefix":     "Gateway"              },
        "session":       { "adapter": "redis",   "prefix":     "gw:sessions:mcp:"     },
        "trace":         { "adapter": "redis",   "prefix":     "gw:traces:"           },
        "mcp":           { "adapter": "mongodb", "collection": "GatewayMcp"           },
        "authorization": { "adapter": "mongodb", "collection": "GatewayAuthorization" }
      },
      "connections": {
        "mongodb": mongoDbConnection,
        "redis":   redisConnection
      }
    },
    "aiCredentials": aiCredentials,
    "telemetry": {
      "adapter":     process.env.TELEMETRY_ADAPTER || "noop",
      "serviceName": "blz-agent-server"
    }
  };

  const aiGateway = await (new AiGatewayBuilder()).build({ config: gatewayConfig });
  const executionService = new AiExecutionService({ aiGateway });
  const agentServer = await (new AgentServerBuilder()).build({ executionService, config: agentConfig });

  const adapter = new AgentServerStdioAdapter({
    agentServer: agentServer,
    name: 'blz-agent-server',
    version: '1.0.3'
  });

  await adapter.start();
}

main().catch(err => {
  console.error('[server] Fatal error:', err);
  process.exit(1);
});