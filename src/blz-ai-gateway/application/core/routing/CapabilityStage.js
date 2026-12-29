// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');

/**
 * CapabilityStage — right after `router`: rejects a call that needs something its
 * model doesn't support (400 MODEL_CAPABILITY_UNSUPPORTED) instead of letting the
 * provider fail, and, for a virtual model, keeps only the candidates that support
 * it — so a fallback never lands on a model that can't do the job.
 *
 * Capabilities come from the card (`models[].capabilities`); a model that declares
 * none is not checked (unknown ≠ unsupported). Needed by a request:
 *   vision      — an image part (image_url) in any message
 *   tools       — tools in the request
 *   json_schema — response_format json_schema / json_object (structured outputs)
 */
function required(request) {
    const needs = [];
    const hasImage = (request.messages ?? []).some(m => Array.isArray(m.content) && m.content.some(p => p?.type === 'image_url'));
    if (hasImage) needs.push('vision');
    if (Array.isArray(request.tools) && request.tools.length) needs.push('tools');
    if (request.responseFormat) needs.push('json_schema');
    return needs;
}

module.exports = class CapabilityStage {

    /** @param {{ modelCapabilities(adapterId, model): string[]|null }} llmProvider */
    constructor(llmProvider) {
        this._llmProvider = llmProvider;
        this.name = 'capabilities';
    }

    static required(request) {
        return required(request);
    }

    _missing(adapterId, model, needs) {
        const caps = this._llmProvider.modelCapabilities(adapterId, model);
        return caps ? needs.filter(n => !caps.includes(n)) : [];
    }

    before(ctx) {
        const needs = required(ctx.request ?? {});
        if (!needs.length) return;

        if (ctx.candidates?.length) {
            const usable = ctx.candidates.filter(c => !this._missing(c.adapterId, c.model, needs).length);
            if (!usable.length) {
                throw new GatewayError(400, 'MODEL_CAPABILITY_UNSUPPORTED', `no target of virtual model "${ctx.virtualModel}" supports: ${needs.join(', ')}`, { details: { model: ctx.virtualModel, needs } });
            }
            if (usable[0] !== ctx.candidates[0]) {
                const first = usable[0];
                ctx.request = { ...ctx.request, llm: { ...ctx.request.llm, id: first.adapterId, model: first.model } };
                ctx.adapterId = first.adapterId;
                ctx.model = first.model;
            }
            ctx.candidates = usable;
            return;
        }

        const missing = this._missing(ctx.request.llm?.id, ctx.request.llm?.model, needs);
        if (missing.length) {
            throw new GatewayError(400, 'MODEL_CAPABILITY_UNSUPPORTED', `model "${ctx.request.llm.model}" does not support: ${missing.join(', ')}`, { details: { model: ctx.request.llm.model, missing } });
        }
    }
};
