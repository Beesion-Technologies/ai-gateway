// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../helper/Log.js').get('LlmProvider');
const jsonSchema = require('jsonschema');
const CircuitBreaker = require('../helper/CircuitBreaker');
const RateLimiter = require('../helper/RateLimiter');
const GatewayError = require('../helper/GatewayError');

// Resilience defaults. One CircuitBreaker per
// adapter id (a Gemini outage must not trip Claude's circuit) and one
// RateLimiter per adapter+model (Claude's budget is independent of OpenAI's).
// Both configurable via env vars, same pattern as Orchestrator's BEE_AI_MAX_HOPS.
const CIRCUIT_BREAKER_FAILURE_THRESHOLD = parseInt(process.env.BEE_AI_CIRCUIT_BREAKER_THRESHOLD || '5', 10);
const CIRCUIT_BREAKER_COOLDOWN_MS = parseInt(process.env.BEE_AI_CIRCUIT_BREAKER_COOLDOWN_MS || '30000', 10);
// Requests per minute per adapter+model — a safety net against runaway retry
// loops or bugs hammering a provider, not meant to replace the provider's own
// (usually much stricter, tier-dependent) rate limits.
const RATE_LIMIT_RPM = parseInt(process.env.BEE_AI_RATE_LIMIT_RPM || '60', 10);

// ─────────────────────────────────────────────────────────────────────────────
// INPUT SCHEMA — OpenAI-compatible request sent to LlmProvider.send()
// ─────────────────────────────────────────────────────────────────────────────

const inputSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "LlmProvider.InputSchema",
  title: "LlmProvider Request (OpenAI-compatible format)",
  description: "Provider-agnostic request passed to LlmProvider.send(). Follows OpenAI message format. Each adapter translates to its native API format.",
  type: "object",
  required: ["llm", "messages"],
  properties: {

    llm: {
      type: "object",
      required: ["id"],
      description: "LLM configuration block. All sampling parameters live here.",
      properties: {
        id:               { type: "string",  description: "Adapter identifier. Must match a registered adapter (e.g. 'Claude', 'OpenAI', 'Gemini')." },
        model:            { type: "string",  description: "Provider-specific model identifier. Defaults per adapter: Claude → 'claude-sonnet-4-6', OpenAI → 'gpt-4o', Gemini → 'gemini-1.5-flash'." },
        maxTokens:        { type: "integer", minimum: 1, description: "Hard cap on the number of tokens the model may generate." },
        temperature:      { type: "number",  minimum: 0, maximum: 2, description: "Sampling randomness. 0 = deterministic. Higher = more creative." },
        topP:             { type: "number",  minimum: 0, maximum: 1, description: "Nucleus sampling threshold. Support: Claude ✓ | OpenAI ✓ | Gemini ✓" },
        topK:             { type: "integer", minimum: 1, description: "Limits sampling to K most probable tokens. Support: Claude ✓ | OpenAI ✗ | Gemini ✓" },
        presencePenalty:  { type: "number",  minimum: -2, maximum: 2, description: "Penalizes tokens that appeared at least once. Support: Claude ✓ | OpenAI ✓ | Gemini ✗" },
        frequencyPenalty: { type: "number",  minimum: -2, maximum: 2, description: "Penalizes tokens proportional to frequency of use. Support: Claude ✓ | OpenAI ✓ | Gemini ✗" },
        stopSequences:    { type: "array",   items: { type: "string" }, maxItems: 4, description: "Strings that immediately halt generation. Support: Claude ✓ | OpenAI ✓ | Gemini ✓" },
        responseFormat:   { type: "string",  enum: ["stream"], description: "Set to 'stream' to enable streaming. Support: Claude ✓ | OpenAI ✓ | Gemini ✗" }
      }
    },

    messages: {
      type: "array",
      minItems: 1,
      description: "Full conversation in OpenAI message format. System message first, then alternating user/assistant turns.",
      items: {
        anyOf: [
          {
            title: "System message",
            type: "object",
            required: ["role", "content"],
            properties: {
              role:    { type: "string", enum: ["system"] },
              content: { type: "string" }
            }
          },
          {
            title: "User message",
            type: "object",
            required: ["role", "content"],
            properties: {
              role: { type: "string", enum: ["user"] },
              content: {
                description: "Plain string for text-only messages. Array of content blocks when binary parts (image, file) are present.",
                oneOf: [
                  { type: "string" },
                  { type: "array", items: { type: "object" } }
                ]
              },
              metadata: { type: "object", description: "A2A metadata (agent, skill, role, username). Informational only — not sent to the LLM." }
            }
          },
          {
            title: "Assistant message (text reply)",
            type: "object",
            required: ["role", "content"],
            properties: {
              role:    { type: "string", enum: ["assistant"] },
              content: { type: ["string", "null"] }
            }
          },
          {
            title: "Assistant message (tool calls)",
            description: "OpenAI format for assistant requesting tool execution.",
            type: "object",
            required: ["role", "tool_calls"],
            properties: {
              role:    { type: "string", enum: ["assistant"] },
              content: { type: ["string", "null"] },
              tool_calls: {
                type: "array",
                items: {
                  type: "object",
                  required: ["id", "type", "function"],
                  properties: {
                    id:   { type: "string" },
                    type: { type: "string", enum: ["function"] },
                    function: {
                      type: "object",
                      required: ["name", "arguments"],
                      properties: {
                        name:      { type: "string" },
                        arguments: { type: "string", description: "JSON-encoded string of tool arguments." }
                      }
                    }
                  }
                }
              }
            }
          },
          {
            title: "Tool result message",
            description: "OpenAI format for returning tool execution results. One message per tool call.",
            type: "object",
            required: ["role", "tool_call_id", "content"],
            properties: {
              role:         { type: "string", enum: ["tool"] },
              tool_call_id: { type: "string", description: "Matches the id of the tool_call being answered." },
              content: {
                description: "Tool execution result.",
                oneOf: [
                  { type: "string" },
                  { type: "array", items: { type: "object" } }
                ]
              }
            }
          }
        ]
      }
    },

    tools: {
      type: "array",
      description: "Tools (functions) the model may invoke. OpenAI function format — Claude/Gemini adapters translate to their native structure.",
      items: {
        type: "object",
        required: ["type", "function"],
        properties: {
          type: { type: "string", enum: ["function"] },
          function: {
            type: "object",
            required: ["name", "description", "parameters"],
            properties: {
              name:        { type: "string",  description: "Unique tool identifier." },
              description: { type: "string",  description: "What the tool does. Used by the model to decide when to call it." },
              parameters:  { type: "object",  description: "JSON Schema defining the tool's input parameters." }
            }
          }
        }
      }
    },

    tool_choice: {
      description: "Controls which tool is called. 'auto' lets the model decide. 'none' disables tools. Object form forces a specific tool. Support: Claude ✓ | OpenAI ✓ | Gemini ✓",
      oneOf: [
        { type: "string", enum: ["auto", "none"] },
        {
          type: "object",
          required: ["type", "function"],
          properties: {
            type:     { type: "string", enum: ["function"] },
            function: { type: "object", required: ["name"], properties: { name: { type: "string" } } }
          }
        }
      ]
    },

    resources: {
      type: "array",
      description: "Additional documents or files provided as context. Claude native format. Support: Claude ✓ | OpenAI ✗ | Gemini ✗",
      items: { type: "object" }
    }
  },

  additionalProperties: true
};

// ─────────────────────────────────────────────────────────────────────────────
// OUTPUT SCHEMA — Normalized response returned by LlmProvider.send()
// ─────────────────────────────────────────────────────────────────────────────

const outputSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "LlmProvider.OutputSchema",
  title: "LlmProvider Normalized Response",
  description: "Provider-agnostic response returned by LlmProvider.send(). Same shape regardless of provider.",
  type: "object",
  required: ["message", "toolCalls", "stopReason", "usage", "latency"],
  properties: {

    message: {
      type: ["string", "null"],
      description: "The model's text reply when stopReason is 'end_turn'. Null when stopReason is 'tool_use'."
    },

    toolCalls: {
      type: "array",
      description: "List of tool invocations when stopReason is 'tool_use'. Empty array otherwise.",
      items: {
        type: "object",
        required: ["id", "name", "input"],
        properties: {
          id:    { type: "string", description: "Unique call ID. Must be passed back as tool_call_id in the tool result message." },
          name:  { type: "string", description: "Name of the tool the model wants to invoke." },
          input: { type: "object", description: "Parsed arguments for the tool call, matching the tool's parameters schema." }
        }
      }
    },

    stopReason: {
      type: "string",
      enum: ["end_turn", "tool_use", "input_required", "max_tokens", "content_filter"],
      description: "'end_turn' → model finished with a text reply. 'tool_use' → model is requesting tool execution. 'input_required' → model is asking the user a question (elevated by AgentOrchestrator.send()). 'max_tokens' → the reply was cut by the token limit (the partial text is in message). 'content_filter' → the provider filtered or refused the reply."
    },

    question: {
      type: ["string", "null"],
      description: "The question to ask the user when stopReason is 'input_required'. Null otherwise."
    },

    usage: {
      type: "object",
      required: ["inputTokens", "outputTokens", "cacheWriteTokens", "cacheReadTokens", "total"],
      description: "Token consumption for the turn.",
      properties: {
        inputTokens:      { type: "integer", description: "Fresh (non-cached) tokens consumed by the prompt and conversation history." },
        outputTokens:     { type: "integer", description: "Tokens generated in the response." },
        cacheWriteTokens: { type: "integer", description: "Tokens written to the provider's prompt cache this turn (Claude only — 0 for providers with no separate cache-write concept, e.g. their cached tokens are already folded into inputTokens)." },
        cacheReadTokens:  { type: "integer", description: "Tokens served from the provider's prompt cache this turn (Claude only — 0 for providers with no separate cache-read concept)." },
        total:            { type: "integer", description: "Sum of inputTokens, outputTokens, cacheWriteTokens and cacheReadTokens — the real number of tokens the model processed this turn, not just inputTokens + outputTokens." }
      }
    },

    latency: {
      type: "number",
      description: "Round-trip time in milliseconds from send() call to response received."
    }
  },

  additionalProperties: true
};

// ─────────────────────────────────────────────────────────────────────────────
// Model catalog helpers
// ─────────────────────────────────────────────────────────────────────────────

/** The model as the provider expects it: a model declared as "{adapterId}/x" reaches that adapter as "x". */
/**
 * Gives a provider's error (SDK/HTTP/network) the HTTP status the gateway
 * answers with, without wrapping it (callers keep the original error, message
 * and `status`). The provider's own status/code stay in `upstreamStatus` /
 * `providerCode`.
 *
 *   429                → 429 PROVIDER_RATE_LIMITED (+ Retry-After when the provider sent one)
 *   401 / 403          → 502 PROVIDER_AUTH_FAILED  (the provider key is wrong — not the caller's fault)
 *   other 4xx          → 400 PROVIDER_REJECTED_REQUEST
 *   503 / 529          → 503 PROVIDER_UNAVAILABLE
 *   other 5xx          → 502 PROVIDER_ERROR
 *   timeout            → 504 PROVIDER_TIMEOUT
 *   network error      → 502 PROVIDER_UNREACHABLE
 * Errors that already carry httpStatus (the gateway's own) are left alone.
 */
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * 'timeout' | 'network' | null. The OpenAI/Anthropic SDKs throw APIConnectionError /
 * APIConnectionTimeoutError with name 'Error', no code and the real cause (fetch →
 * undici → ECONNREFUSED/ECONNRESET…) nested in `cause` — so the constructor name and
 * the cause chain are checked, not just err.code.
 */
function networkFailure(err) {
  const ctor = err?.constructor?.name;
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (e.code === 'ETIMEDOUT' || e.name === 'TimeoutError' || e.constructor?.name === 'APIConnectionTimeoutError') return 'timeout';
    if (NETWORK_CODES.has(e.code)) return 'network';
  }
  if (ctor === 'APIConnectionTimeoutError') return 'timeout';
  if (ctor === 'APIConnectionError' || err?.name === 'APIConnectionError') return 'network';
  return null;
}

function classifyProviderError(err, adapterId) {
  if (!err || typeof err !== 'object' || Number.isInteger(err.httpStatus)) return err;
  const status = Number.isInteger(err.status) ? err.status : (Number.isInteger(err.statusCode) ? err.statusCode : null);
  const network = status === null ? networkFailure(err) : null;
  const timedOut = network === 'timeout';
  let httpStatus = null;
  let code = null;
  if (status === 429) { httpStatus = 429; code = 'PROVIDER_RATE_LIMITED'; }
  else if (status === 401 || status === 403) { httpStatus = 502; code = 'PROVIDER_AUTH_FAILED'; }
  else if (status !== null && status >= 400 && status < 500) { httpStatus = 400; code = 'PROVIDER_REJECTED_REQUEST'; }
  else if (status === 503 || status === 529) { httpStatus = 503; code = 'PROVIDER_UNAVAILABLE'; }
  else if (status !== null && status >= 500) { httpStatus = 502; code = 'PROVIDER_ERROR'; }
  else if (timedOut) { httpStatus = 504; code = 'PROVIDER_TIMEOUT'; }
  else if (network === 'network') { httpStatus = 502; code = 'PROVIDER_UNREACHABLE'; }
  if (httpStatus === null) return err;
  try {
    if (err.code !== undefined) err.providerCode = err.code;
    err.code = code;
    err.httpStatus = httpStatus;
    err.upstreamStatus = status;
    err.provider = adapterId;
    const retryAfter = headerOf(err.headers, 'retry-after');
    if (retryAfter && (httpStatus === 429 || httpStatus === 503)) err.headers = { 'Retry-After': String(retryAfter) };
    else if (err.headers && typeof err.headers === 'object') err.headers = {};
  } catch { /* a frozen error object: answer 500 as before */ }
  return err;
}

/**
 * A per-call deadline: an AbortSignal for adapters that support it and a race for those
 * that don't. Expiry rejects with ETIMEDOUT, which classifyProviderError turns into
 * 504 PROVIDER_TIMEOUT and the circuit breaker counts as a provider failure.
 */
function deadlineFor(timeoutMs, adapterId) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal: undefined, race: (p) => p, clear: () => { } };
  }
  const controller = new AbortController();
  let timer = null;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`[LlmProvider] ${adapterId} did not answer within ${timeoutMs}ms`), { code: 'ETIMEDOUT', name: 'TimeoutError' }));
    }, timeoutMs);
    timer.unref?.();
  });
  expired.catch(() => { });
  return {
    signal: controller.signal,
    race: (p) => Promise.race([p, expired]),
    clear: () => { if (timer) { clearTimeout(timer); timer = null; } },
  };
}

/** Rejects what it races as soon as the caller's signal is aborted, whatever the adapter does with it. */
function cancellation(signal) {
  const error = () => Object.assign(new Error('stream aborted by the consumer'), { code: 'STREAM_ABORTED' });
  if (!signal) return { error, race: (p) => p, clear: () => { } };
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(error());
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => { });
  return { error, race: (p) => Promise.race([p, aborted]), clear: () => signal.removeEventListener('abort', onAbort) };
}

/** A header from a plain object or a fetch Headers instance (SDK errors use both). */
function headerOf(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers).find(k => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

function modelEntry(id, adapterId, source, type = 'chat', capabilities = null, regions = null) {
  const prefix = `${adapterId}/`;
  return {
    id, adapterId, providerModel: id.startsWith(prefix) ? id.slice(prefix.length) : id, source, type: type ?? 'chat',
    // null = not declared: nothing is checked for this model (see CapabilityStage).
    capabilities: Array.isArray(capabilities) ? capabilities.map(String) : null,
    // null = not declared: where the provider serves it is decided by the key's region.
    regions: Array.isArray(regions) && regions.length ? regions.map(String) : null,
  };
}

/** A model id can't belong to two LLMs: suggest the LLM id as prefix. */
function duplicateModelError(model, owner, adapterId) {
  return Object.assign(
    new Error(`Model "${model}" is already declared by LLM "${owner}" — declare it in "${adapterId}" as "${adapterId}/${model}"`),
    { httpStatus: 409, code: 'LLM_MODEL_DUPLICATED' }
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// LlmProvider
// ─────────────────────────────────────────────────────────────────────────────

/**
 * LlmProvider — provider-agnostic LLM request router.
 *
 * Routes OpenAI-format requests to registered adapter instances.
 * Each adapter translates the normalized request to its native API format
 * and returns a normalized response.
 *
 * Adapters are registered by id and must implement:
 *   adapter.id       — string identifier matching llm.id in requests
 *   adapter.send(apiKey, request) → normalized response
 *
 * Both the request and response are validated against inputSchema / outputSchema.
 */
module.exports = class LlmProvider {

  constructor() {
    this.adapters = new Map();
    this._circuitBreakers = new Map(); // adapter id → CircuitBreaker
    this._rateLimiters = new Map();    // "adapterId:model" → RateLimiter
    // Model catalog: every adapter's card models plus the ones added at runtime
    // (LlmModelService → setStoredModels). A model id belongs to exactly one LLM.
    this._storedModels = [];           // records from ILlmModelRepository
    this._models = new Map();          // model id → { id, adapterId, providerModel, source }
    this._virtual = new Map();         // virtual model name → { description, targets: [model ids] } (routing.models)
  }

  /**
   * Registers an LLM adapter and indexes its card's models.
   *
   * @param {object} adapter        - Adapter instance.
   * @param {string} adapter.id     - Unique identifier. e.g. 'Claude', 'OpenAI', 'Gemini'
   * @param {Function} adapter.send - (apiKey, request) => normalizedResponse
   * @throws {Error} If one of its card's models already belongs to another LLM —
   *   the adapter is then not registered at all.
   */
  register(adapter) {
    for (const model of adapter.card?.models ?? []) {
      const owner = this._models.get(model.id)?.adapterId;
      if (owner && owner !== adapter.id) throw duplicateModelError(model.id, owner, adapter.id);
    }
    this.adapters.set(adapter.id, adapter);
    this._reindex();
  }

  /**
   * Replaces the models added at runtime (ILlmModelRepository records). A record
   * whose id is already a card model is ignored: the card wins.
   * @param {object[]} records - { id, adapterId, name?, description?, default? }
   */
  setStoredModels(records) {
    this._storedModels = records ?? [];
    this._reindex();
  }

  /**
   * Kill switch (runtime config section `llmAvailability`): LLMs and models taken out of service
   * without a redeploy. A call to one → 503 MODEL_DISABLED (a virtual model falls back like on an
   * open circuit); they disappear from listAllModels() (/v1/models).
   * @param {{ adapters?: string[], models?: string[] }} cfg - models by id as listed (`gpt-4o`, `AzureOpenAI/gpt-4o`)
   */
  setDisabled(cfg = {}) {
    const n = LlmProvider.normalizeAvailability(cfg);
    this._disabledAdapters = new Set(n.adapters);
    this._disabledModels = new Set(n.models);
  }

  static normalizeAvailability(raw = {}) {
    const list = (v, name) => {
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x)) throw Object.assign(new Error(`llmAvailability.${name} must be a list of ids`), { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
      return v;
    };
    return { adapters: list(raw?.adapters, 'adapters'), models: list(raw?.models, 'models') };
  }

  /** Is this LLM, or this model of it (as listed, or as sent to the provider), out of service? */
  isDisabled(adapterId, model = null) {
    if (this._disabledAdapters?.has(adapterId)) return true;
    if (!model || !this._disabledModels?.size) return false;
    if (this._disabledModels.has(model) || this._disabledModels.has(`${adapterId}/${model}`)) return true;
    for (const id of this._disabledModels) {
      const entry = this._models.get(id);
      if (entry && entry.adapterId === adapterId && entry.providerModel === model) return true;
    }
    return false;
  }

  /**
   * Which LLM a model belongs to, and where it was declared.
   * @param {string} model
   * @returns {{ adapterId: string, source: 'card'|'repository' }|null}
   */
  modelOwner(model) {
    const entry = this._models.get(model);
    return entry ? { adapterId: entry.adapterId, source: entry.source } : null;
  }

  /**
   * Resolves the LLM of a model (OpenAI-compatible endpoint). O(1), no I/O.
   *
   * @param {string} model - As sent by the client, e.g. 'claude-sonnet-4-6' or 'OpenRouter/llama-3.3-70b'.
   * @param {string[]|null} [domains] - Caller's Tenant.domains (see listCards()).
   * @returns {{ id: string, adapterId: string, providerModel: string }|null} null when the
   *   model is unknown, its LLM isn't registered, or it's outside the caller's domains.
   *   providerModel is the id without the `{adapterId}/` prefix, as the provider expects it.
   */
  resolveModel(model, domains = null) {
    const virtual = this._virtual.get(model);
    if (virtual) {
      // Visible when at least one target is; routed later by RouterStage, so the
      // request keeps the virtual name as its model.
      const target = virtual.targets.map(t => this.resolveModel(t, domains)).find(Boolean);
      return target ? { id: model, adapterId: target.adapterId, providerModel: model, virtual: true, type: target.type ?? 'chat' } : null;
    }
    const entry = this._models.get(model);
    if (!entry || !this._isVisible(entry.adapterId, domains)) return null;
    return { id: entry.id, adapterId: entry.adapterId, providerModel: entry.providerModel, type: entry.type ?? 'chat' };
  }

  /**
   * Every resolvable model, of every LLM visible to the caller.
   * @param {string[]|null} [domains] - Caller's Tenant.domains (see listCards()).
   * @returns {{ id: string, adapterId: string }[]}
   */
  listAllModels(domains = null) {
    const real = [...this._models.values()]
      .filter(entry => this._isVisible(entry.adapterId, domains) && !this.isDisabled(entry.adapterId, entry.id))
      .map(({ id, adapterId, type }) => ({ id, adapterId, type: type ?? 'chat' }));
    const virtual = [...this._virtual.keys()]
      .filter(name => this.resolveModel(name, domains))
      .map(id => ({ id, adapterId: 'gateway', virtual: true }));
    return [...real, ...virtual];
  }

  /**
   * Virtual models (routing.models, see ModelRouter): listed in /v1/models and
   * resolvable like any model. A name can't be a real model's id.
   * @param {Map<string, { description, targets: string[] }>} definitions
   */
  setVirtualModels(definitions) {
    for (const name of definitions.keys()) {
      const owner = this._models.get(name);
      if (owner) throw new Error(`[LlmProvider] virtual model "${name}" has the id of a model of LLM "${owner.adapterId}" — pick another name`);
    }
    this._virtual = new Map(definitions);
  }

  _isVisible(adapterId, domains) {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) return false;
    const domain = adapter.card?.domain;
    return !domains?.length || !domain || domains.includes(domain);
  }

  /**
   * Declared capabilities of a model (card `models[].capabilities`: vision, tools, json_schema…),
   * looked up by LLM id + model as sent to it, or null when the model declares none.
   * @returns {string[]|null}
   */
  modelCapabilities(adapterId, model) {
    for (const entry of this._models.values()) {
      if (entry.adapterId === adapterId && (entry.id === model || entry.providerModel === model)) return entry.capabilities;
    }
    return null;
  }

  /**
   * Regions where the provider serves a model (card `models[].regions`, data residency),
   * or null when the model declares none. @returns {string[]|null}
   */
  modelRegions(adapterId, model) {
    for (const entry of this._models.values()) {
      if (entry.adapterId === adapterId && (entry.id === model || entry.providerModel === model)) return entry.regions;
    }
    return null;
  }

  /** Rebuilds the model index and swaps it in at once, so a call never sees it half-built. */
  _reindex() {
    const index = new Map();
    for (const adapter of this.adapters.values()) {
      for (const model of adapter.card?.models ?? []) {
        if (!index.has(model.id)) index.set(model.id, modelEntry(model.id, adapter.id, 'card', model.type, model.capabilities, model.regions));
      }
    }
    for (const record of this._storedModels) {
      const taken = index.get(record.id);
      if (taken) {
        if (taken.adapterId !== record.adapterId) {
          log.error(`stored model "${record.id}" of LLM "${record.adapterId}" ignored: it is a card model of "${taken.adapterId}"`);
        }
        continue;
      }
      index.set(record.id, modelEntry(record.id, record.adapterId, 'repository', record.type, record.capabilities, record.regions));
    }
    this._models = index;
  }

  /**
   * Lists the descriptor cards of every registered adapter that has one.
   * Adapters with no `.card.yaml` file (i.e. `adapter.card` is null/undefined)
   * are silently skipped — not an error, just not yet documented.
   *
   * @param {string[]|null} [domains] - Caller's Tenant.domains, resolved by
   *   Orchestrator.llmListProviders() (see TenantDomainResolver). Cards with
   *   no `domain` stay visible to everyone; only domain-tagged cards get
   *   filtered. null/empty means "don't filter" — every card is returned.
   * @returns {object[]} Array of card documents, see getCard().
   */
  listCards(domains = null) {
    return Array.from(this.adapters.values())
      .map(adapter => adapter.card)
      .filter(Boolean)
      .filter(card => !domains?.length || !card.domain || domains.includes(card.domain));
  }

  /**
   * Returns the descriptor card for a single registered adapter.
   *
   * @param {string} id - Adapter id, e.g. 'Claude', 'OpenAI', 'Gemini'.
   * @returns {object} Card document: { id, name, description, provider,
   *                    capabilities, models, links }.
   * @throws {Error} If the adapter is not registered, or has no card defined.
   */
  getCard(id) {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      throw new Error('Adapter "' + id + '" not registered');
    }
    const card = adapter.card;
    if (!card) {
      throw new Error('Card not found for adapter "' + id + '"');
    }
    return card;
  }

  /**
   * Lists the models associated with a single registered adapter: its card's
   * (`source: 'card'`) and the ones added at runtime (`source: 'repository'`).
   *
   * @param {string} id - Adapter id, e.g. 'Claude', 'OpenAI', 'Gemini'.
   * @returns {object[]} Empty array when there are none.
   * @throws {Error} If the adapter is not registered, or has no card defined.
   */
  listModels(id) {
    const card = (this.getCard(id).models || []).map(model => ({ ...model, source: 'card' }));
    const stored = this._storedModels
      .filter(record => record.adapterId === id && this._models.get(record.id)?.source === 'repository')
      .map(({ adapterId, ...model }) => ({ ...model, source: 'repository' }));
    return [...card, ...stored];
  }

  /**
   * Circuit breaker state per provider, for the `circuit.state` gauge:
   * 0 closed, 1 half-open, 2 open. Only providers that have been called.
   * @returns {{ value: number, attrs: { provider: string } }[]}
   */
  /** (adapterId, model) → true when ProviderLimiter covers the model (the local limiter steps aside). */
  setRateLimitBypass(fn) {
    this._rateLimitBypass = typeof fn === 'function' ? fn : null;
  }

  /**
   * Live resilience state of this replica (GET /admin/resilience): every circuit breaker and
   * every per-replica rate limiter that has been used.
   */
  resilienceStatus() {
    const circuits = [...this._circuitBreakers.entries()].map(([name, b]) => {
      const [provider, key] = name.split(':');
      return { provider, keyRef: key ?? null, state: b.state, consecutiveFailures: b.consecutiveFailures ?? null, retryAfterMs: b.retryAfterMs ?? 0 };
    });
    const localRateLimits = [...this._rateLimiters.entries()].map(([name, l]) => {
      const i = name.indexOf(':');
      return { provider: name.slice(0, i), model: name.slice(i + 1), limit: l.capacity, available: Math.floor(l.availableTokens), retryAfterMs: l.retryAfterMs };
    });
    // The settings behind them (env vars), so a console doesn't have to hard-code them.
    const config = {
      circuitBreaker: { enabled: true, failureThreshold: CIRCUIT_BREAKER_FAILURE_THRESHOLD, cooldownMs: CIRCUIT_BREAKER_COOLDOWN_MS },
      localRateLimit: { rpm: RATE_LIMIT_RPM, scope: 'replica, per LLM + model (skipped for models with providerLimits)' },
    };
    return { config, circuits, localRateLimits };
  }

  circuitStates() {
    const VALUE = { closed: 0, 'half-open': 1, open: 2 };
    return [...this._circuitBreakers.entries()].map(([name, breaker]) => {
      const [provider, key] = name.split(':');
      return { value: VALUE[breaker.state] ?? 0, attrs: key ? { provider, key } : { provider } };
    });
  }

  /**
   * Returns (creating on first use) the CircuitBreaker for an adapter id.
   * One breaker per adapter — a Gemini outage must not trip Claude's circuit.
   * @param {string} adapterId
   * @returns {CircuitBreaker}
   */
  _getCircuitBreaker(adapterId) {
    if (!this._circuitBreakers.has(adapterId)) {
      this._circuitBreakers.set(adapterId, new CircuitBreaker({
        name: adapterId,
        failureThreshold: CIRCUIT_BREAKER_FAILURE_THRESHOLD,
        cooldownMs: CIRCUIT_BREAKER_COOLDOWN_MS
      }));
    }
    return this._circuitBreakers.get(adapterId);
  }

  /**
   * Returns (creating on first use) the RateLimiter for an adapter+model pair.
   * One limiter per model — Claude Opus and Claude Haiku don't share a budget.
   * @param {string} adapterId
   * @param {string} [model]
   * @returns {RateLimiter}
   */
  _getRateLimiter(adapterId, model) {
    const key = `${adapterId}:${model || 'default'}`;
    if (!this._rateLimiters.has(key)) {
      this._rateLimiters.set(key, new RateLimiter({
        capacity: RATE_LIMIT_RPM,
        refillPerSecond: RATE_LIMIT_RPM / 60
      }));
    }
    return this._rateLimiters.get(key);
  }

  /**
   * Classifies whether a thrown error should count as a circuit-breaker
   * failure — provider-side/transport failures only (429, 5xx, network
   * errors), never business errors (400 bad request, 401/403 auth, etc.)
   * that indicate a problem with our own request, not the provider's health.
   * @param {Error} err
   * @returns {boolean}
   */
  _isProviderFailure(err) {
    const status = err?.status ?? err?.statusCode;
    if (status !== undefined) return status === 429 || status >= 500;
    // No HTTP status attached — network-level failures count (the SDKs wrap them:
    // see networkFailure()); anything else (e.g. a validation error we threw
    // ourselves) is left alone.
    return networkFailure(err) !== null;
  }

  /**
   * Routes an OpenAI-format request to the correct adapter.
   *
   * REQUEST (inputSchema):
   *   llm:         { id, model, maxTokens, temperature, topP, topK, presencePenalty, frequencyPenalty, stopSequences, responseFormat }
   *   messages:    OpenAI messages array — system first, then user/assistant/tool turns
   *   tools:       [{ type: 'function', function: { name, description, parameters } }]
   *   tool_choice: 'auto' | 'none' | { type: 'function', function: { name } }
   *   resources:   [] (Claude only)
   *
   * RESPONSE (outputSchema):
   *   message:    string | null
   *   toolCalls:  [{ id, name, input }]
   *   stopReason: 'end_turn' | 'tool_use' | 'input_required' | 'max_tokens' | 'content_filter'
   *   usage:      { inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, total }
   *   latency:    number (ms)
   *
   * @param {object} request - OpenAI-format request (validated against inputSchema).
   * @param {string} apiKey  - Provider API key.
   * @returns {Promise<object>} Normalized response (validated against outputSchema).
   * @throws {Error} If request is invalid, adapter is not registered, or response is malformed.
   */
  async send(request, apiKey, { timeoutMs = null, keyRef = null, baseUrl = null } = {}) {
    const { adapter, breaker } = this._admit(request, keyRef);

    let response;
    const deadline = deadlineFor(timeoutMs, request.llm.id);
    try {
      // The signal aborts the HTTP call in adapters that support it (Claude, OpenAI); the race
      // covers the ones that don't (the call is abandoned, its late answer ignored).
      response = await deadline.race(adapter.send(apiKey, request, { signal: deadline.signal, ...(baseUrl ? { baseUrl } : {}) }));
    } catch (err) {
      if (this._isProviderFailure(err)) breaker.onFailure(); else breaker.onNeutral();
      throw classifyProviderError(err, request.llm.id);
    } finally {
      deadline.clear();
    }
    breaker.onSuccess();

    this._validateResponse(request, response);
    return response;
  }

  /**
   * Streaming variant of send(): same validation, circuit breaker and rate
   * limit (one acquisition per call, not per chunk), but yields the reply as
   * it is generated.
   *
   * EVENTS:
   *   { type: 'text', text }   — a piece of the reply text, in order.
   *   { type: 'tool_call_delta', index, id?, name?, arguments } — a piece of a tool
   *                               call's JSON arguments; `index` = its position in
   *                               the final `toolCalls`, `id`/`name` on its first
   *                               delta. Optional: the final response always has
   *                               every tool call complete.
   *   { type: 'done', response } — last event: the full normalized response
   *                               (outputSchema), incl. toolCalls and usage.
   *
   * Adapters may implement `async *stream(apiKey, request)` yielding those
   * events; for the ones that don't, the reply is obtained with send() and
   * yielded as a single text event — every adapter can be streamed.
   *
   * @param {object} request - OpenAI-format request (validated against inputSchema).
   * @param {string} apiKey  - Provider API key.
   * @returns {AsyncGenerator<{ type: 'text', text: string } | { type: 'tool_call_delta', index: number, id?: string, name?: string, arguments: string } | { type: 'done', response: object }>}
   */
  async *stream(request, apiKey, { timeoutMs = null, idleTimeoutMs = null, keyRef = null, baseUrl = null, signal = null } = {}) {
    const { adapter, breaker } = this._admit(request, keyRef);

    let done = null;
    // On a stream the timeout bounds the wait for the FIRST event (a long answer
    // legitimately streams for minutes once it has started).
    const deadline = deadlineFor(timeoutMs, request.llm.id);
    // Aborted whenever this generator ends, however it ends: a call the provider has not
    // finished is never left open (nor generating) behind a consumer that is gone.
    const upstream = new AbortController();
    const cancelled = cancellation(signal);
    const providerSignal = AbortSignal.any([upstream.signal, ...(deadline.signal ? [deadline.signal] : []), ...(signal ? [signal] : [])]);
    let iterator = null;
    try {
      if (typeof adapter.stream === 'function') {
        iterator = adapter.stream(apiKey, request, { signal: providerSignal, ...(baseUrl ? { baseUrl } : {}) })[Symbol.asyncIterator]();
        let step = await cancelled.race(deadline.race(iterator.next()));
        deadline.clear();
        // After the first event, `idleTimeoutMs` bounds the gap between events: a provider
        // that stalls mid-answer ends the stream with 504 instead of hanging the client.
        const nextEvent = () => {
          if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return cancelled.race(iterator.next());
          const idle = deadlineFor(idleTimeoutMs, request.llm.id);
          return cancelled.race(idle.race(iterator.next())).finally(() => idle.clear());
        };
        for (; !step.done; step = await nextEvent()) {
          const event = step.value;
          if (event.type === 'done') { done = event.response; break; }
          if (event.type === 'text' && event.text) yield event;
          else if (event.type === 'tool_call_delta' && Number.isInteger(event.index)) yield event;
        }
        if (!done) throw new Error(`Adapter "${request.llm.id}" ended its stream without a final response`);
      } else {
        done = await cancelled.race(deadline.race(adapter.send(apiKey, request, { signal: providerSignal, ...(baseUrl ? { baseUrl } : {}) })));
        deadline.clear();
        if (done?.message) yield { type: 'text', text: done.message };
      }
    } catch (err) {
      if (signal?.aborted) { breaker.onNeutral(); throw cancelled.error(); } // the caller left: says nothing about the provider
      if (this._isProviderFailure(err)) breaker.onFailure(); else breaker.onNeutral();
      throw classifyProviderError(err, request.llm.id);
    } finally {
      deadline.clear();
      cancelled.clear();
      upstream.abort();
      if (!done) Promise.resolve(iterator?.return?.()).catch(() => { }); // not awaited: it queues behind a stalled next()
    }
    breaker.onSuccess();

    this._validateResponse(request, done);
    yield { type: 'done', response: done };
  }

  /**
   * Embeddings (POST /v1/embeddings): same circuit breaker, provider rate limit,
   * timeout and error classification as send(). The adapter must implement
   * `async embed(apiKey, { model, input: string[], dimensions?, encodingFormat? }, { signal })`
   * → `{ data: [{ index, embedding: number[] }], usage: { inputTokens } }`.
   * @returns {Promise<{ data, usage: { inputTokens, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total }, latency }>}
   */
  async embed(request, apiKey, { timeoutMs = null, keyRef = null, baseUrl = null } = {}) {
    const { adapter, breaker } = this._admit(request, keyRef, { validate: false });
    if (typeof adapter.embed !== 'function') {
      throw new GatewayError(400, 'EMBEDDINGS_NOT_SUPPORTED', `LLM "${request.llm.id}" does not provide embeddings`);
    }
    const input = request.input;
    if (!Array.isArray(input) || !input.length || input.some(t => typeof t !== 'string')) {
      throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'input must be a non-empty list of strings');
    }
    const deadline = deadlineFor(timeoutMs, request.llm.id);
    const started = Date.now();
    let result;
    try {
      result = await deadline.race(adapter.embed(apiKey, {
        model: request.llm.model, input, dimensions: request.dimensions, encodingFormat: request.encodingFormat,
      }, { signal: deadline.signal, ...(baseUrl ? { baseUrl } : {}) }));
    } catch (err) {
      if (this._isProviderFailure(err)) breaker.onFailure(); else breaker.onNeutral();
      throw classifyProviderError(err, request.llm.id);
    } finally {
      deadline.clear();
    }
    breaker.onSuccess();
    if (!Array.isArray(result?.data) || result.data.length !== input.length || result.data.some(d => !Array.isArray(d.embedding))) {
      throw new GatewayError(502, 'INVALID_PROVIDER_RESPONSE', `Invalid embeddings response from adapter "${request.llm.id}"`);
    }
    const inputTokens = Number.isInteger(result.usage?.inputTokens) ? result.usage.inputTokens : Math.ceil(input.join('').length / 4);
    return {
      data: result.data,
      usage: { inputTokens, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total: inputTokens },
      latency: Date.now() - started,
    };
  }

  /**
   * Image generation (POST /v1/images/generations). Optional adapter contract:
   *   generateImage(apiKey, { model, prompt, n, size, quality, style, responseFormat }, { signal })
   *     → { data: [{ url?, b64_json?, revised_prompt? }], usage?: { inputTokens?, outputTokens? } }
   * Same breaker, provider rate limit, timeout and error classification as send().
   */
  async generateImage(request, apiKey, { timeoutMs = null, keyRef = null, baseUrl = null } = {}) {
    const { adapter, breaker } = this._admit(request, keyRef, { validate: false });
    if (typeof adapter.generateImage !== 'function') {
      throw new GatewayError(400, 'IMAGES_NOT_SUPPORTED', `LLM "${request.llm.id}" does not generate images`);
    }
    if (typeof request.prompt !== 'string' || !request.prompt) {
      throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'prompt must be a non-empty string');
    }
    const deadline = deadlineFor(timeoutMs, request.llm.id);
    const started = Date.now();
    let result;
    try {
      const { model } = request.llm;
      const { prompt, n, size, quality, style, responseFormat } = request;
      result = await deadline.race(adapter.generateImage(apiKey, { model, prompt, n, size, quality, style, responseFormat }, { signal: deadline.signal, ...(baseUrl ? { baseUrl } : {}) }));
    } catch (err) {
      if (this._isProviderFailure(err)) breaker.onFailure(); else breaker.onNeutral();
      throw classifyProviderError(err, request.llm.id);
    } finally {
      deadline.clear();
    }
    breaker.onSuccess();
    if (!Array.isArray(result?.data) || !result.data.length || result.data.some(d => !d || (!d.url && !d.b64_json))) {
      throw new GatewayError(502, 'INVALID_PROVIDER_RESPONSE', `Invalid image response from adapter "${request.llm.id}"`);
    }
    const inputTokens = Number.isInteger(result.usage?.inputTokens) ? result.usage.inputTokens : 0;
    const outputTokens = Number.isInteger(result.usage?.outputTokens) ? result.usage.outputTokens : 0;
    return {
      data: result.data,
      usage: { inputTokens, outputTokens, cacheWriteTokens: 0, cacheReadTokens: 0, total: inputTokens + outputTokens, images: result.data.length },
      latency: Date.now() - started,
    };
  }

  /**
   * Opens a realtime voice session. Optional adapter contract (IRealtimeSession,
   * infraestructure/output/llm/realtime/OpenAiRealtimeSession.js):
   *   openRealtime(apiKey, options, { signal }) → session { model, send(event), close(), on('event'|'usage'|'close') }
   * Breaker, provider rate limit and error classification as send(); `timeoutMs` bounds the opening.
   */
  async openRealtime(request, apiKey, { timeoutMs = null, keyRef = null, baseUrl = null } = {}) {
    const { adapter, breaker } = this._admit(request, keyRef, { validate: false });
    if (typeof adapter.openRealtime !== 'function') {
      throw new GatewayError(400, 'REALTIME_NOT_SUPPORTED', `LLM "${request.llm.id}" does not offer realtime sessions`);
    }
    const deadline = deadlineFor(timeoutMs, request.llm.id);
    let session;
    try {
      session = await deadline.race(adapter.openRealtime(apiKey, { ...(request.realtime ?? {}), model: request.llm.model }, { signal: deadline.signal, ...(baseUrl ? { baseUrl } : {}) }));
    } catch (err) {
      if (this._isProviderFailure(err)) breaker.onFailure(); else breaker.onNeutral();
      throw classifyProviderError(err, request.llm.id);
    } finally {
      deadline.clear();
    }
    breaker.onSuccess();
    // Provider errors later in the session count for the breaker too (a dropped socket is a failure).
    session.on?.('close', ({ code } = {}) => { if (code && code !== 1000 && code !== 1005) breaker.onFailure(); });
    return session;
  }

  /**
   * Text-to-speech (POST /v1/audio/speech). Optional adapter contract (base/Speech.js):
   *   speak(apiKey, { model, input, voice, responseFormat, speed, instructions }, { signal })
   *     → { buffer, contentType, usage?: { inputTokens?, outputTokens?, characters? } }
   * Same breaker, provider rate limit, timeout and error classification as send().
   */
  async speak(request, apiKey, { timeoutMs = null, keyRef = null, baseUrl = null } = {}) {
    const { adapter, breaker } = this._admit(request, keyRef, { validate: false });
    if (typeof adapter.speak !== 'function') {
      throw new GatewayError(400, 'SPEECH_NOT_SUPPORTED', `LLM "${request.llm.id}" does not synthesize speech`);
    }
    if (typeof request.input !== 'string' || !request.input) {
      throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'input must be a non-empty string');
    }
    const deadline = deadlineFor(timeoutMs, request.llm.id);
    const started = Date.now();
    let result;
    try {
      const { model } = request.llm;
      const { input, voice, responseFormat, speed, instructions } = request;
      result = await deadline.race(adapter.speak(apiKey, { model, input, voice, responseFormat, speed, instructions }, { signal: deadline.signal, ...(baseUrl ? { baseUrl } : {}) }));
    } catch (err) {
      if (this._isProviderFailure(err)) breaker.onFailure(); else breaker.onNeutral();
      throw classifyProviderError(err, request.llm.id);
    } finally {
      deadline.clear();
    }
    breaker.onSuccess();
    if (!Buffer.isBuffer(result?.buffer) || !result.buffer.length) {
      throw new GatewayError(502, 'INVALID_PROVIDER_RESPONSE', `Invalid speech response from adapter "${request.llm.id}"`);
    }
    const inputTokens = Number.isInteger(result.usage?.inputTokens) ? result.usage.inputTokens : 0;
    const outputTokens = Number.isInteger(result.usage?.outputTokens) ? result.usage.outputTokens : 0;
    return {
      buffer: result.buffer,
      contentType: result.contentType || 'application/octet-stream',
      usage: { inputTokens, outputTokens, cacheWriteTokens: 0, cacheReadTokens: 0, total: inputTokens + outputTokens, characters: request.input.length },
      latency: Date.now() - started,
    };
  }

  /**
   * Checks shared by send() and stream(): request shape, registered adapter,
   * circuit breaker and rate limit.
   * @returns {{ adapter: object, breaker: CircuitBreaker }}
   */
  _admit(request, keyRef = null, { validate = true } = {}) {
    // Messages are kept as they always were (callers/tests match on them); the
    // typed errors add httpStatus/code/headers (see GatewayError).
    if (!request) {
      throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'Request is required but was not provided.');
    }
    if (!request.llm || !request.llm.id) {
      throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'Request must include a valid llm.id.');
    }

    const requestValidation = validate ? jsonSchema.validate(request, inputSchema) : { valid: true };
    if (!requestValidation.valid) {
      const errors = requestValidation.errors.map(e => '  - ' + e.property + ': ' + e.message).join('\n');
      throw new GatewayError(400, 'INVALID_LLM_REQUEST', 'Invalid request:\n' + errors + '\nRequest received:\n' + JSON.stringify(request, null, 2));
    }

    const adapter = this.adapters.get(request.llm.id);
    if (!adapter) {
      throw new GatewayError(404, 'LLM_NOT_REGISTERED', 'Adapter "' + request.llm.id + '" not registered');
    }
    if (this.isDisabled(request.llm.id, request.llm.model ?? null)) {
      throw new GatewayError(503, 'MODEL_DISABLED', `LLM "${request.llm.id}"${request.llm.model ? ` model "${request.llm.model}"` : ''} is out of service (llmAvailability)`);
    }
    // Structured outputs (request.responseFormat json_schema | json_object): only adapters that
    // declare they honour it — an adapter that ignored it would return free text as if it were JSON.
    // Speech and image requests use `responseFormat` for their output format ("mp3", "b64_json"…): not this.
    const structured = ['json_schema', 'json_object'].includes(request.responseFormat?.type);
    if (structured && adapter.supportsStructuredOutputs !== true) {
      throw new GatewayError(400, 'STRUCTURED_OUTPUT_NOT_SUPPORTED', `LLM "${request.llm.id}" does not support structured outputs (response_format ${request.responseFormat.type})`);
    }

    // One breaker per API key when the call says which (keyRef: several keys per LLM):
    // a saturated or revoked key doesn't cut the provider for the others.
    const breaker = this._getCircuitBreaker(keyRef ? `${request.llm.id}:${keyRef}` : request.llm.id);
    if (breaker.isOpen()) {
      throw new GatewayError(503, 'PROVIDER_UNAVAILABLE',
        `[LlmProvider] 503 Provider Unavailable: circuit open for adapter "${request.llm.id}" (${breaker.consecutiveFailures} consecutive failures) — retrying again after the cooldown window`,
        { headers: { 'Retry-After': GatewayError.retryAfterSeconds(breaker.retryAfterMs) } });
    }

    // Models with a cluster-wide provider limit (ProviderLimiter, providerLimits) skip the per-replica one.
    if (this._rateLimitBypass?.(request.llm.id, request.llm.model)) return { adapter, breaker };
    const limiter = this._getRateLimiter(request.llm.id, request.llm.model);
    if (!limiter.tryAcquire()) {
      breaker.onNeutral();
      throw new GatewayError(429, 'PROVIDER_RATE_LIMITED',
        `[LlmProvider] 429 Rate Limit Exceeded: adapter "${request.llm.id}" model "${request.llm.model || 'default'}" (limit: ${RATE_LIMIT_RPM} req/min)`,
        { headers: { 'Retry-After': GatewayError.retryAfterSeconds(limiter.retryAfterMs) } });
    }

    return { adapter, breaker };
  }

  _validateResponse(request, response) {
    const responseValidation = jsonSchema.validate(response, outputSchema);
    if (!responseValidation.valid) {
      const errors = responseValidation.errors.map(e => '  - ' + e.property + ': ' + e.message).join('\n');
      throw new GatewayError(502, 'INVALID_PROVIDER_RESPONSE', 'Invalid response from adapter "' + request.llm.id + '":\n' + errors + '\nResponse received:\n' + JSON.stringify(response, null, 2));
    }
  }

  /** The error raised when a model id would belong to two LLMs (409, suggests the prefix). */
  static duplicateModelError(model, owner, adapterId) {
    return duplicateModelError(model, owner, adapterId);
  }

  /** @returns {object} JSON Schema for LlmProvider.send() input. */
  get inputSchema() { return inputSchema; }

  /** @returns {object} JSON Schema for LlmProvider.send() output. */
  get outputSchema() { return outputSchema; }
};