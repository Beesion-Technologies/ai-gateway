// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * CallContext — the state of one LLM call as it goes through LlmCallPipeline.
 * Stages read and enrich it; later phases add fields (candidate chosen by the
 * router, cost, cache result…) without changing the pipeline's signature.
 *
 *
 */
module.exports = class CallContext {

    /**
     * @param {object} init
     * @param {object} init.request   - The caller's request (OpenAI format, `llm.id`/`llm.model` set).
     * @param {object} [init.metadata] - Identity/audit metadata (metadata.origin…).
     * @param {string} init.route      - 'a2a.turn' | 'llm.call' | 'llm.stream' | … (from the caller).
     * @param {boolean} [init.stream=false]
     * @param {string|null} [init.taskId]
     * @param {string|null} [init.agentName]
     * @param {string|null} [init.correlationId]
     */
    constructor({ request, metadata = {}, route, stream = false, taskId = null, rootTaskId = null, agentName = null, correlationId = null }) {
        this.request = request;
        this.metadata = metadata;
        this.route = route;
        this.stream = stream;
        this.taskId = taskId;
        this.rootTaskId = rootTaskId ?? taskId; // the top task of a delegation tree (task budgets)
        this.agentName = agentName;
        this.correlationId = correlationId;
        this.username = metadata?.origin?.username ?? request?.llm?.username ?? null;
        this.adapterId = request?.llm?.id ?? null;
        this.model = request?.llm?.model ?? null;
        this.requestedModel = this.model; // stays as asked even if a stage changes the model (downgrade)
        this.prompt = request?.promptRef ?? null; // managed prompt used: { name, version }
        this.residency = null;          // ResidencyStage: regions the prompt may go to, null = unrestricted
        this.region = null;             // region of the API key used
        this.experiment = null;         // RouterStage: { name, variant } of an A/B experiment

        this.startedAt = Date.now();
        this.firstTokenAt = null;
        this.endedAt = null;

        // Filled as the call progresses.
        this.protectedRequest = null;   // what the provider received (Secure Data applied)
        this.redactedRequest = null;    // what traces/spans may record
        this.providerResponse = null;   // what the provider returned
        this.response = null;           // what the caller gets (values restored)
        this.redactedResponse = null;   // what traces/spans may record
        this.status = null;             // 'ok' | 'error' | 'rejected' | 'aborted'
        this.error = null;
        this.costNanoUsd = null;        // CostStage: integer nano-USD (null = no price for the model)
        this.costMicroUsd = null;       // CostStage: the same in micro-USD, up to 3 decimals
        this.priceVersion = null;
        this.caller = null;             // AdmissionStage: { username, credentialId, agentName, accountId, tenantId }
        this.downgradedFrom = null;     // AdmissionStage: model before a `downgrade` limit switched it
        this.attempts = 1;              // provider attempts (retries + 1)
        this.structuredOutput = null;   // structured output validation: { valid, retries } (null = not checked)
        this.virtualModel = null;       // RouterStage: the virtual model asked for
        this.candidates = null;         // RouterStage: [{ adapterId, model }] tried in order
        this.fallbackFrom = null;       // first candidate that failed, when a fallback happened
        this.finops = null;             // AdmissionStage: reserved counters
        this.cache = null;              // response cache: 'hit' | 'semantic_hit' | 'miss' | 'refresh' | 'bypass' (null = not applicable)
        this.cacheScore = null;         // similarity of a semantic_hit
        this.guardrails = null;         // ContentGuard: { policy, actions: [{ direction, action, categories }] }
        this.sessionId = null;          // UsageTags (session extension) / ConversationMemoryStage (memory extension)
        this.parentSessionId = null;
        this.internal = false;          // UsageTags: a call the platform makes for itself (left out of dashboards)
        this.vaultScope = null;         // ConversationMemoryStage: Secure Data vault scope stable across a session's turns
    }

    /** @returns {number} Milliseconds from start to end (or to now while running). */
    get durationMs() {
        return (this.endedAt ?? Date.now()) - this.startedAt;
    }

    /** @returns {number|null} Time to the first streamed text, in ms. */
    get ttftMs() {
        return this.firstTokenAt === null ? null : this.firstTokenAt - this.startedAt;
    }
};
