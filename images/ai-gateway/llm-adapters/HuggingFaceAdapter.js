// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const OpenAI = require("openai");
const path = require("path");
const { CardLoader } = require('../beesion-ai.js');
const { loadCard } = CardLoader;

module.exports = class HuggingFaceAdapter {

  get id() {
    return "HuggingFace";
  }

  get card() {
    return loadCard(path.join(__dirname, "HuggingFaceAdapter.card.yaml"));
  }

  /**
   * Receives an OpenAI-format request from LlmProvider and calls Hugging
   * Face's Inference Providers router — an OpenAI-compatible Chat
   * Completions endpoint that fronts many third-party inference backends
   * (Together, Replicate, Fireworks, etc.) behind a single API key, with a
   * free monthly credit allowance. Same OpenAI SDK as OpenAIAdapter, just
   * pointed at a different baseURL.
   *
   * IMPORTANT: the router requires a provider-selection suffix on the model
   * id (`:fastest`, `:cheapest`, or an explicit provider name like
   * `:together`) — a bare model id with no suffix is rejected. Callers
   * overriding `llm.model` must include a suffix.
   *
   * REQUEST (OpenAI format from LlmProvider):
   *   llm:          { id, model, maxTokens, temperature, topP, stopSequences,
   *                   presencePenalty, frequencyPenalty }
   *   messages:     OpenAI messages array (system, user, assistant, tool)
   *   tools:        [{ type: 'function', function: { name, description, parameters } }]
   *   tool_choice:  'auto' | 'none' | 'required' | { type: 'function', function: { name } }
   *
   * FIELD MAPPING:
   *   llm.maxTokens        → max_tokens (this router, like most third-party
   *                          "OpenAI-compatible" APIs, still uses the older
   *                          max_tokens field rather than OpenAI's newer
   *                          max_completion_tokens)
   *   llm.stopSequences    → stop
   *   llm.presencePenalty  → presence_penalty
   *   llm.frequencyPenalty → frequency_penalty
   *   tool_choice object   → passed through as-is (OpenAI native format)
   *
   * Note: topK is not supported and is intentionally omitted. Tool-calling
   * support varies by which underlying model/provider is actually routed to.
   *
   * RESPONSE (normalized): same shape as OpenAIAdapter's.
   */
  async send(apiKey, request) {
    const client = new OpenAI({ apiKey, baseURL: "https://router.huggingface.co/v1" });
    const start  = Date.now();

    const params = {
      model:    request.llm.model || "meta-llama/Llama-3.1-8B-Instruct:fastest",
      messages: request.messages,
    };

    if (request.llm.temperature      !== undefined) params.temperature       = request.llm.temperature;
    if (request.llm.maxTokens        !== undefined) params.max_tokens        = request.llm.maxTokens;
    if (request.llm.topP             !== undefined) params.top_p             = request.llm.topP;
    if (request.llm.stopSequences?.length)          params.stop              = request.llm.stopSequences;
    if (request.llm.presencePenalty  !== undefined) params.presence_penalty  = request.llm.presencePenalty;
    if (request.llm.frequencyPenalty !== undefined) params.frequency_penalty = request.llm.frequencyPenalty;

    if (request.tools?.length) {
      params.tools = request.tools;

      const tc = request.tool_choice;
      if (tc !== undefined) {
        params.tool_choice = tc;
      }
      if (tc && typeof tc === 'object' && tc.function?.name) {
        params.parallel_tool_calls = false;
      }
    }

    const response = await client.chat.completions.create(params);
    const choice   = response.choices[0];

    const usage = {
      inputTokens:      response.usage?.prompt_tokens     || 0,
      outputTokens:     response.usage?.completion_tokens || 0,
      total:             response.usage?.total_tokens      || 0,
      cacheWriteTokens: 0,
      cacheReadTokens:  0,
    };

    const toolCalls = choice.message?.tool_calls;

    if (toolCalls?.length) {
      return {
        message:   null,
        toolCalls: toolCalls.map(tc => ({
          id:    tc.id,
          name:  tc.function.name,
          input: JSON.parse(tc.function.arguments),
        })),
        stopReason: "tool_use",
        usage,
        latency: Date.now() - start,
      };
    }

    return {
      message:    choice.message?.content ?? null,
      toolCalls:  [],
      stopReason: "end_turn",
      usage,
      latency: Date.now() - start,
    };
  }
};
