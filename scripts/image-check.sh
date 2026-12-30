#!/usr/bin/env bash
# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# Starts an ai-gateway image with everything in memory, and checks that it answers and stops cleanly.
# Usage: scripts/image-check.sh <image>       Environment: CONTAINER_CLI (docker)
set -euo pipefail

image=${1:?usage: image-check.sh <image>}
cli=${CONTAINER_CLI:-docker}
dir=$(mktemp -d)
id=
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
chmod 755 "$dir"
chmod 644 "$dir/gateway.config.yaml"

# The port of the host is a free one, only on the loopback interface.
id=$("$cli" run -d -p 127.0.0.1::5011 -v "$dir:/config:ro" "$image")
address=$("$cli" port "$id" 5011/tcp | head -n 1)

for _ in $(seq 30); do
  if curl -fsS --max-time 2 "http://$address/health/ready" >/dev/null 2>&1; then
    "$cli" stop -t 10 "$id" >/dev/null
    code=$("$cli" inspect -f '{{.State.ExitCode}}' "$id")
    [[ "$code" == 0 ]] || fail "it exited with code $code when stopped"
    echo "image-check: ok — $image"
    exit 0
  fi
  [[ "$("$cli" inspect -f '{{.State.Running}}' "$id")" == true ]] || fail 'the container stopped'
  sleep 1
done
fail 'it did not answer /health/ready in 30 seconds'
