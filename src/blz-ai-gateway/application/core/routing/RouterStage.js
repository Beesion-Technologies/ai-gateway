// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');

/**
 * RouterStage — first LlmCallPipeline stage: when the call asks for a virtual
 * model (routing.models), expands it into ctx.candidates and points the request
 * at the first one, so every later stage (rate limits, budgets, cost) sees a real
 * model. The pipeline then tries the candidates in order (fallback).
 * after: feeds the latency of the model that answered to least-latency routing.
 */
module.exports = class RouterStage {

    /** @param {import('./ModelRouter.js')} router */
    constructor(router) {
        this._router = router;
        this.name = 'router';
    }

    /** CallerDirectory, for experiments assigned per tenant (resolved once per call, shared with later stages). */
    setCallerDirectory(directory) {
        this._callerDirectory = directory;
        return this;
    }

    async before(ctx) {
        const name = ctx.request?.llm?.model;
        if (!this._router.isVirtual(name)) return;
        if (this._callerDirectory && this._router.needsCaller?.(name)) await this._callerDirectory.identify(ctx);
        const candidates = this._router.candidates(name, ctx);
        if (!candidates.length) {
            throw new GatewayError(503, 'NO_ROUTE', `virtual model "${name}" has no available target for this call`, { details: { model: name } });
        }
        ctx.virtualModel = name;
        ctx.candidates = candidates;
        const first = candidates[0];
        ctx.request = { ...ctx.request, llm: { ...ctx.request.llm, id: first.adapterId, model: first.model } };
        ctx.adapterId = first.adapterId;
        ctx.model = first.model;
    }

    after(ctx) {
        if (!ctx.virtualModel) return;
        const latency = ctx.providerResponse?.latency ?? ctx.response?.latency;
        this._router.observe(ctx.adapterId, ctx.model, latency);
    }
};
