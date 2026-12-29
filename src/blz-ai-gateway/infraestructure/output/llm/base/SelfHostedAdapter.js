// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const OpenAI = require('openai');
const { openAiCompatibleSpeak } = require('./Speech.js');

const DEFAULT_RESPONSE = {
  message:    null,
  toolCalls:  [],
  stopReason: "end_turn",
  question:   null,
  usage:      { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, total: 0 },
  latency:    0,
};

/**
 * SelfHostedAdapter — Base adapter for any model served via vLLM.
 *
 * vLLM exposes an OpenAI-compatible API, so this adapter passes the
 * OpenAI-format request from LlmProvider through with minimal mapping,
 * pointing to a different base URL.
 *
 * REQUEST (OpenAI format from LlmProvider):
 *   llm:          { id, model, maxTokens, temperature, topP, stopSequences,
 *                   presencePenalty, frequencyPenalty }
 *   messages:     OpenAI messages array (system, user, assistant, tool)
 *   tools:        [{ type: 'function', function: { name, description, parameters } }]
 *   tool_choice:  'auto' | 'none' | { type: 'function', function: { name } }
 *
 * FIELD MAPPING:
 *   llm.maxTokens        → max_completion_tokens
 *   llm.stopSequences    → stop
 *   llm.presencePenalty  → presence_penalty
 *   llm.frequencyPenalty → frequency_penalty
 *
 * RESPONSE (normalized):
 *   message:    string | null
 *   toolCalls:  [{ id, name, input }]
 *   stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'content_filter'
 *   usage:      { inputTokens, outputTokens, total }
 *   latency:    number
 *
 * EXTENDING:
 *   Create one subclass per deployed model in its own file:
 *
 *   const { SelfHostedAdapter } = require('./SelfHostedAdapter');
 *
 *   module.exports = class BlazedpathAdapter extends SelfHostedAdapter {
 *     get id()    { return 'Blazedpath'; }
 *     get model() { return 'blazedpath-merged'; }
 *   };
 *
 * SERVICE URL RESOLUTION (in priority order):
 *   1. Constructor argument (subclasses may resolve their own env var here,
 *      e.g. BlazedpathAdapter reads BLZ_AI_LLM_BLAZEDPATH_URL)
 *   2. env var {ID}_SERVICE_URL  e.g. SELFHOSTED_SERVICE_URL
 *   3. Default: http://{id-lowercase}-service:8000
 *
 * AUTHENTICATION:
 *   The `apiKey` passed into `send()` (resolved by ApiKeyRepository from the
 *   `aiCredentials` entry whose `agent` matches this adapter's `id`) is forwarded
 *   as-is to the OpenAI client, which sends it as `Authorization: Bearer <apiKey>`.
 *   Deployments that don't require auth can simply omit the credential — the
 *   OpenAI SDK still functions with an undefined/empty apiKey.
 *
 * EXTRA HEADERS:
 *   Override `get extraHeaders()` in a subclass to send additional fixed headers
 *   with every request (e.g. `ngrok-skip-browser-warning` for a tunneled endpoint).
 */
class SelfHostedAdapter {

  constructor(serviceUrl) {
    this._serviceUrl = serviceUrl
      || process.env[`${this.id.toUpperCase()}_SERVICE_URL`]
      || `http://${this.id.toLowerCase()}-service:8000`;
  }

  get id()    { return 'SelfHosted'; }
  /** OpenAI-compatible servers (vLLM…) take response_format; override with false for one that doesn't. */
  get supportsStructuredOutputs() { return true; }
  get model() { return 'default'; }
  get extraHeaders() { return {}; }
  // Base class has no card of its own — its __dirname is base/, not a
  // subclass's directory. Each concrete subclass overrides this with its own
  // `path.join(__dirname, '<AdapterName>.card.yaml')`.
  get card() { return null; }

  /**
   * Embeddings from an OpenAI-compatible self-hosted server (Hugging Face TEI,
   * vLLM, Ollama…): POST {serviceUrl}/v1/embeddings.
   */
  async embed(apiKey, { model, input, dimensions }, { signal } = {}) {
    const client = new OpenAI({ apiKey: apiKey || 'dummy', baseURL: `${this._serviceUrl}/v1`, defaultHeaders: this.extraHeaders, maxRetries: 0 });
    const params = { model: model || this.model, input, encoding_format: 'float' };
    if (Number.isInteger(dimensions)) params.dimensions = dimensions;
    const response = await client.embeddings.create(params, { signal });
    return {
      data: response.data.map(d => ({ index: d.index, embedding: d.embedding })),
      usage: { inputTokens: response.usage?.prompt_tokens ?? null },
    };
  }


  /**
   * Image generation (POST /v1/images/generations) through an OpenAI-compatible API.
   * @returns {Promise<{ data: { url?, b64_json?, revised_prompt? }[], usage: { inputTokens?, outputTokens? } }>}
   */
  async generateImage(apiKey, { model, prompt, n, size, quality, style, responseFormat }, { signal } = {}) {
    const params = { model: model || this.model, prompt };
    if (Number.isInteger(n)) params.n = n;
    if (size) params.size = size;
    if (quality) params.quality = quality;
    if (style) params.style = style;
    if (responseFormat) params.response_format = responseFormat;
    const response = await new OpenAI({ apiKey: apiKey || 'dummy', baseURL: `${this._serviceUrl}/v1`, defaultHeaders: this.extraHeaders, maxRetries: 0 }).images.generate(params, { signal });
    return {
      data: (response.data ?? []).map(d => ({ url: d.url, b64_json: d.b64_json, revised_prompt: d.revised_prompt })),
      usage: { inputTokens: response.usage?.input_tokens ?? null, outputTokens: response.usage?.output_tokens ?? null },
    };
  }

  /** Text-to-speech (POST /v1/audio/speech) on an OpenAI-compatible server (Kokoro, vLLM…). See base/Speech.js. */
  async speak(apiKey, { model, input, voice, responseFormat, speed, instructions }, { signal } = {}) {
    return openAiCompatibleSpeak({ apiKey, baseURL: `${this._serviceUrl}/v1`, headers: this.extraHeaders, model: model || this.model, input, voice, responseFormat, speed, instructions, signal });
  }

  async send(apiKey, request, { signal } = {}) {
    const client = new OpenAI({
      apiKey:  apiKey || 'dummy',
      baseURL: `${this._serviceUrl}/v1`,
      defaultHeaders: this.extraHeaders,
      // Retries are the gateway's (routing.defaults.retry), not hidden SDK ones.
      maxRetries: 0,
    });

    const start = Date.now();

    const params = {
      model:    request.llm.model || this.model,
      messages: request.messages,
    };

    if (request.llm.temperature      !== undefined) params.temperature           = request.llm.temperature;
    if (request.llm.maxTokens        !== undefined) params.max_completion_tokens = request.llm.maxTokens;
    if (request.llm.topP             !== undefined) params.top_p                 = request.llm.topP;
    if (request.llm.stopSequences?.length)          params.stop                  = request.llm.stopSequences;
    if (request.llm.presencePenalty  !== undefined) params.presence_penalty      = request.llm.presencePenalty;
    if (request.llm.frequencyPenalty !== undefined) params.frequency_penalty     = request.llm.frequencyPenalty;

    // Structured outputs: vLLM / TEI-style servers take OpenAI's response_format (guided decoding).
    if (request.responseFormat) params.response_format = request.responseFormat;

    if (request.tools?.length) {
      params.tools       = request.tools;
      params.tool_choice = request.tool_choice ?? 'auto';
    }

    const response = await client.chat.completions.create(params, { signal });
    const choice   = response.choices[0];
    const latency  = Date.now() - start;

    const usage = {
      inputTokens:  response.usage?.prompt_tokens     || 0,
      outputTokens: response.usage?.completion_tokens || 0,
      total:        response.usage?.total_tokens       || 0,
      // vLLM's OpenAI-compatible API has no separate cache token concept — kept
      // at 0 only for shape parity across providers (see OpenAIAdapter).
      cacheWriteTokens: 0,
      cacheReadTokens:  0,
    };

    if (choice.message?.tool_calls?.length) {
      return {
        ...DEFAULT_RESPONSE,
        toolCalls: choice.message.tool_calls.map(tc => ({
          id:    tc.id,
          name:  tc.function.name,
          input: JSON.parse(tc.function.arguments),
        })),
        stopReason: 'tool_use',
        usage,
        latency,
      };
    }

    return {
      ...DEFAULT_RESPONSE,
      message:    choice.message?.content ?? null,
      stopReason: 'end_turn',
      usage,
      latency,
    };
  }
}

module.exports = { SelfHostedAdapter };