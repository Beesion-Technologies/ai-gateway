// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * RetryPolicy — shared retry helper for the http/httpSse output clients under
 * blz-ai-gateway, blz-agent-server (via blz-ai-gateway-client) and
 * blz-mcp-restserver.
 *
 * Scope: transient connection failures only — a dropped SSE session (gateway
 * pod restarted/evicted mid-call), a stale "No active SSE session" 400 (the
 * client's session id outlived the server-side session. and the AiGatewayHttpSseAdapter/AgentServerHttpSseAdapter/
 * McpServerHttpSseAdapter POST /rpc handlers), or a raw network error
 * (ECONNRESET/ECONNREFUSED/timeout/5xx). Deliberately excludes 4xx
 * application errors (bad params, auth, not found) — retrying those would
 * just fail again identically while risking duplicate side effects on
 * non-idempotent calls.
 */

/**
 * @param {Function} fn          - async (attempt) => result. attempt starts at 0.
 * @param {object}   [opts]
 * @param {number}   [opts.retries=2]      - Extra attempts after the first (2 → 3 total tries).
 * @param {number}   [opts.delayMs=250]    - Base delay before each retry (linear backoff: delayMs * attempt).
 * @param {Function} [opts.isRetryable]    - (err) => boolean. Defaults to isTransientError.
 * @param {Function} [opts.beforeRetry]    - async (err, attempt) => void — e.g. reconnect a stateful client.
 * @returns {Promise<*>}
 */
async function withRetry(fn, { retries = 2, delayMs = 250, isRetryable = isTransientError, beforeRetry } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await fn(attempt);
        } catch (err) {
            lastErr = err;
            if (attempt === retries || !isRetryable(err)) throw err;
            if (beforeRetry) await beforeRetry(err, attempt);
            if (delayMs) await sleep(delayMs * (attempt + 1));
        }
    }
    throw lastErr;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

const TRANSIENT_CODES = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED'
]);

// Matches the wording every *HttpSseAdapter (AiGateway/AgentServer/McpServer)
// uses for "your sessionId isn't in my in-memory Map anymore" — the race
// this whole retry policy exists for — plus each client's own
// "connection closed unexpectedly" (fired from the transport's onerror/onclose)
// and connect-time SSE failures. 5xx and raw network errors round it out.
const TRANSIENT_MESSAGE_RE = /No active SSE session|connection closed unexpectedly|SSE error|connect timeout|socket hang up|fetch failed|network/i;

/**
 * Default retry predicate. Understands both our own hand-thrown Errors
 * (message-based, e.g. `HTTP 400: method — No active SSE session...`) and
 * axios errors (`err.code`, `err.response.status`).
 *
 * @param {Error} err
 * @returns {boolean}
 */
function isTransientError(err) {
    if (!err) return false;
    // An error that carries `upstream` (UpstreamError, or a gateway response
    // body built from one) is an ANSWER: the call reached the tool and whatever
    // sits behind it (e.g. a backend REST API) responded with that status.
    // Retrying would run the tool again — a duplicated side effect for a
    // non-idempotent tool (e.g. creating an arrangement) — so never retry it,
    // whatever its status. The caller decides (refresh the token, …).
    if (err.upstream || err.response?.data?.upstream) return false;
    if (TRANSIENT_CODES.has(err.code)) return true;
    const status = err.status ?? err.response?.status;
    if (typeof status === 'number' && status >= 500) return true;
    if (/HTTP 5\d\d/.test(err.message || '')) return true;
    return TRANSIENT_MESSAGE_RE.test(err.message || '');
}

/**
 * Wraps get/post/put/delete/patch/request of an axios instance with
 * withRetry, in place — used by the axios-based output clients
 * (AgentGatewayHttpClient, McpGatewayHttpClient, McpRestServer) so retry
 * doesn't have to be repeated at every call site.
 *
 * `request` is included because it's what `get`/`post`/etc. delegate to
 * internally, and it's also what an axios instance called directly as a
 * function (`client(config)`) resolves to — callers relying on that
 * call-directly shorthand should switch to `client.request(config)` to pick
 * up the wrapped version (see McpRestServer._executeRequest).
 *
 * @param {import('axios').AxiosInstance} client
 * @param {object} [opts] - Forwarded to withRetry (retries/delayMs/isRetryable).
 * @returns {import('axios').AxiosInstance} the same instance, mutated in place.
 */
function wrapAxiosWithRetry(client, opts = {}) {
    const methods = ['get', 'post', 'put', 'delete', 'patch', 'request'];
    for (const m of methods) {
        if (typeof client[m] !== 'function') continue;
        const orig = client[m].bind(client);
        client[m] = (...args) => withRetry(() => orig(...args), opts);
    }
    return client;
}

module.exports = { withRetry, isTransientError, wrapAxiosWithRetry };
