// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const log = require('../../../application/helper/Log.js').get('MetricCatalog');

/**
 * MetricCatalog — every metric the gateway emits: logical name (what code
 * passes to recordMetric) → OTel instrument. One place to look when building
 * a dashboard.
 *
 * In Prometheus/Mimir the dots become underscores and units/_total are
 * appended (verified with grafana/otel-lgtm): gateway.llm.requests →
 * gateway_llm_requests_total, gateway.llm.ttft (ms) →
 * gateway_llm_ttft_milliseconds_bucket, gateway.circuit.state →
 * gateway_circuit_state. A rate unit (e.g. '{token}/s') gets translated into a
 * `_per_second` suffix, so rates carry it in the name and declare no unit
 * (gateway.llm.output_tokens_per_second → gateway_llm_output_tokens_per_second_bucket).
 */
const INSTRUMENTS = Object.freeze({
    // ── LLM ─────────────────────────────────────────────────────────────────
    'llm.call': { kind: 'counter', otelName: 'gateway.llm.calls', description: 'Successful LLM calls' },
    'llm.requests': { kind: 'counter', otelName: 'gateway.llm.requests', description: 'Every LLM call, by final status (ok|error|rejected|aborted)' },
    'llm.errors': { kind: 'counter', otelName: 'gateway.llm.errors', description: 'Failed or rejected LLM calls, by error_code' },
    'llm.tokens': { kind: 'histogram', otelName: 'gateway.llm.tokens', unit: 'tokens', description: 'Tokens per LLM call, by type' },
    'llm.latency_ms': { kind: 'histogram', otelName: 'gateway.llm.latency', unit: 'ms', description: 'LLM call latency' },
    'llm.ttft_ms': { kind: 'histogram', otelName: 'gateway.llm.ttft', unit: 'ms', description: 'Time to first token (streams)' },
    'llm.output_tps': { kind: 'histogram', otelName: 'gateway.llm.output_tokens_per_second', description: 'Output tokens per second after the first token (streams)' },
    'llm.fallbacks': { kind: 'counter', otelName: 'gateway.llm.fallbacks', description: 'Virtual-model fallbacks to the next candidate (from, to, error_code)' },
    'llm.retries': { kind: 'counter', otelName: 'gateway.llm.retries', description: 'Provider calls retried (by error_code)' },
    'llm.structured_output_invalid': { kind: 'counter', otelName: 'gateway.llm.structured_output_invalid', description: 'Replies that did not match the requested response_format (each one is retried or fails)' },
    'cache.requests': { kind: 'counter', otelName: 'gateway.cache.requests', description: 'Response cache lookups (result: hit|semantic_hit|miss|refresh|bypass)' },
    'cache.store_errors': { kind: 'counter', otelName: 'gateway.cache.store_errors', description: 'Response cache store failures (direction: read|write) — treated as a miss' },
    'cache.embedding_tokens': { kind: 'counter', otelName: 'gateway.cache.embedding_tokens', description: 'Tokens spent embedding questions for the semantic cache (gateway overhead, not in usage records)' },
    'mcp.tool_changed': { kind: 'counter', otelName: 'gateway.mcp.tool_changed', description: 'MCP tools whose description/schema changed since their last registration (by connection)' },
    'audit.write_errors': { kind: 'counter', otelName: 'gateway.audit.write_errors', description: 'Audit trail write failures (events kept and retried)' },
    'guardrails.triggered': { kind: 'counter', otelName: 'gateway.guardrails.triggered', description: 'Guardrail findings acted on (category, action: block|redact|flag, direction: input|tool_result|output, tenant)' },
    'guardrails.detector_errors': { kind: 'counter', otelName: 'gateway.guardrails.detector_errors', description: 'Content detector failures (adapter = detector name; the policy failMode decides)' },
    'circuit.state': { kind: 'gauge', otelName: 'gateway.circuit.state', description: 'Circuit breaker per provider: 0 closed, 1 half-open, 2 open' },

    // ── Tools / agents ──────────────────────────────────────────────────────
    'tool.call': { kind: 'counter', otelName: 'gateway.tool.calls', description: 'MCP tool calls' },
    'tool.error': { kind: 'counter', otelName: 'gateway.tool.errors', description: 'Failed MCP tool calls' },
    'tool.duration_ms': { kind: 'histogram', otelName: 'gateway.tool.duration', unit: 'ms', description: 'MCP tool call duration' },
    'task.duration_ms': { kind: 'histogram', otelName: 'gateway.task.duration', unit: 'ms', description: 'Agent task duration' },
    'agent.delegation': { kind: 'counter', otelName: 'gateway.agent.delegations', description: 'A2A delegations' },
    'hop_limit.exceeded': { kind: 'counter', otelName: 'gateway.agent.hop_limit_exceeded', description: 'Delegations rejected by MAX_HOPS' },
    'auth.denied': { kind: 'counter', otelName: 'gateway.auth.denied', description: 'Authorization denials' },

    // ── FinOps ──────────────────────────────────────────────────────────────
    'llm.cost': { kind: 'counter', otelName: 'gateway.llm.cost_usd', description: 'Cost of LLM calls in USD (priced models only)' },
    'finops.unpriced_calls': { kind: 'counter', otelName: 'gateway.finops.unpriced_calls', description: 'LLM calls of a model with no price' },
    'finops.rejected': { kind: 'counter', otelName: 'gateway.finops.rejected', description: 'Calls rejected by a budget/quota' },
    'finops.utilization': { kind: 'gauge', otelName: 'gateway.finops.utilization', description: 'Consumption / limit (0–1+) of each budget/quota in its current window — global, tenant and agent scopes' },
    'finops.threshold': { kind: 'counter', otelName: 'gateway.finops.threshold', description: 'Budget/quota thresholds crossed (result: soft|hard), once per window' },
    'finops.downgraded': { kind: 'counter', otelName: 'gateway.finops.downgraded', description: 'Calls switched to a cheaper model by a downgrade limit' },
    'finops.store_errors': { kind: 'counter', otelName: 'gateway.finops.store_errors', description: 'Counter store failures (failMode decides)' },

    // ── Rate limits ─────────────────────────────────────────────────────────
    'ratelimit.rejected': { kind: 'counter', otelName: 'gateway.ratelimit.rejected', description: 'Calls rejected by a per-consumer rate limit (type: requests|tokens)' },
    'ratelimit.store_errors': { kind: 'counter', otelName: 'gateway.ratelimit.store_errors', description: 'Rate limit store failures (failMode decides)' },
    'tool.limited': { kind: 'counter', otelName: 'gateway.tool.limited', description: 'MCP tool calls rejected by a tool rate limit or quota (type: rate|quota)' },
    'documents.extracted': { kind: 'counter', otelName: 'gateway.documents.extracted', description: 'Document attachments turned into text by the gateway' },
    'provider.limited': { kind: 'counter', otelName: 'gateway.provider.limited', description: 'Calls held back by a provider limit (providerLimits) before reaching the provider' },
    'provider.limit_store_errors': { kind: 'counter', otelName: 'gateway.provider.limit_store_errors', description: 'Provider limit store failures (failMode decides)' },
    'legacy.requests': { kind: 'counter', otelName: 'gateway.legacy.requests', description: 'Calls to the deprecated Beesion legacy contract (compatibility.beesionLegacy), by route' },
    'realtime.sessions': { kind: 'gauge', otelName: 'gateway.realtime.sessions', description: 'Realtime voice sessions open on this replica (HPA signal)' },
    'realtime.sessions_rejected': { kind: 'counter', otelName: 'gateway.realtime.sessions_rejected', description: 'Realtime sessions refused or ended by the gateway, by error_code' },
    'usage.provider_cost_adjustments': { kind: 'counter', otelName: 'gateway.usage.provider_cost_adjustments', description: 'Sessions whose estimated cost was adjusted to the cost the provider reported (ElevenLabs)' },
    'tool.cache.requests': { kind: 'counter', otelName: 'gateway.tool.cache.requests', description: 'MCP tool calls looked up in the tool result cache (toolCache), by result: hit | miss' },
    'tool.policy': { kind: 'counter', otelName: 'gateway.tool.policy', description: 'Tool calls decided by a tool policy (toolPolicies), by result: success | already_done | rejected | tool_calls_exhausted | tool_already_done | unknown | timeout' },
    'memory.store_errors': { kind: 'counter', otelName: 'gateway.memory.store_errors', description: 'Conversation memory store failures (action: load | save)' },
    'tool.limit_store_errors': { kind: 'counter', otelName: 'gateway.tool.limit_store_errors', description: 'Tool limit store failures (failMode decides)' },

    // ── Usage records ───────────────────────────────────────────────────────
    'usage.write_errors': { kind: 'counter', otelName: 'gateway.usage.write_errors', description: 'Failed usage-record batch writes' },
    'usage.dropped': { kind: 'counter', otelName: 'gateway.usage.dropped', description: 'Usage records dropped (buffer full or retries exhausted)' },
});

/**
 * Low-cardinality labels only. Anything else (usernames, API keys, task ids,
 * correlation ids…) would multiply series in Prometheus/Mimir; it belongs in
 * traces, logs and usage records.
 */
const ALLOWED_ATTRIBUTES = new Set([
    'provider', 'model', 'route', 'status', 'error_code', 'stream', 'type', 'key', // key: keyRef, a hash — few per LLM
    'tenant', 'agent', 'agentName', 'skill', 'tool', 'toolName', 'role', 'resource', 'action', 'outcome', 'hopCount',
    'scope_type', 'metric', 'window', 'limit_id', 'result', 'category', 'direction', 'from', 'to', 'adapter', 'connection',
]);

const warned = new Set();

/**
 * @param {string} metric - Logical metric name (for the warning).
 * @param {object} [attrs]
 * @returns {object} attrs without disallowed keys or undefined/null values.
 */
function filterAttributes(metric, attrs = {}) {
    const out = {};
    for (const [key, value] of Object.entries(attrs ?? {})) {
        if (value === undefined || value === null) continue;
        if (!ALLOWED_ATTRIBUTES.has(key)) {
            const id = `${metric}:${key}`;
            if (!warned.has(id)) {
                warned.add(id);
                log.warn(`metric "${metric}": attribute "${key}" dropped (not a low-cardinality label, see MetricCatalog.ALLOWED_ATTRIBUTES)`);
            }
            continue;
        }
        out[key] = typeof value === 'number' || typeof value === 'boolean' ? value : String(value);
    }
    return out;
}

module.exports = { INSTRUMENTS, ALLOWED_ATTRIBUTES, filterAttributes };
