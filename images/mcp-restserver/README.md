# MCP REST server

Turns REST services described with OpenAPI into MCP tools.

## Configuration

One YAML file, mounted as a volume at `/config/mcp-restserver.config.yaml` (change the path with
`MCP_RESTSERVER_CONFIG_PATH`). Start from the [example](config/mcp-restserver.config.example.yaml). `$VAR` placeholders are resolved from the environment of the container, so the same file works in every environment.

Only the transports listed in `transports` are started: `http`, `httpSse` and `webSocket`.

The services of `services` are registered at startup. `transformConfig` chooses the operations to expose and maps their
arguments and results. It can also be a file of its own, with `transformConfigPath`.

## Run

```sh
docker run \
  -v "$PWD/mcp-restserver.config.yaml:/config/mcp-restserver.config.yaml:ro" \
  -e MONGODB_CONNECTION='{"url":"mongodb://mongo:27017/ai","databaseName":"ai","ssl":false}' \
  -e REDIS_CONNECTION='{"host":"redis","port":6379}' \
  -p 3011:3011 -p 3012:3012 -p 3013:3013 \
  localhost/bee-mcp-restserver:2.0.0-rc.1
```

## Administration API

`httpSse` and `webSocket` speak MCP. `http` is a REST API to manage the services and tools they offer:

| Method | Path | Does |
| --- | --- | --- |
| `POST` | `/mcp/rest-server/service` | Registers a REST service — fetches its Swagger/OpenAPI spec and generates MCP tools |
| `GET` | `/mcp/rest-server/service` | Offset-based search over registered services (`name`/`description` partial match, `tags` filter) |
| `GET` | `/mcp/rest-server/service/{name}` | Returns a registered service config by name |
| `DELETE` | `/mcp/rest-server/service/{name}` | Deletes a service and all its associated tools |
| `POST` | `/mcp/rest-server/service/{name}/refresh` | Regenerates a service's tools from its persisted spec |
| `GET` | `/mcp/rest-server/tool` | Offset-based search over MCP tools (`groupName` exact match, `name`/`description` partial match, `tags`/`enabled` filter) |
| `POST` | `/mcp/rest-server/tool` | Updates an existing MCP tool |
| `GET` | `/mcp/rest-server/tool/{name}` | Returns a tool by name |
| `GET` | `/status` | Service status — same path the container healthcheck already probes |

## API documentation

Every transport that is started serves its own documentation, without authentication: Swagger UI at `/swagger`
(`/swagger.json`) for `http` and `httpSse`, AsyncAPI at `/asyncapi` (`/asyncapi.json`) for `webSocket`. Turn it off with
`swagger: { enabled: false }` or `asyncapi: { enabled: false }` in the transport.
