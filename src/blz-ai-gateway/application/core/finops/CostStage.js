// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const CostCalculator = require('./CostCalculator.js');
const Money = require('./Money.js');

/**
 * CostStage — LlmCallPipeline stage that prices each successful call:
 * ctx.costNanoUsd (integer nano-USD) / ctx.costMicroUsd (the same, in micro-USD with up to 3
 * decimals) / ctx.priceVersion (null when the model has no price —
 * unknown is never reported as free), the `llm.cost` metric (USD) and, when
 * unpriced, `finops.unpriced_calls`. Must run before the `usage` stage, which
 * records the cost.
 */
module.exports = class CostStage {

    /**
     * @param {import('./PriceCatalog.js')} priceCatalog
     * @param {object|null} [telemetry]
     */
    constructor(priceCatalog, telemetry = null) {
        this._catalog = priceCatalog;
        this._telemetry = telemetry;
        this.name = 'cost';
    }

    after(ctx) {
        const usage = ctx.response?.usage ?? ctx.providerResponse?.usage;
        const priced = this._catalog.priceFor(ctx.adapterId, ctx.model, ctx.startedAt);
        ctx.costNanoUsd = CostCalculator.costNanoUsd(usage, priced?.price ?? null);
        ctx.costMicroUsd = Money.microFromNano(ctx.costNanoUsd);
        ctx.priceVersion = priced?.version ?? null;
        const attrs = { provider: ctx.adapterId, model: priced?.model ?? ctx.model, route: ctx.route, tenant: ctx.caller?.tenantId ?? undefined };
        try {
            if (ctx.costNanoUsd === null) this._telemetry?.recordMetric('finops.unpriced_calls', 1, attrs);
            else this._telemetry?.recordMetric('llm.cost', CostCalculator.nanoToUsd(ctx.costNanoUsd), attrs);
        } catch { /* telemetry never breaks the call */ }
    }
};
