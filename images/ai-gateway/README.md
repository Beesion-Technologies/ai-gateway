# AI gateway

Runs `AiGateway`: model routing, the registry of MCP tools, agents, approvals and traces.

## Configuration

One YAML file, mounted as a volume at `/config/gateway.config.yaml` (change the path with `AI_GATEWAY_CONFIG_PATH`). Start
from the [example](config/gateway.config.example.yaml). `$VAR` placeholders are resolved from the environment of the container, so the same file works in every environment.

Only the transports listed in `transports` are started:

| Transport | What it serves |
|---|---|
| `http` | REST API: OpenAI and Anthropic compatible endpoints, and administration |
| `httpSse` | JSON-RPC over SSE |
| `webSocket` | JSON-RPC over WebSocket, and the `/sessions` channel |
| `mcpSse` | The gateway as an MCP server, over SSE |
| `mcpWebSocket` | The gateway as an MCP server, over WebSocket |

> A transport without `authentication` accepts any caller, and the gateway warns about it at startup. Configure it before
> exposing the gateway.

## Run

```sh
docker run \
  -v "$PWD/gateway.config.yaml:/config/gateway.config.yaml:ro" \
  -e ANTHROPIC_API_KEY \
  -e KEYCLOAK_CLIENT_SECRET \
  -e MONGODB_CONNECTION='{"url":"mongodb://mongo:27017/ai","databaseName":"ai","ssl":false}' \
  -e REDIS_CONNECTION='{"host":"redis","port":6379}' \
  -p 5011:5011 -p 5012:5012 \
  localhost/bee-ai-gateway:2.0.0-rc.1
```

Stop it with `docker stop`, not `docker kill`: on `SIGTERM` it sends the pending telemetry before exiting.

## More model providers

The library includes Claude, OpenAI, Gemini and Blazedpath. This image adds Cohere, Groq, HuggingFace, Kokoro, Mistral,
Moondream, Nllb, OpenRouter and Whisper, from `llm-adapters/`. `entrypoint.js` registers them with
`aiGateway.llmRegisterAdapter(adapter)`.

Each one needs an entry in `aiCredentials`, even those that you host and have no key:

```yaml
aiCredentials:
  - { account: default, agent: Groq, apiKey: $GROQ_API_KEY }
  - { account: default, agent: Whisper, apiKey: not-needed }
```

To add a provider, write a class with `get id()` and `async send(apiKey, request)`, and register it in `entrypoint.js`.

## API documentation

Every transport that is started serves its own documentation, without authentication: Swagger UI at `/swagger`
(`/swagger.json`) for `http` and `httpSse`, AsyncAPI at `/asyncapi` (`/asyncapi.json`) for `webSocket` and `mcpWebSocket`. Turn it off with
`swagger: { enabled: false }` or `asyncapi: { enabled: false }` in the transport.
