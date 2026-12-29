// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const RequestContext = require('../../helper/RequestContext.js');
const ForbiddenError = require('../../helper/ForbiddenError.js');
const log = require('../../helper/Log.js').get('Audit');

const SENSITIVE_KEY = /api[-_]?key|apikey|secret|password|passwd|token|plaintext|authorization|cookie|credential|private[-_]?key/i;
const MAX_PARAMS_CHARS = 4000;
const MAX_SNAPSHOT_CHARS = 16000;

/**
 * AuditService — append-only record of administrative operations: who did what,
 * to which resource, with which outcome. Buffered and written in batches off the request
 * path; every event is also logged (module `Audit`) so Loki/Alloy can forward it to a SIEM.
 *
 * Parameters are kept REDACTED: any key that looks like a secret, plus the positional
 * secrets each audited method declares (e.g. the plaintext key of tenantSetLlm), become
 * "[REDACTED]"; long values are truncated. Results are never stored (they may hold secrets
 * shown once, like a new API key).
 *
 * failMode open (default, D11): a store failure never blocks the operation — it is counted
 * (gateway.audit.write_errors) and retried with the next batch. closed: the operation is
 * refused (503 AUDIT_UNAVAILABLE) while recent writes are failing.
 */
module.exports = class AuditService {

    constructor({ repository, telemetry = null, readerRoles = null, failMode = 'open', batchSize = 200, flushMs = 2000, now = Date.now }) {
        this._repository = repository;
        this._telemetry = telemetry;
        this._readerRoles = readerRoles?.length ? new Set(readerRoles) : null;
        this._failMode = failMode === 'closed' ? 'closed' : 'open';
        this._batchSize = batchSize;
        this._flushMs = flushMs;
        this._now = now;
        this._buffer = [];
        this._timer = null;
        this._flushing = null;
        this._failing = false;
    }

    start() {
        if (!this._timer && this._flushMs > 0) {
            this._timer = setInterval(() => { this.flush().catch(() => {}); }, this._flushMs);
            this._timer.unref?.();
        }
        return this;
    }

    /** With failMode closed, refuses an operation while the audit store is failing. */
    assertAvailable() {
        if (this._failMode === 'closed' && this._failing) {
            throw Object.assign(new Error('the audit trail is unavailable: administrative changes are refused (failMode closed)'), { httpStatus: 503, code: 'AUDIT_UNAVAILABLE' });
        }
    }

    static snapshot(value) {
        if (value === null || value === undefined) return null;
        const redacted = AuditService.redact(value);
        const text = JSON.stringify(redacted);
        return text && text.length > MAX_SNAPSHOT_CHARS ? { truncated: true, json: `${text.slice(0, MAX_SNAPSHOT_CHARS)}…` } : redacted;
    }

    static redact(value, depth = 0) {
        if (value === null || value === undefined) return value;
        if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}…` : value;
        if (typeof value !== 'object' || depth > 6) return typeof value === 'function' ? undefined : value;
        if (Array.isArray(value)) return value.slice(0, 50).map(v => AuditService.redact(v, depth + 1));
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (k === 'headers' && v && typeof v === 'object') { out[k] = Object.fromEntries(Object.keys(v).map(h => [h, '[REDACTED]'])); continue; }
            out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : AuditService.redact(v, depth + 1);
        }
        return out;
    }

    /**
     * @param {object} e
     * @param {string} e.action
     * @param {{ type: string, id: string|null }} e.resource
     * @param {any[]} e.args - the method's arguments, metadata excluded
     * @param {number[]} [e.secretArgs] - positions of plaintext secrets
     * @param {object} e.metadata
     * @param {Error|null} e.error
     */
    record({ action, resource, args = [], secretArgs = [], metadata = {}, error = null, before = undefined, after = undefined, actorTenantId = null }) {
        const origin = metadata?.origin ?? {};
        const params = args.map((a, i) => (secretArgs.includes(i) ? (a === undefined || a === null ? a : '[REDACTED]') : AuditService.redact(a)));
        let serialized = JSON.stringify(params);
        if (serialized && serialized.length > MAX_PARAMS_CHARS) serialized = JSON.stringify(`${serialized.slice(0, MAX_PARAMS_CHARS)}…`);
        const status = error ? (Number.isInteger(error.httpStatus) ? error.httpStatus : 500) : 200;
        const event = {
            id: crypto.randomUUID(),
            timestamp: new Date(this._now()).toISOString(),
            actor: { username: origin.username ?? null, roles: origin.roles ?? [], credentialId: origin.credentialId ?? null, tenantId: actorTenantId ?? origin.tenantId ?? null },
            action,
            resource,
            outcome: !error ? 'ok' : (status === 403 || error instanceof ForbiddenError ? 'denied' : 'error'),
            errorCode: error ? String(error.code ?? error.name ?? 'Error') : null,
            httpStatus: status,
            params: serialized ? JSON.parse(serialized) : null,
            // State of the resource before/after (methods with a snapshot reader), redacted and capped.
            ...(before !== undefined ? { before: AuditService.snapshot(before) } : {}),
            ...(after !== undefined ? { after: AuditService.snapshot(after) } : {}),
            correlationId: RequestContext.correlationId() ?? null,
            transport: RequestContext.get()?.transport ?? null,
        };
        log.info(`${event.outcome} ${action}`, { audit: { actor: event.actor.username, action, resource, outcome: event.outcome, errorCode: event.errorCode } });
        this._buffer.push(event);
        if (this._buffer.length >= this._batchSize) this.flush().catch(() => {});
        return event;
    }

    async flush() {
        this._flushing ??= (async () => {
            while (this._buffer.length) {
                const batch = this._buffer.slice(0, this._batchSize);
                try {
                    await this._repository.append(batch);
                    this._buffer.splice(0, batch.length);
                    this._failing = false;
                } catch (err) {
                    this._failing = true;
                    log.error(`audit write failed (kept for the next attempt): ${err.message}`);
                    try { this._telemetry?.recordMetric('audit.write_errors', 1, {}); } catch { /* never breaks */ }
                    if (this._buffer.length > 100000) this._buffer.splice(0, this._buffer.length - 100000);
                    break;
                }
            }
        })().finally(() => { this._flushing = null; });
        return this._flushing;
    }

    async query(filter = {}, metadata = {}) {
        if (this._readerRoles && !(metadata?.origin?.roles ?? []).some(r => this._readerRoles.has(r))) {
            throw new ForbiddenError('only security.auditReaderRoles can read the audit trail', 'AUDIT_FORBIDDEN');
        }
        return this.queryTrusted(filter);
    }

    /** query() without the reader-role check, for a service that checks its own roles (PrivacyService.erasures). */
    async queryTrusted(filter = {}) {
        if (this._repository.readable === false) {
            throw Object.assign(new Error('audit events are published to a message topic and cannot be queried from the gateway'), { httpStatus: 501, code: 'AUDIT_NOT_QUERYABLE' });
        }
        await this.flush();
        return this._repository.query(filter);
    }

    /** One event by id (404 when missing). Same readers as query(). */
    async get(id, metadata = {}) {
        if (this._readerRoles && !(metadata?.origin?.roles ?? []).some(r => this._readerRoles.has(r))) {
            throw new ForbiddenError('only security.auditReaderRoles can read the audit trail', 'AUDIT_FORBIDDEN');
        }
        if (this._repository.readable === false || typeof this._repository.get !== 'function') {
            throw Object.assign(new Error('audit events cannot be read back from this store'), { httpStatus: 501, code: 'AUDIT_NOT_QUERYABLE' });
        }
        await this.flush();
        const event = await this._repository.get(id);
        if (!event) throw Object.assign(new Error(`audit event ${id} not found`), { httpStatus: 404, code: 'AUDIT_EVENT_NOT_FOUND' });
        return event;
    }

    async close() {
        if (this._timer) clearInterval(this._timer);
        await this.flush().catch(() => {});
        await this._repository.close?.();
    }
};
