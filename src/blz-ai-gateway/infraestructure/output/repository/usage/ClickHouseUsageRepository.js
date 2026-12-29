// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IUsageRepository = require('../../../../application/ports/persistence/IUsageRepository.js');
const UsageQuery = require('../../../../application/core/usage/UsageQuery.js');
const UsageSummary = require('../../../../application/core/usage/UsageSummary.js');
const Money = require('../../../../application/core/finops/Money.js');

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

// record field → [column, ClickHouse type]
const COLUMNS = [
    ['id', 'id', 'UUID'],
    ['timestamp', 'timestamp', "DateTime64(3, 'UTC')"],
    ['durationMs', 'duration_ms', 'UInt32'],
    ['ttftMs', 'ttft_ms', 'Nullable(UInt32)'],
    ['correlationId', 'correlation_id', 'String'],
    ['traceId', 'trace_id', 'String'],
    ['taskId', 'task_id', 'String'],
    ['parentTaskId', 'parent_task_id', 'String'],
    ['route', 'route', 'LowCardinality(String)'],
    ['entrypoint', 'entrypoint', 'LowCardinality(String)'],
    ['transport', 'transport', 'LowCardinality(String)'],
    ['stream', 'stream', 'Bool'],
    ['username', 'username', 'String'],
    ['credentialId', 'credential_id', 'String'],
    ['accountId', 'account_id', 'String'],
    ['tenantId', 'tenant_id', 'LowCardinality(String)'],
    ['agentName', 'agent_name', 'LowCardinality(String)'],
    ['requestedModel', 'requested_model', 'LowCardinality(String)'],
    ['adapterId', 'adapter_id', 'LowCardinality(String)'],
    ['model', 'model', 'LowCardinality(String)'],
    ['inputTokens', 'input_tokens', 'UInt32'],
    ['outputTokens', 'output_tokens', 'UInt32'],
    ['cacheWriteTokens', 'cache_write_tokens', 'UInt32'],
    ['cacheReadTokens', 'cache_read_tokens', 'UInt32'],
    ['costMicroUsd', 'cost_micro_usd', 'Nullable(Int64)'],
    ['priceVersion', 'price_version', 'String'],
    ['status', 'status', 'LowCardinality(String)'],
    ['stopReason', 'stop_reason', 'LowCardinality(String)'],
    ['errorCode', 'error_code', 'LowCardinality(String)'],
    ['httpStatus', 'http_status', 'UInt16'],
    ['cache', 'cache', 'LowCardinality(String)'],
    ['fallbackFrom', 'fallback_from', 'String'],
    ['attempts', 'attempts', 'UInt8'],
    ['contentRequest', 'content_request', 'Nullable(String)'],
    ['contentResponse', 'content_response', 'Nullable(String)'],
    // Added after the first release: init() also ALTERs tables created before them.
    ['audioSeconds', 'audio_seconds', 'Nullable(Float64)'],
    ['images', 'images', 'Nullable(UInt32)'],
    ['promptName', 'prompt_name', 'Nullable(String)'],
    ['promptVersion', 'prompt_version', 'Nullable(String)'],
    ['experiment', 'experiment', 'Nullable(String)'],
    ['variant', 'variant', 'Nullable(String)'],
    ['region', 'region', 'Nullable(String)'],
    ['sessionId', 'session_id', 'Nullable(String)'],
    ['parentSessionId', 'parent_session_id', 'Nullable(String)'],
    ['characters', 'characters', 'Nullable(UInt32)'],
    ['audioInputTokens', 'audio_input_tokens', 'Nullable(UInt32)'],
    ['audioOutputTokens', 'audio_output_tokens', 'Nullable(UInt32)'],
    ['internal', 'is_internal', 'Bool'],
    ['reasoningTokens', 'reasoning_tokens', 'Nullable(UInt32)'],
    ['errorMessage', 'error_message', 'Nullable(String)'],
    ['imageInputTokens', 'image_input_tokens', 'Nullable(UInt32)'],
    ['providerSessionId', 'provider_session_id', 'Nullable(String)'],
    // Integer nano-USD (exact); cost_micro_usd stays for records written before it (whole micro-USD).
    ['costNanoUsd', 'cost_nano_usd', 'Nullable(Int64)'],
];
const ADDED_COLUMNS = ['audio_seconds', 'images', 'prompt_name', 'prompt_version', 'experiment', 'variant', 'region', 'session_id', 'parent_session_id', 'characters', 'audio_input_tokens', 'audio_output_tokens', 'is_internal', 'reasoning_tokens', 'error_message', 'image_input_tokens', 'provider_session_id', 'cost_nano_usd'];
const NULLABLE = new Set(COLUMNS.filter(c => c[2].startsWith('Nullable')).map(c => c[1]));
const FILTER_COLUMNS = {
    username: 'username', accountId: 'account_id', tenantId: 'tenant_id', credentialId: 'credential_id',
    adapterId: 'adapter_id', model: 'model', status: 'status', route: 'route', taskId: 'task_id',
    correlationId: 'correlation_id', agentName: 'agent_name', sessionId: 'session_id', providerSessionId: 'provider_session_id',
};

/**
 * ClickHouseUsageRepository — usage records in ClickHouse, over its HTTP
 * interface (axios, already a dependency — no ClickHouse client needed).
 *
 * Creates the table on init() when missing (MergeTree, partitioned by month,
 * ordered by (tenant_id, timestamp), TTL `retentionDays`). Every value goes
 * through ClickHouse query parameters (`{name:Type}`), never string-built SQL.
 *
 * Same config shape as every other usecase — the table is the `collection`,
 * the server is `persistence.connections.clickhouse`:
 *
 *   persistence:
 *     usecases:
 *       usage:
 *         adapter:       clickhouse
 *         collection:    GatewayUsage   # table, created if missing
 *         retentionDays: 90
 *     connections:
 *       clickhouse: $BEE_AI_CLICKHOUSE_CONNECTION
 *       # {"url":"http://clickhouse:8123","database":"bee_ai","username":"…","password":"…"}
 *       # the database must exist; username/password optional
 */
module.exports = class ClickHouseUsageRepository extends IUsageRepository {

    /**
     * @param {object} connection - { url, database='default', username?, password?, timeoutMs=10000 }
     * @param {string} collection - Table name.
     * @param {object} [opts]     - { retentionDays = 90, http } (http: axios-like, tests)
     */
    constructor(connection = {}, collection, { retentionDays = 90, http } = {}) {
        super();
        const { url, database = 'default', username, password, timeoutMs = 10000 } = connection ?? {};
        const table = collection;
        if (!url) throw new Error('[ClickHouseUsageRepository] persistence.connections.clickhouse.url is required');
        if (!table) throw new Error('[ClickHouseUsageRepository] collection (table name) is required');
        for (const [name, value] of [['database', database], ['table', table]]) {
            if (!IDENTIFIER.test(value)) throw new Error(`[ClickHouseUsageRepository] invalid ${name} "${value}"`);
        }
        if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error('[ClickHouseUsageRepository] retentionDays must be a positive integer');
        this._url = url.replace(/\/+$/, '') + '/';
        this._table = `${database}.${table}`;
        this._retentionDays = retentionDays;
        this._timeoutMs = timeoutMs;
        this._headers = {};
        if (username) this._headers['X-ClickHouse-User'] = username;
        if (password) this._headers['X-ClickHouse-Key'] = password;
        this._http = http ?? require('axios');
    }

    /** Creates the table if missing. */
    async init() {
        const columns = COLUMNS.map(([, column, type]) => `${column} ${type}`).join(',\n  ');
        await this._post(`CREATE TABLE IF NOT EXISTS ${this._table} (\n  ${columns}\n) ENGINE = MergeTree\n`
            + 'PARTITION BY toYYYYMM(timestamp)\nORDER BY (tenant_id, timestamp)\n'
            + `TTL toDateTime(timestamp) + INTERVAL ${this._retentionDays} DAY`);
        for (const name of ADDED_COLUMNS) {
            const [, column, type] = COLUMNS.find(c => c[1] === name);
            await this._post(`ALTER TABLE ${this._table} ADD COLUMN IF NOT EXISTS ${column} ${type}`);
        }
        return this;
    }

    async append(records) {
        if (!records.length) return;
        const body = records.map(r => JSON.stringify(toRow(r))).join('\n');
        await this._post(body, { query: `INSERT INTO ${this._table} FORMAT JSONEachRow`, date_time_input_format: 'best_effort' });
    }

    /** A mutation (ALTER TABLE … UPDATE), applied asynchronously by ClickHouse; count unknown. */
    async anonymizeUser(username, alias) {
        await this._post(`ALTER TABLE ${this._table} UPDATE username = {alias:String}, content_request = NULL, content_response = NULL WHERE username = {username:String}`,
            { param_alias: alias, param_username: username });
        return null;
    }

    async get(id) {
        const { data } = await this._post(`SELECT * FROM ${this._table} WHERE id = {id:UUID} LIMIT 1 FORMAT JSON`, { param_id: id, date_time_output_format: 'iso' })
            .catch(err => { if (isBadUuid(err)) return { data: { data: [] } }; throw err; });
        const row = data?.data?.[0];
        return row ? fromRow(row) : null;
    }

    async summarize(filter) {
        const { where, params } = this._where(filter);
        const groupExpr = {
            tenantId: 'tenant_id', accountId: 'account_id', username: 'username', credentialId: 'credential_id',
            agentName: 'agent_name', adapterId: 'adapter_id', model: 'model', route: 'route', status: 'status',
            errorCode: 'error_code', httpStatus: 'http_status',
            day: "toString(toDate(timestamp, 'UTC'))", month: "formatDateTime(timestamp, '%Y-%m', 'UTC')",
            promptName: "ifNull(prompt_name, '')", promptVersion: "ifNull(prompt_version, '')", experiment: "ifNull(experiment, '')", variant: "ifNull(variant, '')", region: "ifNull(region, '')",
            sessionId: "ifNull(session_id, '')", parentSessionId: "ifNull(parent_session_id, '')",
            hour: "formatDateTime(timestamp, '%Y-%m-%dT%H', 'UTC')", minute: "formatDateTime(timestamp, '%Y-%m-%dT%H:%i', 'UTC')",
        };
        const groups = filter.groupBy.map(f => `${groupExpr[f]} AS ${f}`);
        const sql = `SELECT ${[...groups,
            'count() AS requests',
            "countIf(status IN ('error', 'rejected')) AS errors",
            "countIf(status = 'aborted') AS aborted",
            'sum(input_tokens) AS inputTokens', 'sum(output_tokens) AS outputTokens',
            'sum(cache_write_tokens) AS cacheWriteTokens', 'sum(cache_read_tokens) AS cacheReadTokens',
            'sum(ifNull(audio_seconds, 0)) AS audioSeconds', 'sum(ifNull(audio_input_tokens, 0)) AS audioInputTokens',
            'sum(ifNull(audio_output_tokens, 0)) AS audioOutputTokens',
            'round(avg(duration_ms)) AS avgDurationMs', 'round(avg(ttft_ms)) AS avgTtftMs',
            "formatDateTime(min(timestamp), '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS firstAt",
            "formatDateTime(max(timestamp), '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS lastAt",
            // Integer nano-USD; rows written before cost_nano_usd: cost_micro_usd × 1000.
            'sum(ifNull(cost_nano_usd, ifNull(cost_micro_usd, 0) * 1000)) AS costNanoUsd',
            "countIf(status = 'ok' AND cost_nano_usd IS NULL AND cost_micro_usd IS NULL) AS unpricedRequests",
        ].join(', ')} FROM ${this._table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
            + `${filter.groupBy.length ? ` GROUP BY ${filter.groupBy.join(', ')}` : ''}`
            + ` ORDER BY costNanoUsd DESC, requests DESC LIMIT ${UsageSummary.MAX_GROUPS + 1} FORMAT JSON`;
        const { data } = await this._post(sql, params);
        const rows = (data?.data ?? []).map(row => {
            const out = {};
            for (const f of filter.groupBy) out[f] = row[f] === '' ? null : row[f];
            for (const m of UsageSummary.METRICS) out[m] = Number(row[m]) || 0; // 64-bit sums come back quoted
            out.costNanoUsd = row.costNanoUsd ?? 0; // kept as the quoted string: withCost() reads it exactly
            UsageSummary.withCost(out);
            for (const m of UsageSummary.AVG_METRICS) out[m] = row[m] === null || row[m] === undefined || Number.isNaN(Number(row[m])) ? null : Number(row[m]);
            for (const m of UsageSummary.TIME_METRICS) out[m] = row[m] ? new Date(String(row[m]).replace(/(\.\d{3})\d*Z$/, '$1Z')).toISOString() : null;
            if (out.httpStatus !== undefined && out.httpStatus !== null) out.httpStatus = Number(out.httpStatus);
            return out;
        });
        return UsageSummary.result(UsageSummary.sortRows(rows, filter.groupBy), filter.groupBy);
    }

    _where(filter) {
        const where = [];
        const params = {};
        if (filter.from) { where.push("timestamp >= parseDateTime64BestEffort({from:String}, 3, 'UTC')"); params.param_from = filter.from; }
        if (filter.to) { where.push("timestamp < parseDateTime64BestEffort({to:String}, 3, 'UTC')"); params.param_to = filter.to; }
        for (const [field, column] of Object.entries(FILTER_COLUMNS)) {
            if (filter[field] === undefined) continue;
            where.push(`${column} = {${field}:String}`);
            params[`param_${field}`] = filter[field];
        }
        if (filter.internal !== undefined) { where.push('is_internal = {internal:Bool}'); params.param_internal = String(filter.internal); }
        if (filter.statusIn) { where.push('status IN {statusIn:Array(String)}'); params.param_statusIn = `[${filter.statusIn.map(s => `'${s}'`).join(',')}]`; }
        if (filter.sessionIdPrefix) { where.push('startsWith(ifNull(session_id, \'\'), {sidPrefix:String})'); params.param_sidPrefix = filter.sessionIdPrefix; }
        return { where, params };
    }

    async query(rawFilter = {}) {
        const filter = UsageQuery.normalize(rawFilter);
        const where = [];
        const params = {};
        if (filter.from) { where.push("timestamp >= parseDateTime64BestEffort({from:String}, 3, 'UTC')"); params.param_from = filter.from; }
        if (filter.to) { where.push("timestamp < parseDateTime64BestEffort({to:String}, 3, 'UTC')"); params.param_to = filter.to; }
        for (const [field, column] of Object.entries(FILTER_COLUMNS)) {
            if (filter[field] === undefined) continue;
            where.push(`${column} = {${field}:String}`);
            params[`param_${field}`] = filter[field];
        }
        if (filter.internal !== undefined) { where.push('is_internal = {internal:Bool}'); params.param_internal = String(filter.internal); }
        if (filter.statusIn) { where.push('status IN {statusIn:Array(String)}'); params.param_statusIn = `[${filter.statusIn.map(s => `'${s}'`).join(',')}]`; }
        if (filter.sessionIdPrefix) { where.push('startsWith(ifNull(session_id, \'\'), {sidPrefix:String})'); params.param_sidPrefix = filter.sessionIdPrefix; }
        if (filter.cursor) {
            where.push("(timestamp, id) < (parseDateTime64BestEffort({cursorT:String}, 3, 'UTC'), toUUID({cursorI:String}))");
            params.param_cursorT = filter.cursor.timestamp;
            params.param_cursorI = filter.cursor.id;
        }
        const sql = `SELECT * FROM ${this._table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} `
            + `ORDER BY timestamp DESC, id DESC LIMIT ${filter.limit + 1} FORMAT JSON`;
        const { data } = await this._post(sql, { ...params, date_time_output_format: 'iso' });
        const rows = (data?.data ?? []).map(fromRow);
        const page = rows.slice(0, filter.limit);
        return { records: page, nextCursor: rows.length > filter.limit ? UsageQuery.encodeCursor(page[page.length - 1]) : null };
    }

    async _post(body, params = {}) {
        try {
            return await this._http.post(this._url, body, {
                params, headers: { ...this._headers, 'Content-Type': 'text/plain' }, timeout: this._timeoutMs, responseType: 'json',
            });
        } catch (err) {
            const detail = typeof err.response?.data === 'string' ? err.response.data.slice(0, 300) : err.message;
            throw Object.assign(new Error(`[ClickHouseUsageRepository] ${detail}`), { cause: err, status: err.response?.status });
        }
    }
};

function toRow(record) {
    const row = {};
    const source = { ...record, contentRequest: record.content?.request ?? null, contentResponse: record.content?.response ?? null };
    // cost_micro_usd is Int64 (tables of earlier versions): whole micro-USD; the exact value is cost_nano_usd.
    const nano = Money.nanoOf(record);
    source.costNanoUsd = nano;
    source.costMicroUsd = Money.microRoundedFromNano(nano);
    for (const [field, column] of COLUMNS) {
        const value = source[field];
        row[column] = value === undefined || value === null ? (NULLABLE.has(column) ? null : defaultFor(column)) : value;
    }
    return row;
}

function defaultFor(column) {
    const type = COLUMNS.find(c => c[1] === column)[2];
    if (type.startsWith('UInt') || type.startsWith('Int')) return 0;
    if (type === 'Bool') return false;
    return '';
}

function fromRow(row) {
    const record = {};
    for (const [field, column, type] of COLUMNS) {
        let value = row[column];
        if (value === '' && type.includes('String') && !NULLABLE.has(column)) value = null;
        if (typeof value === 'string' && /Int\d+/.test(type)) value = Number(value); // 64-bit ints come back quoted
        record[field] = value ?? null;
    }
    if (typeof record.timestamp === 'string' && !record.timestamp.endsWith('Z')) record.timestamp = new Date(record.timestamp + 'Z').toISOString();
    // Exact cost from nano-USD; rows written before it keep their whole micro-USD.
    record.costNanoUsd = Money.round(row.cost_nano_usd) ?? Money.nanoFromMicro(record.costMicroUsd);
    record.costMicroUsd = Money.microFromNano(record.costNanoUsd);
    record.content = record.contentRequest || record.contentResponse ? { request: record.contentRequest, response: record.contentResponse } : null;
    delete record.contentRequest;
    delete record.contentResponse;
    return record;
}

function isBadUuid(err) {
    return /UUID|CANNOT_PARSE/i.test(err?.message ?? '');
}
