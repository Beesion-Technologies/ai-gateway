// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IAuditRepository = require('../../../../application/ports/persistence/IAuditRepository.js');

const IDENT = /^[A-Za-z0-9_]{1,128}$/;

/** limit (≤ 1000) and offset of a query. */
function page(f) {
    const offset = Math.max(0, Number.parseInt(f.offset, 10) || 0);
    return { limit: Math.min(Number(f.limit) || 100, 1000), offset };
}

function matches(e, f) {
    return (!f.actor || e.actor?.username === f.actor)
        && (!f.actorTenant || e.actor?.tenantId === f.actorTenant)
        && (!f.action || e.action === f.action)
        && (!f.resourceType || e.resource?.type === f.resourceType)
        && (!f.resourceId || e.resource?.id === f.resourceId)
        && (!f.outcome || e.outcome === f.outcome)
        && (!f.from || e.timestamp >= f.from)
        && (!f.to || e.timestamp <= f.to);
}

/** In-process, bounded (tests, single replica). */
class MemoryAuditRepository extends IAuditRepository {
    constructor({ max = 50000 } = {}) { super(); this._events = []; this._max = max; }
    async append(events) {
        this._events.push(...events.map(e => structuredClone(e)));
        if (this._events.length > this._max) this._events.splice(0, this._events.length - this._max);
    }
    async query(f = {}) {
        const { limit, offset } = page(f);
        const all = this._events.filter(e => matches(e, f)).sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
        return { events: all.slice(offset, offset + limit), total: all.length, limit, offset };
    }
    async get(id) { const e = this._events.find(x => x.id === id); return e ? structuredClone(e) : null; }
}

/** MongoDB: one document per event in `collection` (insert only). */
class MongoDbAuditRepository extends IAuditRepository {
    constructor(connection, collection, { mongo } = {}) {
        super();
        if (!collection) throw new Error('[MongoDbAuditRepository] collection is required');
        this._connection = connection;
        this._collection = collection;
        this._mongo = mongo ?? require('@blazedpath/commons').BlzMongodb;
    }
    async append(events) {
        if (events.length) await this._mongo.mongodbInsertMany(this._connection, this._collection, events.map(e => ({ ...e })));
    }
    async query(f = {}) {
        const q = {};
        if (f.actor) q['actor.username'] = { $eq: f.actor };
        if (f.actorTenant) q['actor.tenantId'] = { $eq: f.actorTenant };
        if (f.action) q.action = { $eq: f.action };
        if (f.resourceType) q['resource.type'] = { $eq: f.resourceType };
        if (f.resourceId) q['resource.id'] = { $eq: f.resourceId };
        if (f.outcome) q.outcome = { $eq: f.outcome };
        if (f.from || f.to) q.timestamp = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lte: f.to } : {}) };
        const { limit, offset } = page(f);
        const [rows, total] = await Promise.all([
            this._mongo.mongodbFind(this._connection, this._collection, q, { sort: { timestamp: -1 }, skip: offset, limit }),
            this._mongo.mongodbCountDocuments(this._connection, this._collection, q),
        ]);
        return { events: rows.map(({ _id, ...e }) => e), total: Number(total) || 0, limit, offset };
    }
    async get(id) {
        const doc = await this._mongo.mongodbFindOne(this._connection, this._collection, { id: { $eq: String(id) } });
        if (!doc) return null;
        const { _id, ...e } = doc;
        return e;
    }
}

/**
 * ClickHouse: MergeTree table, INSERT only (give the connection's user only the INSERT/SELECT
 * grants for real immutability). Same connection as usage records (persistence.connections.clickhouse).
 */
class ClickHouseAuditRepository extends IAuditRepository {
    constructor({ url, database = 'default', username, password, timeoutMs = 5000 } = {}, table, { http } = {}) {
        super();
        if (!url) throw new Error('[ClickHouseAuditRepository] persistence.connections.clickhouse.url is required');
        if (!IDENT.test(database) || !IDENT.test(table ?? '')) throw new Error('[ClickHouseAuditRepository] invalid database/table');
        this._url = url.replace(/\/+$/, '') + '/';
        this._table = `${database}.${table}`;
        this._headers = {};
        if (username) this._headers['X-ClickHouse-User'] = username;
        if (password) this._headers['X-ClickHouse-Key'] = password;
        this._timeoutMs = timeoutMs;
        this._http = http ?? require('axios');
    }
    _post(body, params = {}) {
        return this._http.post(this._url, body, { params, headers: this._headers, timeout: this._timeoutMs });
    }
    async init() {
        await this._post(`CREATE TABLE IF NOT EXISTS ${this._table} (
  id UUID, timestamp DateTime64(3, 'UTC'), actor_username String, actor_roles Array(String), actor_credential_id String,
  action LowCardinality(String), resource_type LowCardinality(String), resource_id String,
  outcome LowCardinality(String), error_code String, http_status UInt16, params String, correlation_id String, transport LowCardinality(String)
) ENGINE = MergeTree PARTITION BY toYYYYMM(timestamp) ORDER BY (timestamp, action)`);
        // Added later: tables created before get them.
        for (const col of ['actor_tenant_id String', 'before Nullable(String)', 'after Nullable(String)']) {
            await this._post(`ALTER TABLE ${this._table} ADD COLUMN IF NOT EXISTS ${col}`);
        }
        return this;
    }
    async append(events) {
        if (!events.length) return;
        const rows = events.map(e => JSON.stringify({
            id: e.id, timestamp: e.timestamp, actor_username: e.actor?.username ?? '', actor_roles: e.actor?.roles ?? [], actor_credential_id: e.actor?.credentialId ?? '',
            action: e.action, resource_type: e.resource?.type ?? '', resource_id: e.resource?.id ?? '', outcome: e.outcome, error_code: e.errorCode ?? '',
            http_status: e.httpStatus ?? 0, params: JSON.stringify(e.params ?? null), correlation_id: e.correlationId ?? '', transport: e.transport ?? '',
            actor_tenant_id: e.actor?.tenantId ?? '',
            before: e.before === undefined ? null : JSON.stringify(e.before), after: e.after === undefined ? null : JSON.stringify(e.after),
        })).join('\n');
        await this._post(rows, { query: `INSERT INTO ${this._table} FORMAT JSONEachRow`, date_time_input_format: 'best_effort' });
    }
    async query(f = {}) {
        const where = [];
        const params = { date_time_output_format: 'iso' };
        const add = (cond, name, value) => { where.push(cond); params[`param_${name}`] = value; };
        if (f.actor) add('actor_username = {actor:String}', 'actor', f.actor);
        if (f.actorTenant) add('actor_tenant_id = {atn:String}', 'atn', f.actorTenant);
        if (f.action) add('action = {action:String}', 'action', f.action);
        if (f.resourceType) add('resource_type = {rt:String}', 'rt', f.resourceType);
        if (f.resourceId) add('resource_id = {rid:String}', 'rid', f.resourceId);
        if (f.outcome) add('outcome = {outcome:String}', 'outcome', f.outcome);
        if (f.from) add('timestamp >= parseDateTime64BestEffort({from:String})', 'from', f.from);
        if (f.to) add('timestamp <= parseDateTime64BestEffort({to:String})', 'to', f.to);
        const { limit, offset } = page(f);
        const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
        const [{ data }, count] = await Promise.all([
            this._post(`SELECT * FROM ${this._table}${whereSql} ORDER BY timestamp DESC LIMIT ${limit} OFFSET ${offset} FORMAT JSON`, params),
            this._post(`SELECT count() AS total FROM ${this._table}${whereSql} FORMAT JSON`, params),
        ]);
        return { events: (data?.data ?? []).map(fromRow), total: Number(count?.data?.data?.[0]?.total) || 0, limit, offset };
    }
    async get(id) {
        const { data } = await this._post(`SELECT * FROM ${this._table} WHERE id = toUUIDOrNull({id:String}) LIMIT 1 FORMAT JSON`, { date_time_output_format: 'iso', param_id: String(id) });
        const row = data?.data?.[0];
        return row ? fromRow(row) : null;
    }
}

function fromRow(r) {
    const json = (v) => (v === null || v === undefined || v === '' ? undefined : JSON.parse(v));
    const event = {
        id: r.id, timestamp: r.timestamp, actor: { username: r.actor_username || null, roles: r.actor_roles, credentialId: r.actor_credential_id || null, tenantId: r.actor_tenant_id || null },
        action: r.action, resource: { type: r.resource_type || null, id: r.resource_id || null }, outcome: r.outcome, errorCode: r.error_code || null,
        httpStatus: Number(r.http_status) || null, params: JSON.parse(r.params || 'null'), correlationId: r.correlation_id || null, transport: r.transport || null,
    };
    const before = json(r.before);
    const after = json(r.after);
    if (before !== undefined) event.before = before;
    if (after !== undefined) event.after = after;
    return event;
}

/** Kafka / Redis Streams (towards a SIEM): write-only. */
class MessagingAuditRepository extends IAuditRepository {
    constructor({ messageProvider, topic = 'gateway.audit' }) {
        super();
        if (!messageProvider) throw new Error('[MessagingAuditRepository] messageProvider is required');
        this._provider = messageProvider;
        this._topic = topic;
        this._connected = null;
    }
    get readable() { return false; }
    async append(events) {
        if (!events.length) return;
        this._connected ??= this._provider.connect().catch((err) => { this._connected = null; throw err; });
        await this._connected;
        await this._provider.publish(this._topic, { type: 'gateway.audit', events });
    }
    async query() { throw Object.assign(new Error('audit events are published to a message topic and cannot be queried from the gateway'), { httpStatus: 501, code: 'AUDIT_NOT_QUERYABLE' }); }
}

module.exports = { MemoryAuditRepository, MongoDbAuditRepository, ClickHouseAuditRepository, MessagingAuditRepository };
