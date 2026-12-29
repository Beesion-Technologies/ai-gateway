// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ForbiddenError — the caller is authenticated but none of its roles may use
 * the resource (a tool or an agent skill). Carries `httpStatus: 403` so the
 * HTTP adapter (AiGatewayHttpAdapter._handle) answers 403 instead of 500, and
 * the RPC dispatcher forwards it as `httpStatus` too.
 */
module.exports = class ForbiddenError extends Error {
    constructor(message, code = 'FORBIDDEN') {
        super(message);
        this.name = 'ForbiddenError';
        this.httpStatus = 403;
        this.code = code;
    }
};
