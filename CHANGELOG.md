# Changelog

All notable changes to `@beesionllc/ai-gateway` are documented in this file. Versions follow
[Semantic Versioning](https://semver.org/).

## 2.0.0 (unreleased)

First public release, based on `@beesion/ai` 1.6.0.

### Breaking changes

- The package is now `@beesionllc/ai-gateway`, published on npmjs.org.
- It needs `@beesionllc/commons` 6 instead of `@blazedpath/commons`. Read the breaking changes in its changelog: for
  example, Redis connections with TLS now verify the certificate of the server.
- Node.js 24.15 or later is required.
- Creating a managed API key for a user who has roles needs `roles` (400 `ROLES_REQUIRED` without it). Existing keys keep working.

### Added

- A personal API key can have only some of its user's roles (`roles` when creating it). Without them it has all of the
  user's roles, as before. `GET /me/apikeys` also returns the roles of the caller.
- Permissions can also hold `connections` (whole MCP connections), and `resources`, `prompts`, `models` and `methods` are
  now stored when a permission is created or loaded. Granting a connection grants its tools, resources and prompts.
- `security.strictApiKeys: true`: a personal API key can use only the models, resources and prompts that its roles grant
  (403 `MODEL_NOT_ALLOWED`, `RESOURCE_FORBIDDEN`, `PROMPT_FORBIDDEN`), as it already happens with tools and skills, and its
  lists show only those. Off by default. Give models to your permissions before you turn it on. The model of an agent is
  not checked: the agent chooses it.
- Updating a permission or a role with `replace: true` replaces its lists, so that something can be taken out of them.
- `GET /a2a/authorization/roles/{roleName}/grants`: everything a role grants.
- `GET /a2a/authorization/grant-options`: what permissions and roles can be made of. `GET
  /a2a/authorization/roles/{roleName}/check`: whether a role covers a name, and why.
- `GET /accounts/{accountId}/users/{username}/access` and `GET /me/access`: the models, tools, resources, prompts, skills or
  connections that a user, or one of their API keys, may use, and which role and permission give them. With search and pages.
- `GET` and `POST /accounts/{accountId}/users/{username}/roles`, and `DELETE …/roles/{roleName}`: list, add and take roles.

- `security.accessCacheMs` (5000 by default, 0 = none): how long what every request reads (API keys, accounts, roles, tools and
  connections) is kept in memory. A change applies at once in the replica that makes it, and up to that much later in the
  others: with several replicas, a revoked key can work there for up to 5 more seconds.

### Changed

- A tool call or a new agent task is sent again only when it certainly never arrived. After a 5xx or a cut connection it may
  have been done, and up to now it was repeated up to twice (a duplicated operation). The MCP REST server repeats only reads.
- A stream whose provider sends nothing for 2 minutes ends with an error (`routing.defaults.streamIdleTimeoutMs`).
- The main HTTP port accepts bodies of up to 10 MB, like the SSE one (it was 1 MB). WebSocket messages have the same limit.
- The Redis stores use a pool of up to 20 connections, instead of a single one, unless `poolMax` says otherwise.
- After an outage, a provider or model gets one trial call, and the rest only when it works.
- The messages that were in Spanish are now in English: requests and responses blocked by the data protection, the results
  of its test cases and those of the tool transformations, and the reasons of a suggested version. The error codes are the
  same: check `code`, not the text.
- The license is now Apache-2.0.
- Test files are no longer part of the package.
- Updated to versions without known vulnerabilities: `@azure/msal-node` 7 and OpenTelemetry (SDK 3). The telemetry has
  three new resource attributes: `os.type`, `os.version` and `service.instance.id`.
- MCP `tools/list` reads only the tools of each page, instead of all of them for every page. `nextCursor` is now based on the
  tool name, and disabled tools are no longer listed.
- At startup, an MCP connection whose tools are already stored is refreshed in the background, so a slow server or database
  no longer keeps the gateway from starting. Only the tools that changed are written.
- The grants of a role are read level by level, instead of one query per role and permission.

### Fixed

- Requests that ended the process, some of them without credentials: a malformed URL on the SSE, WebSocket and MCP or agent
  HTTP ports, a `null` WebSocket message, a client that resets the connection while it is authenticated, or a store that
  fails meanwhile. Also a store failure when a batch line is saved, and an MCP server or agent (stdio) that closes its input.
- The SSE channels were cut after 5 minutes without messages by some clients ("No active SSE session"): they now get a
  heartbeat every 25 seconds.
- When a client left a stream, the provider went on generating to the end. The call is now cancelled.
- Memory that was never freed: SSE and WebSocket sessions of clients that left while connecting, one client per caller session
  and connection, clients created at the same time, task traces and expired counters.
- Some texts blocked the process for seconds or minutes in the PII filter, in the detection of the language and in the
  extraction of JSON from an answer.
- An outage of the identity provider no longer rejects tokens signed with keys that are already known, and requests to it have
  a time limit and are shared by the calls that need them.
- A cancelled agent task stops at its next step instead of going on to the last turn.
- `close()` stops every transport, lets the requests in flight end and limits the time of each step.

### Migrating from @beesion/ai

The API, the configuration and the commands are the same.

1. Replace the dependencies:

   ```sh
   npm uninstall @beesion/ai @blazedpath/commons
   npm install @beesionllc/ai-gateway @beesionllc/commons
   ```

2. In your code, replace `@beesion/ai` with `@beesionllc/ai-gateway` and `@blazedpath/commons` with `@beesionllc/commons`.
