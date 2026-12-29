// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

/**
 * RequestContext — per-request context carried across `await`s with
 * AsyncLocalStorage, so any code reached by a request (Orchestrator,
 * LlmProvider, adapters, the logger) can read its correlation id without
 * threading it through every signature.
 *
 * Inbound transports open it (`run`) around each request/message:
 *   - HTTP (Hapi): HapiRequestContext wraps every route handler.
 *   - HTTP+SSE / WebSocket / stdio: AiGatewayDispatcher.handle() per RPC message.
 *
 * The correlation id comes from the caller's `X-Request-Id` when it is a safe
 * token (so a client/proxy can correlate its own logs), otherwise a new UUID.
 * It is never trusted for anything but correlation: an arbitrary value only
 * ends up in logs/traces, and the pattern keeps log-injection characters out.
 *
 * Context shape: { correlationId, transport, route?, ... } — later phases add
 * fields with set() (e.g. tenantId, taskId) once they are known.
 */

const storage = new AsyncLocalStorage();

const HEADER = 'x-request-id';
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

module.exports = class RequestContext {

    /** The HTTP header (lower case) carrying the correlation id in and out. */
    static get HEADER() { return HEADER; }

    /**
     * Runs fn inside a new context. Everything fn awaits or schedules sees it.
     * @param {object} ctx
     * @param {Function} fn
     * @returns {*} fn's return value.
     */
    static run(ctx, fn) {
        return storage.run({ ...ctx }, fn);
    }

    /** @returns {object|null} The current context, or null outside any request. */
    static get() {
        return storage.getStore() ?? null;
    }

    /** @returns {string|null} The current correlation id, or null outside any request. */
    static correlationId() {
        return storage.getStore()?.correlationId ?? null;
    }

    /**
     * Adds a field to the current context (no-op outside a request). The
     * context object is shared by everything running for this request.
     */
    static set(key, value) {
        const store = storage.getStore();
        if (store) store[key] = value;
    }

    /** @returns {string} A new correlation id. */
    static newCorrelationId() {
        return crypto.randomUUID();
    }

    /**
     * The caller-supplied id when it is a safe token, otherwise a new one.
     * @param {*} value - e.g. the X-Request-Id header or an RPC message's correlationId.
     * @returns {string}
     */
    static correlationIdFrom(value) {
        if (Array.isArray(value)) value = value[0];
        return typeof value === 'string' && ID_PATTERN.test(value) ? value : RequestContext.newCorrelationId();
    }

    /**
     * Fields every log line of this request carries (snake_case, the
     * convention of OTel logs and of the Loki/ClickHouse side).
     * @returns {object}
     */
    static logFields() {
        const store = storage.getStore();
        if (!store) return {};
        const fields = {};
        if (store.correlationId) fields.correlation_id = store.correlationId;
        if (store.transport) fields.transport = store.transport;
        if (store.route) fields.route = store.route;
        if (store.taskId) fields.task_id = store.taskId;
        // Set by LlmCallPipeline from its span; an active OTel span (PinoLogger) takes precedence.
        if (store.traceId) fields.trace_id = store.traceId;
        return fields;
    }
};
