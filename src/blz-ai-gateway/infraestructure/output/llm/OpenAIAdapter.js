// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const OpenAI = require("openai");
const path = require("path");
const { loadCard } = require("../../../application/helper/CardLoader.js");
const { OpenAiRealtimeSession } = require("./realtime/OpenAiRealtimeSession.js");

module.exports = class OpenAIAdapter {

  /** Honours request.responseFormat (json_schema / json_object) natively. */
  get supportsStructuredOutputs() { return true; }

  get id() {
    return "OpenAI";
  }

  get card() {
    return loadCard(path.join(__dirname, "OpenAIAdapter.card.yaml"));
  }

  /** SDK client for a call (AzureOpenAiAdapter overrides it). baseUrl: the key's own endpoint (Tenant key / aiCredentials). */
  _client(apiKey, baseUrl = null) {
    return new OpenAI({ apiKey, maxRetries: 0, ...(baseUrl ? { baseURL: baseUrl } : {}) });
  }

  /**
   * Realtime voice session (IRealtimeSession, see llm/realtime/OpenAiRealtimeSession.js).
   * URL: BLZ_AI_OPENAI_REALTIME_URL or wss://api.openai.com/v1/realtime.
   */
  async openRealtime(apiKey, options, { signal } = {}) {
    const base = process.env.BLZ_AI_OPENAI_REALTIME_URL || 'wss://api.openai.com/v1/realtime';
    const model = this._model(options.model);
    return OpenAiRealtimeSession.open({
      url: `${base}?model=${encodeURIComponent(model)}`,
      headers: { Authorization: `Bearer ${apiKey}`, ...(options.safetyIdentifier ? { 'OpenAI-Safety-Identifier': options.safetyIdentifier } : {}) },
      options: { ...options, model },
      signal,
    });
  }

  /** Model name on the wire (AzureOpenAiAdapter maps it to its deployment). */
  _model(model) {
    return model;
  }

  /**
   * Receives an OpenAI-format request from LlmProvider and calls the OpenAI API directly.
   * Since LlmProvider already speaks OpenAI format, translation is minimal — mainly
   * normalizing field names and mapping the response to the shared output contract.
   *
   * REQUEST (OpenAI format from LlmProvider):
   *   llm:          { id, model, maxTokens, temperature, topP, stopSequences,
   *                   presencePenalty, frequencyPenalty }
   *   messages:     OpenAI messages array (system, user, assistant, tool)
   *   tools:        [{ type: 'function', function: { name, description, parameters } }]
   *   tool_choice:  'auto' | 'none' | 'required' | { type: 'function', function: { name } }
   *
   * FIELD MAPPING:
   *   llm.maxTokens        → max_completion_tokens
   *   llm.stopSequences    → stop
   *   llm.presencePenalty  → presence_penalty
   *   llm.frequencyPenalty → frequency_penalty
   *   tool_choice object   → passed through as-is (OpenAI native format)
   *
   * Note: topK is not supported by OpenAI and is intentionally omitted.
   *
   * RESPONSE (normalized):
   *   message:    string | null
   *   toolCalls:  [{ id, name, input }]
   *   stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'content_filter'
   *   usage:      { inputTokens, outputTokens, total }
   *   latency:    number
   */
  /** POST /v1/embeddings through the OpenAI API. */
  /**
   * Image generation (POST /v1/images/generations): dall-e-3, gpt-image-1…
   * gpt-image-1 reports token usage; dall-e models are priced per image (price.perImage).
   */
  async generateImage(apiKey, { model, prompt, n, size, quality, style, responseFormat }, { signal, baseUrl } = {}) {
    const client = this._client(apiKey, baseUrl);
    const params = { model: this._model(model), prompt };
    if (Number.isInteger(n)) params.n = n;
    if (size) params.size = size;
    if (quality) params.quality = quality;
    if (style) params.style = style;
    if (responseFormat) params.response_format = responseFormat;
    const response = await client.images.generate(params, { signal });
    return {
      data: (response.data ?? []).map(d => ({ url: d.url, b64_json: d.b64_json, revised_prompt: d.revised_prompt })),
      usage: { inputTokens: response.usage?.input_tokens ?? null, outputTokens: response.usage?.output_tokens ?? null },
    };
  }

  async embed(apiKey, { model, input, dimensions }, { signal, baseUrl } = {}) {
    const client = this._client(apiKey, baseUrl);
    const params = { model: this._model(model), input, encoding_format: 'float' };
    if (Number.isInteger(dimensions)) params.dimensions = dimensions;
    const response = await client.embeddings.create(params, { signal });
    return {
      data: response.data.map(d => ({ index: d.index, embedding: d.embedding })),
      usage: { inputTokens: response.usage?.prompt_tokens ?? null },
    };
  }

  async send(apiKey, request, { signal, baseUrl } = {}) {
    // maxRetries 0: retries are the gateway's (see ClaudeAdapter).
    const client = this._client(apiKey, baseUrl);
    const start  = Date.now();
    const params = this._buildParams(request);

    // ── Call OpenAI ───────────────────────────────────────────────────────────
    const response = await client.chat.completions.create(params, { signal });
    const choice   = response.choices[0];

    return this._toResponse(choice.message?.content ?? choice.message?.refusal ?? null, choice.message?.tool_calls, response.usage, start,
      choice.message?.refusal && !choice.message?.content ? 'content_filter' : choice.finish_reason);
  }

  /**
   * Same request as send(), with `stream: true`: yields { type: 'text', text }
   * per content delta and a final { type: 'done', response } (same shape as
   * send()). Tool-call argument deltas are accumulated by index for the final
   * response and also yielded as { type: 'tool_call_delta', index, id?, name?,
   * arguments } (`id`/`name` on the first delta of each call).
   */
  async *stream(apiKey, request, { signal, baseUrl } = {}) {
    const client = this._client(apiKey, baseUrl);
    const start  = Date.now();
    const params = { ...this._buildParams(request), stream: true, stream_options: { include_usage: true } };

    let text = '';
    let usage = null;
    let finish = null;
    const toolCalls = [];
    for await (const chunk of await client.chat.completions.create(params, { signal })) {
      if (chunk.usage) usage = chunk.usage;
      if (chunk.choices?.[0]?.finish_reason) finish = chunk.choices[0].finish_reason;
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        text += delta.content;
        yield { type: 'text', text: delta.content };
      }
      for (const tc of delta.tool_calls ?? []) {
        const call = toolCalls[tc.index] ??= { id: '', function: { name: '', arguments: '' } };
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
        const event = { type: 'tool_call_delta', index: tc.index, arguments: tc.function?.arguments ?? '' };
        if (tc.id) event.id = tc.id;
        if (tc.function?.name) event.name = tc.function.name;
        if (event.id || event.name || event.arguments) yield event;
      }
    }
    yield { type: 'done', response: this._toResponse(text || null, toolCalls.filter(Boolean), usage, start, finish) };
  }

  _buildParams(request) {
    const params = {
      model:    this._model(request.llm.model || "gpt-4o"),
      messages: request.messages,
    };

    // Generation config
    if (request.llm.temperature    !== undefined) params.temperature       = request.llm.temperature;
    if (request.llm.maxTokens      !== undefined) params.max_completion_tokens = request.llm.maxTokens;
    if (request.llm.topP           !== undefined) params.top_p             = request.llm.topP;
    if (request.llm.stopSequences?.length)        params.stop              = request.llm.stopSequences;
    if (request.llm.presencePenalty  !== undefined) params.presence_penalty  = request.llm.presencePenalty;
    if (request.llm.frequencyPenalty !== undefined) params.frequency_penalty = request.llm.frequencyPenalty;

    // Structured outputs: OpenAI's own response_format.
    if (request.responseFormat) params.response_format = request.responseFormat;

    // Reasoning models and prompt caching (ModelDefaultsStage / the caller).
    if (request.llm.reasoningEffort) params.reasoning_effort = request.llm.reasoningEffort;
    if (request.promptCache?.key) params.prompt_cache_key = request.promptCache.key;
    if (request.promptCache?.retention) params.prompt_cache_retention = request.promptCache.retention;

    // Tools
    if (request.tools?.length) {
      params.tools = request.tools; // already in OpenAI format

      const tc = request.tool_choice;
      if (tc !== undefined) {
        params.tool_choice = tc;
      }

      // Disable parallel tool calls when tool_choice targets a single specific function,
      // mirroring the strict single-call behaviour of Gemini's allowedFunctionNames.
      if (tc && typeof tc === 'object' && tc.function?.name) {
        params.parallel_tool_calls = false;
      }
    }

    return params;
  }

  /**
   * OpenAI usage → normalized usage. Cached tokens are a SUBSET of prompt_tokens
   * (prompt_tokens_details.cached_tokens): fresh input = prompt − cached, and the cached part goes
   * to cacheReadTokens (priced at cacheRead, ~10% of input) — counting them as input overstated the
   * cost. reasoning_tokens are already inside completion_tokens (reported apart, not added).
   */
  static usageOf(rawUsage) {
    const prompt = rawUsage?.prompt_tokens || 0;
    const cached = Math.min(rawUsage?.prompt_tokens_details?.cached_tokens || 0, prompt);
    const reasoning = rawUsage?.completion_tokens_details?.reasoning_tokens || 0;
    return {
      inputTokens:  prompt - cached,
      outputTokens: rawUsage?.completion_tokens || 0,
      total:        rawUsage?.total_tokens      || 0,
      cacheWriteTokens: 0,
      cacheReadTokens:  cached,
      ...(reasoning ? { reasoningTokens: reasoning } : {}),
    };
  }

  _toResponse(content, toolCalls, rawUsage, start, finish = null) {
    const usage = OpenAIAdapter.usageOf(rawUsage);

    if (toolCalls?.length) {
      return {
        message:   null,
        toolCalls: toolCalls.map(tc => ({
          id:    tc.id,
          name:  tc.function.name,
          input: JSON.parse(tc.function.arguments || '{}'),
        })),
        stopReason: "tool_use",
        usage,
        latency: Date.now() - start,
      };
    }

    return {
      message:    content,
      toolCalls:  [],
      stopReason: finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'content_filter' : 'end_turn',
      usage,
      latency: Date.now() - start,
    };
  }
};