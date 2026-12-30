#!/usr/bin/env bash
# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# Starts one of the images, without any other service, and checks that it answers and stops cleanly.
# ai-gateway keeps everything in memory. The other two need MongoDB and Redis to work, so this does not
# check what they do with them. The Python images download their model and analyze an example: ai-moondream
# downloads 4 GB, needs about 5 GB of memory and takes several minutes.
# Usage: scripts/image-check.sh <server> <image>       Environment: CONTAINER_CLI (docker)
set -euo pipefail

server=${1:?usage: image-check.sh <server> <image>}
image=${2:?usage: image-check.sh <server> <image>}
cli=${CONTAINER_CLI:-docker}
dir=$(mktemp -d)
id=
seconds=30
options=()
verify() { :; }
cleanup() {
  if [[ -n "$id" ]]; then "$cli" rm -f "$id" >/dev/null 2>&1 || true; fi
  rm -rf "$dir"
}
trap cleanup EXIT
fail() {
  echo "image-check: $1" >&2
  "$cli" logs "$id" >&2 || true
  exit 1
}

case "$server" in
  ai-gateway)
    port=5011 path=/health/ready
    cat > "$dir/gateway.config.yaml" <<'YAML'
telemetry: { adapter: noop }
persistence:
  usecases:
    document:      { adapter: memory, collection: Gateway }
    approval:      { adapter: memory, prefix: "gw:" }
    conversation:  { adapter: memory, prefix: Gateway }
    exchange:      { adapter: memory, prefix: Gateway }
    exchangeTrace: { adapter: memory, prefix: Gateway }
    session:       { adapter: memory, prefix: "gw:" }
    trace:         { adapter: memory, prefix: "gw:" }
    mcp:           { adapter: memory, collection: Gateway }
    authorization: { adapter: memory, collection: Gateway }
transports:
  http: { port: 5011, host: 0.0.0.0 }
YAML
    ;;
  agent-server)
    port=4011 path=/health/live
    cat > "$dir/agent-server.config.yaml" <<'YAML'
gateway: { transport: httpsse, host: 127.0.0.1, port: 5012, name: check, username: check, password: check }
persistence:
  usecases:
    agent: { adapter: mongodb, collection: AgentConfigs }
    task:  { adapter: redis, prefix: "agent:tasks:" }
    state: { adapter: redis, prefix: "agent:state:" }
  connections:
    mongodb: { url: "mongodb://127.0.0.1:27017/check", databaseName: check, ssl: false }
    redis:   { host: 127.0.0.1, port: 6379 }
transports:
  http: { port: 4011, host: 0.0.0.0 }
YAML
    ;;
  mcp-restserver)
    port=3011 path=/health/live
    cat > "$dir/mcp-restserver.config.yaml" <<'YAML'
persistence:
  usecases:
    service:  { adapter: mongodb, collection: McpServices }
    tool:     { adapter: mongodb, collection: McpTools }
    prompt:   { adapter: mongodb, collection: McpPrompts }
    resource: { adapter: mongodb, collection: McpResources }
    session:  { adapter: redis, prefix: "mcp:sessions:" }
  connections:
    mongodb: { url: "mongodb://127.0.0.1:27017/check", databaseName: check, ssl: false }
    redis:   { host: 127.0.0.1, port: 6379 }
transports:
  http: { port: 3011, host: 0.0.0.0 }
YAML
    ;;
  ai-presidio)
    port=3000 path=/health seconds=180
    verify() {
      local text='John Smith lives in Chicago.' language=en
      case "$image" in
        *-es) text='Juan Pérez vive en Madrid.' language=es ;;
        *-pt) text='João da Silva mora em Lisboa.' language=pt ;;
      esac
      curl -fsS --max-time 60 "http://$address/analyze" -H 'Content-Type: application/json' \
        -d "{\"text\":\"$text\",\"language\":\"$language\"}" | grep -q '"PERSON"'
    }
    ;;
  ai-moondream)
    port=8080 path=/health seconds=1200
    options=(-e MODEL_DTYPE=bfloat16)
    verify() {
      # A red square of 64x64.
      local png
      png=$("$cli" exec "$id" python -c 'import base64,io;from PIL import Image;b=io.BytesIO();Image.new("RGB",(64,64),"red").save(b,"PNG");print(base64.b64encode(b.getvalue()).decode())')
      curl -fsS --max-time 900 "http://$address/v1/chat/completions" -H 'Content-Type: application/json' \
        -d "{\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"What color is this image?\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$png\"}}]}]}" \
        | grep -qi 'red'
    }
    ;;
  *)
    echo "image-check: unknown server: $server" >&2
    exit 1
    ;;
esac
chmod 755 "$dir"
find "$dir" -type f -exec chmod 644 {} +

# The port of the host is a free one, only on the loopback interface.
id=$("$cli" run -d "${options[@]}" -p "127.0.0.1::$port" -v "$dir:/config:ro" "$image")
address=$("$cli" port "$id" "$port/tcp" | head -n 1)

for _ in $(seq "$seconds"); do
  if curl -fsS --max-time 2 "http://$address$path" >/dev/null 2>&1; then
    verify || fail 'it did not give the expected answer'
    "$cli" stop -t 10 "$id" >/dev/null
    code=$("$cli" inspect -f '{{.State.ExitCode}}' "$id")
    [[ "$code" == 0 ]] || fail "it exited with code $code when stopped"
    echo "image-check: ok — $server ($image)"
    exit 0
  fi
  [[ "$("$cli" inspect -f '{{.State.Running}}' "$id")" == true ]] || fail 'the container stopped'
  sleep 1
done
fail "it did not answer $path in $seconds seconds"
