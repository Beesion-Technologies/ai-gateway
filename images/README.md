# Container images

| Folder | Image | Tag |
|---|---|---|
| [`ai-gateway/`](ai-gateway/README.md) | `bee-ai-gateway` | Version of `@beesionllc/ai` |
| [`agent-server/`](agent-server/README.md) | `bee-agent-server` | Version of `@beesionllc/ai` |
| [`mcp-restserver/`](mcp-restserver/README.md) | `bee-mcp-restserver` | Version of `@beesionllc/ai` |
| [`ai-presidio/`](ai-presidio/README.md) | `bee-ai-presidio` | `VERSION` plus the language: `-es`, `-pt`, `-en` |
| [`ai-moondream/`](ai-moondream/README.md) | `bee-ai-moondream` | `VERSION` |

The images are not published yet: build them from this repository.

> The Node.js images install `@blazedpath/commons`, which is not in the public npm registry yet. Until it is, they can
> only be built where npm is configured with a registry that has it.

## Commands

| Command | What it does |
|---|---|
| `npm run images:build` | Builds the three Node.js images. Name others after `--`: `npm run images:build -- ai-presidio` |
| `npm run images:push` | Pushes what was built. Needs `IMAGES_REGISTRY` and a login in that registry |
| `npm run images:lock` | Updates the dependencies of the Node.js images after changing those of the library |

| Variable | Default | Purpose |
|---|---|---|
| `CONTAINER_CLI` | `podman` if installed, else `docker` | Tool that builds and pushes |
| `IMAGES_REGISTRY` | `localhost` | Registry in the name of the images |
| `IMAGES_PLATFORM` | `linux/amd64` | Platform of the images |
| `IMAGES_TAG` | Version of the image | Tag |

## Node.js images

They share `node.Dockerfile`, which builds the library from `src/`. The dependencies of each one are in its
`package.json`: `dependencies` is generated from the library's plus the image's own `serverDependencies`. Edit only
`serverDependencies`, then run `npm run images:lock`.

To run a server without a container, install the dependencies of the repository and start its `entrypoint.js`:

```sh
AI_GATEWAY_CONFIG_PATH=./gateway.config.yaml node images/ai-gateway/entrypoint.js
```
