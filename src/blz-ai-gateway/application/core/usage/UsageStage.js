// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const UsageRecord = require('./UsageRecord.js');

/**
 * UsageStage — LlmCallPipeline stage that hands one UsageRecord per call to
 * UsageService: on success (`after`, so it runs once the response is final),
 * on failure and on an aborted stream (`onError`). Must stay the last stage
 * so it sees what every other stage added (cost, cache, fallback…).
 */
module.exports = class UsageStage {

    /** @param {import('./UsageService.js')} usageService */
    constructor(usageService) {
        this._usageService = usageService;
        this.name = 'usage';
    }

    after(ctx) {
        // The pipeline marks ok after the after-stages; the record must say so already.
        this._record(ctx, 'ok');
    }

    onError(ctx, err) {
        // rejected = refused by the gateway or the provider for a client-side reason (4xx: quota,
        // BLOCK rule, rate limit…); error = failure (5xx, network); aborted = client went away.
        // LlmCallPipeline already classified it; the fallback covers a pipeline that didn't.
        const status = ['aborted', 'rejected', 'error'].includes(ctx.status) ? ctx.status
            : Number.isInteger(err?.httpStatus ?? err?.status) && (err.httpStatus ?? err.status) < 500 ? 'rejected'
                : 'error';
        this._record(ctx, status);
    }

    _record(ctx, status) {
        const endedAt = ctx.endedAt;
        const previous = ctx.status;
        if (!endedAt) ctx.endedAt = Date.now();
        ctx.status = status;
        try {
            this._usageService.record(UsageRecord.fromContext(ctx, { captureContent: this._usageService.captureContent }));
        } finally {
            ctx.endedAt = endedAt;
            ctx.status = previous;
        }
    }
};
