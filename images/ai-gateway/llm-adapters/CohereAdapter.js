// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const axios = require('axios');
const path  = require('path');
const { CardLoader } = require('../beesion-ai.js');
const { loadCard } = CardLoader;

/**
 * CohereAdapter — LLM adapter for Cohere's Chat API v2 (free trial key
 * available: https://dashboard.cohere.com/api-keys, low RPM limit for
 * dev/test use).
 *
 * Unlike Groq/Mistral/OpenRouter/HuggingFace, Cohere's wire format is NOT
 * OpenAI-compatible — this adapter does real request/response translation,
 * calling `POST https://api.cohere.com/v2/chat` directly via axios (same
 * pattern as KokoroAdapter/WhisperAdapter).
 *
 * REQUEST TRANSLATION:
 *   llm.model            → model (default 'command-a-03-2025')
 *   messages             → messages (Cohere v2 aligned its message shape
 *                          closely with OpenAI's for role/content — passed
 *                          through as-is)
 *   llm.maxTokens         → max_tokens
 *   llm.temperature       → temperature
 *   tools                 → tools (passed through as-is — Cohere v2 aligned
 *                          its tool schema with OpenAI's function-calling
 *                          shape, but this hasn't been verified against live
 *                          traffic; flag for a real smoke test)
 *   tool_choice           → Cohere only accepts 'REQUIRED'/'NONE' (no
 *                          'auto'): request.tool_choice === 'required' →
 *                          'REQUIRED', === 'none' → 'NONE', anything else
 *                          (including 'auto'/undefined) → omitted, letting
 *                          Cohere decide — equivalent to OpenAI's 'auto'.
 *   stream                → always false — this adapter is non-streaming,
 *                          matching every other LlmProvider adapter.
 *
 * RESPONSE TRANSLATION (normalized):
 *   message.content[].text (type: 'text' blocks) → message (joined)
 *   message.tool_calls[]                          → toolCalls
 *   finish_reason 'TOOL_CALL'                      → stopReason: 'tool_use'
 *   finish_reason anything else                    → stopReason: 'end_turn'
 *   usage.tokens.{input,output}_tokens             → usage.{input,output}Tokens
 */
module.exports = class CohereAdapter {

  get id()   { return 'Cohere'; }
  get card() { return loadCard(path.join(__dirname, 'CohereAdapter.card.yaml')); }

  async send(apiKey, request) {
    const start = Date.now();

    const payload = {
      model:    request.llm.model || 'command-a-03-2025',
      messages: request.messages,
      stream:   false,
    };

    if (request.llm.maxTokens   !== undefined) payload.max_tokens  = request.llm.maxTokens;
    if (request.llm.temperature !== undefined) payload.temperature = request.llm.temperature;

    if (request.tools?.length) {
      payload.tools = request.tools;

      if (request.tool_choice === 'required') payload.tool_choice = 'REQUIRED';
      else if (request.tool_choice === 'none') payload.tool_choice = 'NONE';
      // 'auto' / undefined / anything else → omit, Cohere auto-decides.
    }

    let response;
    try {
      response = await axios.post('https://api.cohere.com/v2/chat', payload, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
      });
    } catch (err) {
      if (err.response) {
        const body = typeof err.response.data === 'string' ? err.response.data : JSON.stringify(err.response.data);
        const httpError = new Error(`Cohere: service returned ${err.response.status}: ${body}`);
        httpError.status = err.response.status;
        throw httpError;
      }
      throw err;
    }

    const data = response.data;

    const usage = {
      inputTokens:      data.usage?.tokens?.input_tokens  || 0,
      outputTokens:     data.usage?.tokens?.output_tokens || 0,
      total:             (data.usage?.tokens?.input_tokens || 0) + (data.usage?.tokens?.output_tokens || 0),
      cacheWriteTokens: 0,
      cacheReadTokens:  0,
    };

    const toolCalls = data.message?.tool_calls;

    if (toolCalls?.length) {
      return {
        message:   null,
        toolCalls: toolCalls.map(tc => ({
          id:    tc.id,
          name:  tc.function.name,
          input: JSON.parse(tc.function.arguments),
        })),
        stopReason: 'tool_use',
        usage,
        latency: Date.now() - start,
      };
    }

    const textBlocks = data.message?.content?.filter(b => b.type === 'text') ?? [];

    return {
      message:    textBlocks.length ? textBlocks.map(b => b.text).join('') : null,
      toolCalls:  [],
      stopReason: 'end_turn',
      usage,
      latency: Date.now() - start,
    };
  }
};
