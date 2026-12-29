// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * GatewayError — an error the gateway answers with a specific HTTP status,
 * a stable machine-readable `code` and optional response headers (e.g.
 * Retry-After). Same contract `UpstreamError`, `ForbiddenError` and the
 * Secure Data errors already follow, so every transport honours it:
 *   - AiGatewayHttpAdapter._handle → status + headers + { error, code }
 *   - OpenAiChatCompletions.error → OpenAI error object + status + headers
 *   - AiGatewayDispatcher → { error, code, httpStatus } on RPC responses
 *
 * New HTTP outcomes must use it (or a subclass) instead of extending the
 * message-substring mapping in _handle.
 */
module.exports = class GatewayError extends Error {

    /**
     * @param {number} httpStatus
     * @param {string} code    - e.g. 'PROVIDER_UNAVAILABLE'
     * @param {string} message
     * @param {object} [opts]
     * @param {object} [opts.headers] - Response headers, e.g. { 'Retry-After': '12' }.
     * @param {object} [opts.details] - Extra, non-sensitive fields for the response body.
     * @param {Error}  [opts.cause]
     */
    constructor(httpStatus, code, message, { headers = {}, details = null, cause } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'GatewayError';
        this.httpStatus = httpStatus;
        this.code = code;
        this.headers = headers;
        this.details = details;
    }

    /** `error` (kept for existing clients) and `message` carry the same text: { code, message, details } is the shape consoles expect. */
    toResponseBody() {
        return { error: this.message, code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
    }

    /** Seconds for a Retry-After header (at least 1). */
    static retryAfterSeconds(ms) {
        return String(Math.max(1, Math.ceil((ms ?? 0) / 1000)));
    }
};
