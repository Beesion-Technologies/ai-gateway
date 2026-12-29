# Beesion AI Gateway

One entry point between your applications and AI models, tools and agents. It runs on Node.js, as a library inside your
application or as a server.

- **Compatible APIs.** Applications that use the OpenAI or Anthropic SDK only change the URL.
- **Several providers.** Claude, OpenAI and Gemini are included. Add your own with an adapter.
- **Routing and limits.** Fallback between models, retries, rate limits, budgets and cost per consumer.
- **Data protection.** Personal data and secrets are detected and replaced before a request leaves for the provider.
- **Tools and agents.** A registry of [MCP](https://modelcontextprotocol.io) tools and [A2A](https://a2a-protocol.org)
  agents, with permissions, approvals and traces.
- **REST services as tools.** An MCP server built from an OpenAPI document.

[Installation](#installation) · [Quick start](#quick-start) · [Configuration](#configuration) ·
[Components](#components) · [Containers](#containers) · [Security](#security) · [Contributing](#contributing)

## Installation

> **Not published yet.** `@beesionllc/ai` is not on npmjs.org, and it still needs `@beesionllc/commons`, which is not in
> the public registry either.

```sh
npm install @beesionllc/ai @beesionllc/commons
```

Requires Node.js 22.22.2 or later (24.15 or later if you use Node.js 24). The package uses CommonJS and includes TypeScript declarations.

> **Coming from `@beesion/ai`?** The API is the same. See the
> [migration guide](CHANGELOG.md#migrating-from-beesionai).

## Quick start

This gateway keeps everything in memory, so it needs no database:

```js
const { AiGatewayBuilder } = require('@beesionllc/ai');

const memory = { adapter: 'memory', prefix: 'gateway' };

async function main() {
  const gateway = await new AiGatewayBuilder().build({
    config: {
      persistence: {
        usecases: {
          document: memory, mcp: memory, authorization: memory, approval: memory,
          trace: memory, conversation: memory, exchange: memory, exchangeTrace: memory
        }
      },
      aiCredentials: [{ account: 'default', agent: 'Claude', apiKey: process.env.ANTHROPIC_API_KEY }],
      transports: { http: { host: '127.0.0.1', port: 5011 } }
    }
  });
  process.on('SIGTERM', async () => {
    await gateway.close(); // sends the pending telemetry
    process.exit(0);
  });
}

main();
```

Start it with your key in `ANTHROPIC_API_KEY`, then call it like the OpenAI API:

```sh
curl http://127.0.0.1:5011/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model": "claude-sonnet-4-6", "messages": [{"role": "user", "content": "Hello"}]}'
```

The documentation of the API is at <http://127.0.0.1:5011/swagger>.

> This example has no authentication and only listens on the local machine. Read [Security](#security) before exposing a
> gateway.

## Configuration

The gateway takes one object, usually loaded from a YAML file. These are the main sections:

| Section | What it configures |
|---|---|
| `persistence` | Where each kind of data is kept: `memory`, MongoDB or Redis |
| `aiCredentials` | Keys of the providers |
| `transports` | How the gateway is reached: `http`, `httpSse`, `webSocket`, `mcpSse`, `mcpWebSocket`, `realtime` |
| `authentication` | Who can call it: `local`, `keycloak`, `keycloak-basic`, `azure-entra-id`, `oidc` |
| `mcpServers`, `agentServers` | Tools and agents it connects to |
| `routing`, `rateLimits`, `finops` | Models with fallback, limits and budgets |
| `security`, `guardrails` | Data protection, encryption, network rules and content rules |
| `telemetry` | OpenTelemetry traces and metrics |

Only `persistence` is always needed. A complete file is in
[`images/ai-gateway/config/`](images/ai-gateway/config/gateway.config.example.yaml), and the comments of
[`GatewayFactory.js`](src/blz-ai-gateway/infraestructure/build/GatewayFactory.js) describe every option.

`memory` is for development: the data is lost on restart and not shared between copies of the gateway.

## Components

| Export | What it does |
|---|---|
| `AiGatewayBuilder` | Builds the gateway |
| `AgentServerBuilder` | Builds a server that runs agents through a gateway |
| `McpRestServerBuilder` | Builds an MCP server from REST services described with OpenAPI |
| `startEmbeddedMcpServer` | Offers the functions of an application as MCP tools |

Each one is loaded the first time you use it. The package also installs the commands `blz-agent-server` and
`blz-mcp-restserver`.

## Containers

`images/` has the images of the gateway, the agent server and the MCP REST server, and those of two optional services:
Presidio, to detect names, and Moondream, a vision model. See [Container images](images/README.md).

Grafana dashboards are in [`deploy/observability/`](deploy/observability/README.md).

## Security

- Configure `authentication`. Without it a transport accepts any caller, and the gateway warns about it at startup.
  `security.requireAuthentication: true` makes it refuse to start instead.
- Set `security.apiKeyEncryptionSecret` to encrypt the keys saved through the API.
- Keep keys out of the configuration file: write `$NAME` to read an environment variable.

Report vulnerabilities as described in the [security policy](SECURITY.md), never in a public issue.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). If you use the project, add yourself
to [ADOPTERS.md](ADOPTERS.md). To support it, see [DONATIONS.md](DONATIONS.md).

## License

[Apache-2.0](LICENSE). The names and logos are covered by the [trademark policy](TRADEMARKS.md).
