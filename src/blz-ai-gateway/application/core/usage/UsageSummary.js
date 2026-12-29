// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const UsageQuery = require('./UsageQuery.js');
const Money = require('../finops/Money.js');

/**
 * UsageSummary — aggregation of usage records ("how much did each tenant
 * spend on each model this month?"), shared by every IUsageRepository that
 * can be read (memory computes it here; mongodb/clickhouse push it down).
 *
 * Request:  { from, to, <filters of UsageQuery>, groupBy: 'tenantId,model' | [...] }
 * Response: { groupBy: [...], rows: [{ <group fields>, ...METRICS }], truncated }
 *
 * Metrics per group:
 *   requests          every call
 *   errors            status error | rejected
 *   aborted           streams the client cut
 *   inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens
 *   costNanoUsd       sum over priced calls in nano-USD (integer, exact — Money.js); records
 *                     written before nano-USD count their costMicroUsd × 1000
 *   costMicroUsd      the same in micro-USD (costNanoUsd / 1000, up to 3 decimals)
 *   unpricedRequests  successful calls of a model with no price — the cost
 *                     leaves them out, so a non-zero value means it's a lower bound
 *   audioSeconds, audioInputTokens, audioOutputTokens   (STT minutes, realtime/voice audio tokens)
 *   avgDurationMs, avgTtftMs   averages (null when no call had the value; TTFT = streams only).
 *                     Percentiles (p95…) come from the `gateway.llm.*` histograms in
 *                     Prometheus/Grafana, not from here.
 *   firstAt, lastAt   first and last call of the group (ISO) — e.g. start/end of a session
 */

const GROUP_FIELDS = ['tenantId', 'accountId', 'username', 'credentialId', 'agentName', 'adapterId', 'model', 'route', 'status', 'errorCode', 'httpStatus', 'day', 'month', 'hour', 'minute', 'promptName', 'promptVersion', 'experiment', 'variant', 'region', 'sessionId', 'parentSessionId'];
const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheWriteTokens', 'cacheReadTokens'];
const AUDIO_FIELDS = ['audioSeconds', 'audioInputTokens', 'audioOutputTokens'];
const BASE_METRICS = ['requests', 'errors', 'aborted', ...TOKEN_FIELDS, 'costMicroUsd', 'unpricedRequests'];
const METRICS = [...BASE_METRICS, ...AUDIO_FIELDS, 'costNanoUsd']; // summed (costMicroUsd is derived from costNanoUsd)
const AVG_METRICS = ['avgDurationMs', 'avgTtftMs'];
const TIME_METRICS = ['firstAt', 'lastAt'];
const MAX_GROUPS = 10000;

function badRequest(message) {
    return Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_USAGE_QUERY' });
}

module.exports = {
    GROUP_FIELDS,
    METRICS,
    AVG_METRICS,
    TIME_METRICS,
    MAX_GROUPS,

    /**
     * @param {object} raw - query params
     * @returns {object} UsageQuery filter + groupBy (array, validated)
     */
    normalize(raw = {}) {
        const { groupBy, limit, cursor, ...rest } = raw;
        const filter = UsageQuery.normalize({ ...rest, limit: 1 });
        delete filter.limit;
        delete filter.cursor;
        const list = Array.isArray(groupBy) ? groupBy : String(groupBy ?? '').split(',');
        const fields = list.map(f => String(f).trim()).filter(Boolean);
        for (const f of fields) {
            if (!GROUP_FIELDS.includes(f)) throw badRequest(`"groupBy" field "${f}" not supported. Available: ${GROUP_FIELDS.join(', ')}`);
        }
        if (new Set(fields).size !== fields.length) throw badRequest('"groupBy" repeats a field');
        filter.groupBy = fields;
        return filter;
    },

    /** Value of a group field for a record (day/month derived from the timestamp, UTC). */
    groupValue(record, field) {
        if (field === 'day') return String(record.timestamp ?? '').slice(0, 10) || null;
        if (field === 'month') return String(record.timestamp ?? '').slice(0, 7) || null;
        if (field === 'hour') return String(record.timestamp ?? '').slice(0, 13) || null;     // 2026-11-20T14
        if (field === 'minute') return String(record.timestamp ?? '').slice(0, 16) || null;   // 2026-11-20T14:05
        return record[field] ?? null;
    },

    /** In-memory aggregation (MemoryUsageRepository; also the reference for the other adapters). */
    aggregate(records, groupBy) {
        const groups = new Map();
        for (const r of records) {
            const keyValues = groupBy.map(f => module.exports.groupValue(r, f));
            const key = JSON.stringify(keyValues);
            let row = groups.get(key);
            if (!row) {
                row = Object.fromEntries(groupBy.map((f, i) => [f, keyValues[i]]));
                for (const m of METRICS) row[m] = 0;
                row.firstAt = null;
                row.lastAt = null;
                Object.defineProperty(row, '_avg', { value: { d: 0, dn: 0, t: 0, tn: 0 }, enumerable: false });
                groups.set(key, row);
            }
            if (Number.isFinite(r.durationMs)) { row._avg.d += r.durationMs; row._avg.dn += 1; }
            if (Number.isFinite(r.ttftMs)) { row._avg.t += r.ttftMs; row._avg.tn += 1; }
            if (r.timestamp && (!row.firstAt || r.timestamp < row.firstAt)) row.firstAt = r.timestamp;
            if (r.timestamp && (!row.lastAt || r.timestamp > row.lastAt)) row.lastAt = r.timestamp;
            row.requests += 1;
            if (r.status === 'error' || r.status === 'rejected') row.errors += 1;
            if (r.status === 'aborted') row.aborted += 1;
            for (const t of [...TOKEN_FIELDS, ...AUDIO_FIELDS]) row[t] += Number(r[t]) || 0;
            const nano = Money.nanoOf(r);
            if (nano !== null) row.costNanoUsd = Money.add(row.costNanoUsd, nano);
            else if (r.status === 'ok') row.unpricedRequests += 1;
        }
        const rows = [...groups.values()].map(({ ...row }) => module.exports.withCost(row)); // drops _avg (non-enumerable)
        let i = 0;
        for (const g of groups.values()) {
            rows[i].avgDurationMs = g._avg.dn ? Math.round(g._avg.d / g._avg.dn) : null;
            rows[i].avgTtftMs = g._avg.tn ? Math.round(g._avg.t / g._avg.tn) : null;
            i++;
        }
        return module.exports.sortRows(rows, groupBy);
    },

    /**
     * A summary row with its cost fields set from `costNanoUsd` (a number or a numeric string, as
     * 64-bit sums come back from ClickHouse): costNanoUsd as a number, costMicroUsd = nano / 1000.
     */
    withCost(row) {
        const nano = Money.round(row.costNanoUsd) ?? 0;
        row.costNanoUsd = nano;
        row.costMicroUsd = Money.microFromNano(nano);
        return row;
    },

    /** Most expensive first, then most requests, then by group values — stable across adapters. */
    sortRows(rows, groupBy) {
        const cost = (r) => r.costNanoUsd ?? Money.nanoOf(r) ?? 0;
        return rows.sort((a, b) => (cost(a) === cost(b) ? 0 : cost(a) < cost(b) ? 1 : -1)
            || (b.requests - a.requests)
            || JSON.stringify(groupBy.map(f => a[f])).localeCompare(JSON.stringify(groupBy.map(f => b[f]))));
    },

    /** Caps the number of groups (a groupBy on username over a year could be huge). */
    result(rows, groupBy) {
        return { groupBy, rows: rows.slice(0, MAX_GROUPS), truncated: rows.length > MAX_GROUPS };
    },

    /** CSV (RFC 4180) of a summary: group columns, then the metrics, then costUsd. */
    toCsv(summary) {
        // New columns go after costUsd, so the existing ones keep their positions for chargeback imports.
        const columns = [...summary.groupBy, ...BASE_METRICS, 'costUsd', ...AUDIO_FIELDS, ...AVG_METRICS, ...TIME_METRICS, 'costNanoUsd'];
        const cell = (v) => {
            if (v === null || v === undefined) return '';
            const s = String(v);
            // Neutralize spreadsheet formulas (CSV injection) and quote when needed.
            const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
            return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
        };
        const lines = [columns.join(',')];
        for (const row of summary.rows) {
            lines.push(columns.map(c => cell(c === 'costUsd' ? Money.usdFromNano(row.costNanoUsd ?? Money.nanoOf(row) ?? 0) : row[c])).join(','));
        }
        return lines.join('\r\n') + '\r\n';
    },
};
