# AI Gateway — Grafana dashboards and alerts

Dashboards and alert rules for the AI Gateway, as code, for a Grafana stack (Grafana + Prometheus/Mimir +
Tempo + Loki).

```
grafana/
  dashboards/ai-gateway-finops.json          "AI Gateway — Cost and usage"
  alerting/finops.yaml                       FinOps alert rules (Grafana Alerting, file provisioning)
  provisioning/dashboards/ai-gateway.yaml    dashboard provider (folder "AI Gateway")
```

## Install (file provisioning)

| File | Mount at |
|---|---|
| `grafana/dashboards/` | `/var/lib/grafana/dashboards/ai-gateway` (or edit `options.path` in the provider) |
| `grafana/provisioning/dashboards/ai-gateway.yaml` | `<grafana>/provisioning/dashboards/` |
| `grafana/alerting/finops.yaml` | `<grafana>/provisioning/alerting/` |

The alert rules read the Prometheus/Mimir datasource whose UID is in the
**`GRAFANA_PROMETHEUS_UID`** env var of the Grafana process. Grafana expands
`$__env{}` only in string fields, so the hourly-cost threshold
(`aigw-finops-cost-spike`, 50 USD/h) is a number in the file — edit it to your
normal spend. Every rule has `noDataState: OK`: the FinOps counters only exist
once something happens.

Without file access to Grafana: import the dashboard JSON from the UI
(Dashboards → New → Import) and create the rules through the provisioning API
(`POST /api/v1/provisioning/alert-rules`, one rule object per call).

## Dashboard — "AI Gateway — Cost and usage"

Prometheus datasource selector and a **Tenant** filter (`tenant` label, present
when accounts are configured: the caller's tenant is resolved at call time).

| Row | Panels |
|---|---|
| Cost | cost in the range and last 24h, calls, **unpriced calls** (their cost is missing everywhere — add the price), cost by model, cost by tenant |
| Usage | tokens by type, calls by status (ok / error / rejected / aborted) |
| Budgets and quotas | calls rejected by limits, downgrades, thresholds crossed (soft / hard), counter store errors |

Per user, API key or request detail is not in metrics (cardinality): use
`GET /usage/summary?groupBy=…`, `GET /usage/export?format=csv` or `GET /usage/records`.

## Alert rules — `ai-gateway-finops`

| Rule | Fires when | Severity |
|---|---|---|
| Budget/quota reached (hard threshold) | a limit reached 100 % in the last 10 min | critical |
| Budget/quota soft threshold crossed | a limit crossed its `softLimitPct` | warning |
| LLM calls rejected by budgets/quotas | rejections (402/429) sustained 5 min | warning |
| LLM cost per hour above threshold | cost of the last hour > 50 USD for 10 min | warning |
| LLM calls to models without a price | any unpriced call in the last hour | info |
| FinOps counter store failing | counter store errors for 2 min (with `failMode: open`, limits are not enforced) | critical |

Route them with your notification policies (labels `team: ai-gateway`, `severity`).

## Operational dashboards and alerts

| File | What |
|---|---|
| `grafana/dashboards/ai-gateway-health.json` | Traffic, error rate, latency p50/p95/p99, TTFT, errors by code, retries/fallbacks, circuit breakers, response cache, rate-limit/quota rejections, store errors |
| `grafana/dashboards/ai-gateway-llm-providers.json` | Per provider/model: requests, error rate, errors by code, latency, tokens, throughput, retries, fallbacks, breakers |
| `grafana/dashboards/ai-gateway-security.json` | Guardrails by category/action/direction/tenant, detector failures, authorization denials, security rejections |
| `grafana/dashboards/ai-gateway-agents-mcp.json` | Agent task duration, agent LLM turns, delegations, hop-limit rejections, MCP tool calls/errors/duration |
| `grafana/alerting/operations.yaml` | Breaker open > 1 min, provider error rate > 5 % (5 min), TTFT p95 > 5 s, usage writes failing, guardrail detector failing, shared store failing |

These four dashboards are **generated**: edit `build-dashboards.js` and run

```bash
node deploy/observability/build-dashboards.js          # regenerate the JSON
node deploy/observability/build-dashboards.js --check  # CI: fails if the committed JSON is stale
```

(Plain JS instead of Grafonnet: no jsonnet toolchain needed. `ai-gateway-finops.json` stays hand-made.)

Histogram names differ by path: OTLP → Prometheus/Mimir adds the unit (`gateway_llm_latency_milliseconds_bucket`), the gateway's own `/metrics` endpoint doesn't (`gateway_llm_latency_bucket`); queries use `{__name__=~"gateway_llm_latency(_milliseconds)?_bucket"}` and work with both.
