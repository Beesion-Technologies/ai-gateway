// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * SecureDataFilterUnavailableError — a filter marked `required: true` did not
 * respond and the policy's failMode is 'closed', so the call is rejected
 * rather than sent to the LLM without the required inspection (HTTP 503).
 */
module.exports = class SecureDataFilterUnavailableError extends Error {

    /** @param {string[]} filters - Names of the required filters that failed. */
    constructor(filters = []) {
        super(`503 Secure Data Filter Unavailable: required filter(s) ${filters.map(f => `"${f}"`).join(', ')} did not respond`);
        this.name = 'SecureDataFilterUnavailable';
        this.filters = filters;
        this.code = 'SECURE_DATA_FILTER_UNAVAILABLE';
        this.httpStatus = 503;
    }

    toResponseBody() {
        return { error: 'SecureDataFilterUnavailable', message: this.message, code: this.code, filters: this.filters };
    }
};
