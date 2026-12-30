# Container images

| Folder | Image | Tag |
|---|---|---|
| [`ai-gateway/`](ai-gateway/README.md) | `bee-ai-gateway` | Version of `@beesionllc/ai-gateway` |
| [`agent-server/`](agent-server/README.md) | `bee-agent-server` | Version of `@beesionllc/ai-gateway` |
| [`mcp-restserver/`](mcp-restserver/README.md) | `bee-mcp-restserver` | Version of `@beesionllc/ai-gateway` |
| [`ai-presidio/`](ai-presidio/README.md) | `bee-ai-presidio` | `VERSION` plus the language: `-es`, `-pt`, `-en` |
| [`ai-moondream/`](ai-moondream/README.md) | `bee-ai-moondream` | `VERSION` |

Each release publishes the Node.js images to Docker Hub, for `linux/amd64`:
[`beesionllc/ai-gateway`](https://hub.docker.com/r/beesionllc/ai-gateway),
[`beesionllc/agent-server`](https://hub.docker.com/r/beesionllc/agent-server) and
[`beesionllc/mcp-restserver`](https://hub.docker.com/r/beesionllc/mcp-restserver). Their tags are the version, and `latest`
(or `next`, for a pre-release). The Python images are not published yet: build them from this repository.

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

## Python images

The build writes the licenses of the installed packages in `/app/THIRD_PARTY_NOTICES.txt` (`python-notices.py`), and fails if one
is not allowed by the project. The models are not in the images: each container downloads its own on first startup.
