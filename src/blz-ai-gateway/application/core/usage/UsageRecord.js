// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const RequestContext = require('../../helper/RequestContext.js');
const DataUriRedactor = require('../../helper/DataUriRedactor.js');
const Money = require('../finops/Money.js');

const CONTENT_LIMIT = 16000;

/**
 * UsageRecord — one row per LLM call.
 *
 * A plain object, built from the pipeline's CallContext. It never carries
 * secrets or raw content: `content` is only filled when explicitly enabled,
 * and then only with the protected (Secure Data) version.
 *
 * Tenant/account are filled later by UsageService (batched lookup), and
 * cost by the FinOps phase — both stay null until then.
 */
module.exports = class UsageRecord {

    /**
     * @param {import('../llm/CallContext.js')} ctx
     * @param {object} [opts]
     * @param {boolean} [opts.captureContent=false]
     * @returns {object}
     */
    static fromContext(ctx, { captureContent = false } = {}) {
        const usage = ctx.response?.usage ?? ctx.providerResponse?.usage ?? {};
        const err = ctx.error;
        const request = ctx.request ?? {};
        const requestContext = RequestContext.get();
        return {
            id: crypto.randomUUID(),
            timestamp: new Date(ctx.startedAt).toISOString(),
            durationMs: Math.max(0, (ctx.endedAt ?? Date.now()) - ctx.startedAt),
            ttftMs: ctx.ttftMs,

            correlationId: ctx.correlationId ?? null,
            traceId: requestContext?.traceId ?? null,
            taskId: ctx.taskId ?? null,
            parentTaskId: ctx.metadata?.parentTaskId ?? null,
            sessionId: ctx.sessionId ?? null,
            parentSessionId: ctx.parentSessionId ?? null,
            internal: ctx.internal === true,

            route: ctx.route,
            entrypoint: requestContext?.route ?? null,
            transport: requestContext?.transport ?? null,
            stream: Boolean(ctx.stream),

            username: ctx.username ?? null,
            credentialId: ctx.metadata?.origin?.credentialId ?? null,
            accountId: ctx.caller?.accountId ?? null,
            tenantId: ctx.caller?.tenantId ?? null,

            agentName: ctx.agentName ?? null,

            requestedModel: ctx.requestedModel ?? request.llm?.model ?? null,
            adapterId: ctx.adapterId ?? null,
            model: ctx.model ?? null,

            inputTokens: toInt(usage.inputTokens),
            outputTokens: toInt(usage.outputTokens),
            cacheWriteTokens: toInt(usage.cacheWriteTokens),
            cacheReadTokens: toInt(usage.cacheReadTokens),
            audioSeconds: Number.isFinite(Number(usage.audioDurationSeconds)) && usage.audioDurationSeconds !== null ? Number(usage.audioDurationSeconds) : null,
            images: Number.isInteger(usage.images) ? usage.images : null,
            characters: Number.isInteger(usage.characters) ? usage.characters : null,
            audioInputTokens: Number.isInteger(usage.audioInputTokens) ? usage.audioInputTokens : null,
            audioOutputTokens: Number.isInteger(usage.audioOutputTokens) ? usage.audioOutputTokens : null,
            reasoningTokens: Number.isInteger(usage.reasoningTokens) ? usage.reasoningTokens : null, // part of outputTokens
            imageInputTokens: Number.isInteger(usage.imageInputTokens) ? usage.imageInputTokens : null,
            providerSessionId: typeof usage.providerSessionId === 'string' ? usage.providerSessionId : null, // e.g. ElevenLabs conversation_id

            // Cost: integer nano-USD (exact; null = no price) and the same in micro-USD (up to 3 decimals).
            costNanoUsd: Money.nanoOf(ctx),
            costMicroUsd: Money.microFromNano(Money.nanoOf(ctx)),
            priceVersion: ctx.priceVersion ?? null,

            status: ctx.status ?? (err ? 'error' : 'ok'),
            stopReason: ctx.response?.stopReason ?? null,
            errorCode: err ? String(err.code ?? err.name ?? 'Error') : null,
            errorMessage: err ? errorMessageOf(err) : null,
            httpStatus: err ? httpStatusOf(err) : 200,

            cache: ctx.cache ?? null,
            fallbackFrom: ctx.fallbackFrom ?? null,
            promptName: ctx.prompt?.name ?? null,
            promptVersion: ctx.prompt?.version ?? null,
            experiment: ctx.experiment?.name ?? null,
            variant: ctx.experiment?.variant ?? null,
            region: ctx.region ?? null,
            attempts: ctx.attempts ?? 1,

            // Failed calls too (what was sent is what explains the error) — only ever the protected
            // version, and only once the request went through Secure Data (redactedRequest).
            content: captureContent && (ctx.status === 'ok' || ctx.redactedRequest) ? contentOf(ctx) : null,
        };
    }
};

const ERROR_MESSAGE_LIMIT = 500;

/**
 * The error's message, one line, cut at 500 chars — never a stack. It may quote the request the
 * provider saw, which is the Secure Data-protected version; secrets-looking tokens are masked.
 */
function errorMessageOf(err) {
    const text = String(err?.message ?? '').replace(/\s+/g, ' ').trim()
        .replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1…')
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1…');
    if (!text) return null;
    return text.length > ERROR_MESSAGE_LIMIT ? `${text.slice(0, ERROR_MESSAGE_LIMIT)}…` : text;
}

/** Gateway status (httpStatus) or provider SDK status (status); 500 when unknown. */
function httpStatusOf(err) {
    const status = err.httpStatus ?? err.status ?? err.statusCode;
    return Number.isInteger(status) ? status : 500;
}

function toInt(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** Protected request/response only (redacted* = what traces may record). */
function contentOf(ctx) {
    const request = ctx.redactedRequest?.messages ?? null;
    const response = ctx.redactedResponse ? (ctx.redactedResponse.message ?? ctx.redactedResponse.toolCalls ?? null) : null;
    return { request: truncate(request), response: truncate(response) };
}

function truncate(value) {
    if (value === null || value === undefined) return null;
    let text;
    try { text = typeof value === 'string' ? value : JSON.stringify(value); } catch { text = String(value); }
    text = DataUriRedactor.redact(text); // before the cap: an attached image would fill it
    return text.length > CONTENT_LIMIT ? `${text.slice(0, CONTENT_LIMIT)}…[truncated ${text.length - CONTENT_LIMIT} chars]` : text;
}
