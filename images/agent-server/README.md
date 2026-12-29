# Agent server

Runs `AgentServer`: the configuration of the agents, the state of their tasks and the loop that calls the model. It does
not contain a gateway: models, MCP tools, traces and approvals go through the [AI gateway](../ai-gateway/README.md) set in
`gateway`.

## Configuration

One YAML file, mounted as a volume at `/config/agent-server.config.yaml` (change the path with
`AGENT_SERVER_CONFIG_PATH`). Start from the [example](config/agent-server.config.example.yaml). `$VAR` placeholders are resolved from the environment of the container, so the same file works in every environment.

Only the transports listed in `transports` are started: `http`, `httpSse` and `webSocket`.

## Run

```sh
docker run \
  -v "$PWD/agent-server.config.yaml:/config/agent-server.config.yaml:ro" \
  -e AI_GATEWAY_HOST=ai-gateway \
  -e AI_GATEWAY_PASSWORD=change-me \
  -e MONGODB_CONNECTION='{"url":"mongodb://mongo:27017/ai","databaseName":"ai","ssl":false}' \
  -e REDIS_CONNECTION='{"host":"redis","port":6379}' \
  -p 4011:4011 -p 4012:4012 -p 4013:4013 \
  localhost/bee-agent-server:2.0.0-rc.1
```

## API documentation

Every transport that is started serves its own documentation, without authentication: Swagger UI at `/swagger`
(`/swagger.json`) for `http` and `httpSse`, AsyncAPI at `/asyncapi` (`/asyncapi.json`) for `webSocket`. Turn it off with
`swagger: { enabled: false }` or `asyncapi: { enabled: false }` in the transport.
