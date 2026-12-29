#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Dashboards as code: generates the operational
 * Grafana dashboards of the AI Gateway into grafana/dashboards/*.json.
 *
 *   node deploy/observability/build-dashboards.js           # (re)generate
 *   node deploy/observability/build-dashboards.js --check   # CI: fail if the committed JSON is stale
 *
 * Plain JS instead of Grafonnet: same result (reviewable source, generated JSON under
 * version control) without adding a jsonnet toolchain. The FinOps dashboard
 * (ai-gateway-finops.json) is hand-made and not touched here.
 *
 * Metric names: OTLP → Prometheus/Mimir adds unit suffixes to histograms
 * (gateway_llm_latency_milliseconds_bucket) while the gateway's own /metrics endpoint
 * doesn't (gateway_llm_latency_bucket) — histogram queries match both with
 * {__name__=~"…(_milliseconds)?_bucket"}.
 */
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'grafana', 'dashboards');
const DS = { type: 'prometheus', uid: '${datasource}' };

let nextId = 1;
const row = (title, y) => ({ type: 'row', title, id: nextId++, collapsed: false, gridPos: { x: 0, y, w: 24, h: 1 }, panels: [] });
const target = (expr, legendFormat = '', refId = 'A') => ({ datasource: DS, expr, legendFormat, refId });
const hist = (name) => `{__name__=~"${name}(_milliseconds)?_bucket"}`;

function panel(type, title, targets, gridPos, { unit, description, stack = false, thresholds, decimals, max, min } = {}) {
    const defaults = { unit: unit ?? 'short' };
    if (decimals !== undefined) defaults.decimals = decimals;
    if (max !== undefined) defaults.max = max;
    if (min !== undefined) defaults.min = min;
    if (thresholds) defaults.thresholds = { mode: 'absolute', steps: thresholds };
    if (type === 'timeseries') defaults.custom = { drawStyle: 'line', lineWidth: 1, fillOpacity: stack ? 30 : 10, stacking: { mode: stack ? 'normal' : 'none' }, showPoints: 'never' };
    return {
        type, title, id: nextId++, datasource: DS, gridPos, description,
        targets: Array.isArray(targets) ? targets : [targets],
        fieldConfig: { defaults, overrides: [] },
        options: type === 'stat'
            ? { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode: 'value', graphMode: 'area', textMode: 'auto' }
            : type === 'timeseries' ? { legend: { displayMode: 'list', placement: 'bottom', showLegend: true }, tooltip: { mode: 'multi', sort: 'desc' } }
                : {},
    };
}

function dashboard({ uid, title, description, tags, templating = [], panels }) {
    return {
        title, uid, tags: ['ai-gateway', ...tags], description, schemaVersion: 39, version: 1, editable: true, refresh: '30s',
        time: { from: 'now-6h', to: 'now' },
        templating: { list: [{ name: 'datasource', label: 'Prometheus / Mimir', type: 'datasource', query: 'prometheus', current: {}, hide: 0 }, ...templating] },
        panels,
    };
}

const variable = (name, label, query) => ({ name, label, type: 'query', datasource: DS, query: { query, refId: name }, refresh: 2, includeAll: true, multi: true, current: { text: 'All', value: '$__all' }, allValue: '.*' });

// ─── Gateway health ──────────────────────────────────────────────────────────
function health() {
    nextId = 1;
    const sel = 'route=~"$route"';
    return dashboard({
        uid: 'ai-gateway-health', title: 'AI Gateway — Health', tags: ['operations'],
        description: 'Traffic, errors, latency, TTFT, circuit breakers, retries, cache and rate limits of every LLM call (all routes).',
        templating: [variable('route', 'Route', 'label_values(gateway_llm_requests_total, route)')],
        panels: [
            row('Traffic', 0),
            panel('stat', 'Requests / s', target(`sum(rate(gateway_llm_requests_total{${sel}}[5m]))`), { x: 0, y: 1, w: 6, h: 4 }, { unit: 'reqps', decimals: 2 }),
            panel('stat', 'Error rate', target(`sum(rate(gateway_llm_requests_total{${sel},status!="ok"}[5m])) / clamp_min(sum(rate(gateway_llm_requests_total{${sel}}[5m])), 1e-9)`), { x: 6, y: 1, w: 6, h: 4 },
                { unit: 'percentunit', decimals: 2, thresholds: [{ color: 'green', value: null }, { color: 'orange', value: 0.01 }, { color: 'red', value: 0.05 }] }),
            panel('stat', 'Latency p95', target(`histogram_quantile(0.95, sum by (le) (rate(${hist('gateway_llm_latency')}[5m])))`), { x: 12, y: 1, w: 6, h: 4 }, { unit: 'ms' }),
            panel('stat', 'Open circuit breakers', target('count(gateway_circuit_state == 2) or vector(0)'), { x: 18, y: 1, w: 6, h: 4 },
                { thresholds: [{ color: 'green', value: null }, { color: 'red', value: 1 }] }),
            panel('timeseries', 'Requests by status', target(`sum by (status) (rate(gateway_llm_requests_total{${sel}}[5m]))`, '{{status}}'), { x: 0, y: 5, w: 12, h: 8 }, { unit: 'reqps', stack: true }),
            panel('timeseries', 'Requests by route', target('sum by (route) (rate(gateway_llm_requests_total[5m]))', '{{route}}'), { x: 12, y: 5, w: 12, h: 8 }, { unit: 'reqps', stack: true }),
            row('Latency', 13),
            panel('timeseries', 'Latency p50 / p95 / p99', [
                target(`histogram_quantile(0.50, sum by (le) (rate(${hist('gateway_llm_latency')}[5m])))`, 'p50'),
                target(`histogram_quantile(0.95, sum by (le) (rate(${hist('gateway_llm_latency')}[5m])))`, 'p95', 'B'),
                target(`histogram_quantile(0.99, sum by (le) (rate(${hist('gateway_llm_latency')}[5m])))`, 'p99', 'C'),
            ], { x: 0, y: 14, w: 12, h: 8 }, { unit: 'ms' }),
            panel('timeseries', 'Time to first token p50 / p95 (streams)', [
                target(`histogram_quantile(0.50, sum by (le) (rate(${hist('gateway_llm_ttft')}[5m])))`, 'p50'),
                target(`histogram_quantile(0.95, sum by (le) (rate(${hist('gateway_llm_ttft')}[5m])))`, 'p95', 'B'),
            ], { x: 12, y: 14, w: 12, h: 8 }, { unit: 'ms' }),
            row('Resilience', 22),
            panel('timeseries', 'Errors by code', target('sum by (error_code) (rate(gateway_llm_errors_total[5m]))', '{{error_code}}'), { x: 0, y: 23, w: 8, h: 8 }, { unit: 'reqps', stack: true }),
            panel('timeseries', 'Retries and fallbacks', [
                target('sum by (error_code) (rate(gateway_llm_retries_total[5m]))', 'retry {{error_code}}'),
                target('sum by (from, to) (rate(gateway_llm_fallbacks_total[5m]))', 'fallback {{from}} → {{to}}', 'B'),
            ], { x: 8, y: 23, w: 8, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Circuit breakers (0 closed · 1 half-open · 2 open)', target('max by (provider, key) (gateway_circuit_state)', '{{provider}} {{key}}'), { x: 16, y: 23, w: 8, h: 8 }, { min: 0, max: 2 }),
            row('Cache and limits', 31),
            panel('timeseries', 'Response cache', target('sum by (result) (rate(gateway_cache_requests_total[5m]))', '{{result}}'), { x: 0, y: 32, w: 8, h: 8 }, { unit: 'ops', stack: true }),
            panel('stat', 'Cache hit rate', target('sum(rate(gateway_cache_requests_total{result=~"hit|semantic_hit"}[1h])) / clamp_min(sum(rate(gateway_cache_requests_total[1h])), 1e-9)'), { x: 8, y: 32, w: 4, h: 8 }, { unit: 'percentunit', decimals: 1 }),
            panel('timeseries', 'Rejected by rate limits and quotas', [
                target('sum by (type) (rate(gateway_ratelimit_rejected_total[5m]))', 'rate limit {{type}}'),
                target('sum by (metric) (rate(gateway_finops_rejected_total[5m]))', 'quota/budget {{metric}}', 'B'),
            ], { x: 12, y: 32, w: 12, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Store errors (failMode decides)', [
                target('sum(rate(gateway_ratelimit_store_errors_total[5m]))', 'rate limit store'),
                target('sum(rate(gateway_finops_store_errors_total[5m]))', 'finops counters', 'B'),
                target('sum by (direction) (rate(gateway_cache_store_errors_total[5m]))', 'cache {{direction}}', 'C'),
                target('sum(rate(gateway_usage_write_errors_total[5m]))', 'usage records', 'D'),
            ], { x: 0, y: 40, w: 24, h: 7 }, { unit: 'ops' }),
        ],
    });
}

// ─── LLM providers ───────────────────────────────────────────────────────────
function providers() {
    nextId = 1;
    const sel = 'provider=~"$provider", model=~"$model"';
    return dashboard({
        uid: 'ai-gateway-llm-providers', title: 'AI Gateway — LLM providers', tags: ['operations', 'llm'],
        description: 'Per provider and model: requests, tokens, errors by code, latency, throughput, fallbacks and breakers.',
        templating: [
            variable('provider', 'Provider', 'label_values(gateway_llm_requests_total, provider)'),
            variable('model', 'Model', 'label_values(gateway_llm_requests_total{provider=~"$provider"}, model)'),
        ],
        panels: [
            row('Requests', 0),
            panel('timeseries', 'Requests by model', target(`sum by (provider, model) (rate(gateway_llm_requests_total{${sel}}[5m]))`, '{{provider}} · {{model}}'), { x: 0, y: 1, w: 12, h: 8 }, { unit: 'reqps', stack: true }),
            panel('timeseries', 'Error rate by provider', target(`sum by (provider) (rate(gateway_llm_requests_total{${sel},status!="ok"}[5m])) / clamp_min(sum by (provider) (rate(gateway_llm_requests_total{${sel}}[5m])), 1e-9)`, '{{provider}}'), { x: 12, y: 1, w: 12, h: 8 }, { unit: 'percentunit' }),
            panel('timeseries', 'Errors by provider and code', target(`sum by (provider, error_code) (rate(gateway_llm_errors_total{${sel}}[5m]))`, '{{provider}} {{error_code}}'), { x: 0, y: 9, w: 12, h: 8 }, { unit: 'reqps', stack: true }),
            panel('timeseries', 'Latency p95 by model', target(`histogram_quantile(0.95, sum by (le, model) (rate({__name__=~"gateway_llm_latency(_milliseconds)?_bucket", ${sel}}[5m])))`, '{{model}}'), { x: 12, y: 9, w: 12, h: 8 }, { unit: 'ms' }),
            row('Tokens', 17),
            panel('timeseries', 'Tokens / s by type', target(`sum by (type) (rate(gateway_llm_tokens_sum{${sel}}[5m]))`, '{{type}}'), { x: 0, y: 18, w: 12, h: 8 }, { stack: true }),
            panel('timeseries', 'Output tokens / s per stream p50', target(`histogram_quantile(0.5, sum by (le, model) (rate(gateway_llm_output_tokens_per_second_bucket{${sel}}[5m])))`, '{{model}}'), { x: 12, y: 18, w: 12, h: 8 }),
            row('Resilience', 26),
            panel('timeseries', 'Retries by provider', target(`sum by (provider, error_code) (rate(gateway_llm_retries_total{provider=~"$provider"}[5m]))`, '{{provider}} {{error_code}}'), { x: 0, y: 27, w: 8, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Fallbacks', target('sum by (from, to, error_code) (rate(gateway_llm_fallbacks_total[5m]))', '{{from}} → {{to}} ({{error_code}})'), { x: 8, y: 27, w: 8, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Circuit breakers', target('max by (provider, key) (gateway_circuit_state{provider=~"$provider"})', '{{provider}} {{key}}'), { x: 16, y: 27, w: 8, h: 8 }, { min: 0, max: 2 }),
        ],
    });
}

// ─── Security ────────────────────────────────────────────────────────────────
function security() {
    nextId = 1;
    return dashboard({
        uid: 'ai-gateway-security', title: 'AI Gateway — Security', tags: ['security'],
        description: 'Guardrails (by category, action and direction), detector failures, authorization denials and scope rejections.',
        panels: [
            row('Guardrails', 0),
            panel('stat', 'Blocked (24 h)', target('sum(increase(gateway_guardrails_triggered_total{action="block"}[24h])) or vector(0)'), { x: 0, y: 1, w: 6, h: 4 }),
            panel('stat', 'Flagged (24 h)', target('sum(increase(gateway_guardrails_triggered_total{action="flag"}[24h])) or vector(0)'), { x: 6, y: 1, w: 6, h: 4 }),
            panel('stat', 'Redacted (24 h)', target('sum(increase(gateway_guardrails_triggered_total{action="redact"}[24h])) or vector(0)'), { x: 12, y: 1, w: 6, h: 4 }),
            panel('stat', 'Detector failures (1 h)', target('sum(increase(gateway_guardrails_detector_errors_total[1h])) or vector(0)'), { x: 18, y: 1, w: 6, h: 4 },
                { thresholds: [{ color: 'green', value: null }, { color: 'red', value: 1 }] }),
            panel('timeseries', 'Guardrail actions by category', target('sum by (category, action) (rate(gateway_guardrails_triggered_total[5m]))', '{{category}} · {{action}}'), { x: 0, y: 5, w: 12, h: 8 }, { unit: 'ops', stack: true }),
            panel('timeseries', 'By direction (input · tool_result · output)', target('sum by (direction) (rate(gateway_guardrails_triggered_total[5m]))', '{{direction}}'), { x: 12, y: 5, w: 12, h: 8 }, { unit: 'ops', stack: true }),
            panel('timeseries', 'By tenant', target('sum by (tenant) (rate(gateway_guardrails_triggered_total[5m]))', '{{tenant}}'), { x: 0, y: 13, w: 12, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Detector failures', target('sum by (adapter) (rate(gateway_guardrails_detector_errors_total[5m]))', '{{adapter}}'), { x: 12, y: 13, w: 12, h: 8 }, { unit: 'ops' }),
            row('Authorization', 21),
            panel('timeseries', 'Denied (tools, skills, methods)', target('sum by (action, resource) (rate(gateway_auth_denied_total[5m]))', '{{action}} {{resource}}'), { x: 0, y: 22, w: 12, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Rejected LLM calls by security code', target('sum by (error_code) (rate(gateway_llm_errors_total{error_code=~"MODEL_NOT_ALLOWED|CREDENTIAL_SCOPE_DENIED|CONTENT_POLICY_VIOLATION|SECURE_DATA_.*|GUARDRAILS_UNAVAILABLE|SECRETS_UNAVAILABLE"}[5m]))', '{{error_code}}'), { x: 12, y: 22, w: 12, h: 8 }, { unit: 'ops', stack: true }),
        ],
    });
}

// ─── Agents and MCP ──────────────────────────────────────────────────────────
function agents() {
    nextId = 1;
    return dashboard({
        uid: 'ai-gateway-agents-mcp', title: 'AI Gateway — Agents and MCP', tags: ['operations', 'agents'],
        description: 'Agent tasks and delegations, MCP tool calls and errors. Service graphs come from Tempo (metrics-generator), see tempo/metrics-generator.md.',
        panels: [
            row('Agents', 0),
            panel('timeseries', 'Agent task duration p95', target(`histogram_quantile(0.95, sum by (le, agentName) (rate(${hist('gateway_task_duration').replace('}', ', agentName!=""}')}[5m])))`, '{{agentName}}'), { x: 0, y: 1, w: 12, h: 8 }, { unit: 'ms' }),
            panel('timeseries', 'LLM turns of agents', target('sum by (agentName) (rate(gateway_llm_requests_total{route="a2a.turn"}[5m]))', '{{agentName}}'), { x: 12, y: 1, w: 12, h: 8 }, { unit: 'reqps', stack: true }),
            panel('timeseries', 'Delegations and hop-limit rejections', [
                target('sum by (agentName) (rate(gateway_agent_delegations_total[5m]))', 'delegation → {{agentName}}'),
                target('sum(rate(gateway_agent_hop_limit_exceeded_total[5m]))', 'hop limit exceeded', 'B'),
            ], { x: 0, y: 9, w: 24, h: 7 }, { unit: 'ops' }),
            row('MCP tools', 16),
            panel('timeseries', 'Tool calls (top 10)', target('topk(10, sum by (toolName) (rate(gateway_tool_calls_total[5m])))', '{{toolName}}'), { x: 0, y: 17, w: 12, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Tool errors', target('sum by (toolName) (rate(gateway_tool_errors_total[5m]))', '{{toolName}}'), { x: 12, y: 17, w: 12, h: 8 }, { unit: 'ops' }),
            panel('timeseries', 'Tool duration p95 (top 10)', target(`topk(10, histogram_quantile(0.95, sum by (le, toolName) (rate(${hist('gateway_tool_duration')}[5m]))))`, '{{toolName}}'), { x: 0, y: 25, w: 24, h: 8 }, { unit: 'ms' }),
        ],
    });
}

const DASHBOARDS = {
    'ai-gateway-health.json': health,
    'ai-gateway-llm-providers.json': providers,
    'ai-gateway-security.json': security,
    'ai-gateway-agents-mcp.json': agents,
};

function main() {
    const check = process.argv.includes('--check');
    let stale = 0;
    for (const [file, build] of Object.entries(DASHBOARDS)) {
        const json = `${JSON.stringify(build(), null, 2)}\n`;
        const target = path.join(OUT, file);
        const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
        if (check) {
            if (current !== json) { console.error(`stale: ${file} — run node deploy/observability/build-dashboards.js`); stale++; }
        } else {
            fs.writeFileSync(target, json);
            console.log(`${current === json ? 'unchanged' : 'written'}: ${file}`);
        }
    }
    process.exit(stale ? 1 : 0);
}

if (require.main === module) main();
module.exports = { DASHBOARDS };
