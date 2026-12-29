// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * The cost of an ElevenLabs conversation as ElevenLabs reports it (ported from ai-gateway's
 * providers/elevenlabs/conversationCost.js). ElevenLabs computes it after the conversation ends:
 * `GET /v1/convai/conversations/{conversation_id}` →
 *   status: done | failed | (running / being processed) initiated | in-progress | processing
 *   metadata.cost_fiat   USD = charging.platform_price + charging.llm_price
 *   metadata.cost        plan credits
 *   metadata.charging    { tier, platform_price, llm_price, call_charge, platform_charge, llm_charge, llm_usage…, free_minutes_consumed… }
 * The amount is whatever ElevenLabs says: nothing here recalculates it. The key is the one the
 * gateway resolved for the caller (Tenant / flat), never a global one.
 */
const FINAL_STATUSES = new Set(['done', 'failed']);
const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The conversation JSON, or null when ElevenLabs doesn't know it (yet). Throws on anything else. */
async function fetchConversation(conversationId, { apiKey, apiUrl = 'https://api.elevenlabs.io', timeoutMs = 8000, fetchImpl = fetch } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
        response = await fetchImpl(`${apiUrl}/v1/convai/conversations/${encodeURIComponent(conversationId)}`, {
            method: 'GET', headers: { 'xi-api-key': apiKey }, signal: controller.signal,
        });
    } catch (error) {
        throw Object.assign(new Error(controller.signal.aborted ? `ElevenLabs did not answer within ${timeoutMs} ms` : `ElevenLabs request failed: ${error.message}`), { status: 504, cause: error });
    } finally {
        clearTimeout(timer);
    }
    if (response.status === 404) return null;
    if (!response.ok) throw Object.assign(new Error(`ElevenLabs answered ${response.status} for the conversation`), { status: response.status });
    return response.json();
}

function llmModels(charging) {
    const usage = charging?.llm_usage;
    const generation = usage && (usage.initiated_generation || usage.irreversible_generation);
    const models = {};
    for (const [model, entry] of Object.entries(generation?.model_usage ?? {})) {
        const usd = ['input', 'input_cache_read', 'input_cache_write', 'output_total'].reduce((sum, part) => sum + (number(entry[part]?.price) || 0), 0);
        models[model] = {
            inputTokens: number(entry.input?.tokens) || 0,
            cachedInputTokens: number(entry.input_cache_read?.tokens) || 0,
            outputTokens: number(entry.output_total?.tokens) || 0,
            usd,
        };
    }
    return models;
}

/** @returns {{ status: 'REPORTED'|'PENDING', costUsd: number|null, breakdown: object|null, detail: string|null }} */
function interpretConversation(conversation) {
    if (!conversation) return { status: 'PENDING', costUsd: null, breakdown: null, detail: 'ElevenLabs does not know the conversation yet' };
    const metadata = conversation.metadata ?? {};
    const charging = metadata.charging ?? null;
    let costUsd = number(metadata.cost_fiat);
    if (costUsd === null && number(charging?.platform_price) !== null && number(charging?.llm_price) !== null) costUsd = charging.platform_price + charging.llm_price;
    if (!FINAL_STATUSES.has(conversation.status)) return { status: 'PENDING', costUsd: null, breakdown: null, detail: `conversation status is '${conversation.status}', not finished` };
    if (costUsd === null) return { status: 'PENDING', costUsd: null, breakdown: null, detail: 'conversation finished but its cost is not available yet' };
    return {
        status: 'REPORTED',
        costUsd,
        breakdown: {
            platform: { usd: number(charging?.platform_price), credits: number(charging?.platform_charge ?? charging?.call_charge) },
            llm: { usd: number(charging?.llm_price), credits: number(charging?.llm_charge), models: llmModels(charging) },
            credits: number(metadata.cost),
            callDurationSecs: number(metadata.call_duration_secs),
            conversationStatus: conversation.status,
            tier: charging?.tier ?? null,
            freeMinutesConsumed: number(charging?.free_minutes_consumed),
        },
        detail: null,
    };
}

module.exports = { fetchConversation, interpretConversation };
