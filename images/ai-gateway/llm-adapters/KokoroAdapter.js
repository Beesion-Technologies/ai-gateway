// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const axios = require('axios');
const path  = require('path');
const { CardLoader } = require('../beesion-ai.js');
const { loadCard } = CardLoader;

/**
 * KokoroAdapter — Text-to-speech adapter for LlmProvider.
 *
 * Calls a self-hosted `Kokoro-FastAPI` instance (OpenAI Audio Speech API
 * compatible: https://github.com/remsky/Kokoro-FastAPI) over
 * `POST /v1/audio/speech` (JSON in, raw audio bytes out).
 *
 * NOTE: this is the inverse of WhisperAdapter — Kokoro turns TEXT into
 * AUDIO. It does not transcribe audio to text.
 *
 * Registered with id "Kokoro".
 *
 * SERVICE URL:
 *   Constructor arg → env var BLZ_AI_LLM_KOKORO_SERVICE_URL → default
 *   'http://kokoro-fastapi:8880' (the image's default listen port).
 *
 * AUTHENTICATION:
 *   Kokoro-FastAPI has no built-in auth. The `apiKey` passed into `send()`
 *   (resolved by ApiKeyRepository from the `aiCredentials` entry for adapter
 *   id "Kokoro") is forwarded, when present, as `Authorization: Bearer
 *   <apiKey>` — useful only if the deployment sits behind a proxy/gateway
 *   that enforces one. Deployments with no such proxy can omit the
 *   `aiCredentials.Kokoro` entry entirely.
 *
 * REQUEST:
 *   Text to synthesize is the last user message in `messages[]` (string or
 *   the `text` blocks of a content array — same extraction as NllbAdapter).
 *   llm.model → Kokoro's `voice` field (e.g. "af_bella", "am_michael") —
 *   defaults to `this.voice` if not set. Kokoro's own `model` field is
 *   always "kokoro" (its only model) and not user-configurable.
 *
 * RESPONSE (LlmProvider normalized format):
 *   message:    'data:audio/<format>;base64,<data>' — same data-URL
 *               convention ClaudeAdapter/GeminiAdapter use for image_url/file
 *               blocks, and that WhisperAdapter's audio_url input expects —
 *               so a Kokoro response can be fed straight back in as the next
 *               turn's audio_url content block.
 *   toolCalls:  []
 *   stopReason: "end_turn"
 *   usage:      { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0,
 *                 cacheReadTokens: 0, total: 0, characterCount }
 *   latency:    number
 *
 *   Like transcription, speech synthesis has no token-based billing concept
 *   — Kokoro-FastAPI returns only raw audio bytes, no usage metadata — so all
 *   four token fields stay 0. `usage.characterCount` (length of the input
 *   text, the unit most TTS services actually bill by) is surfaced as a
 *   non-standard field (LlmProvider's output schema allows additional
 *   properties), same pattern as WhisperAdapter's audioDurationSeconds.
 */
module.exports = class KokoroAdapter {

  /**
   * @param {string} [serviceUrl] - Base URL of the Kokoro-FastAPI instance.
   */
  constructor(serviceUrl) {
    this.serviceUrl = serviceUrl
      || process.env.BLZ_AI_LLM_KOKORO_SERVICE_URL
      || 'http://kokoro-fastapi:8880';
  }

  get id()             { return 'Kokoro'; }
  get voice()          { return 'af_bella'; }
  get responseFormat() { return 'mp3'; }
  get card()           { return loadCard(path.join(__dirname, 'KokoroAdapter.card.yaml')); }

  /**
   * Synthesizes speech for the last user message's text.
   *
   * @param {string} apiKey  - Optional bearer token for a proxied/authenticated deployment.
   * @param {object} request - LlmProvider normalized request (OpenAI format).
   * @returns {Promise<object>} LlmProvider normalized response.
   */
  async send(apiKey, request) {
    const start = Date.now();

    const lastUserMessage = [...request.messages].reverse().find(m => m.role === 'user');
    if (!lastUserMessage) {
      throw new Error('Kokoro: No user message found in request.');
    }

    const text = typeof lastUserMessage.content === 'string'
      ? lastUserMessage.content
      : lastUserMessage.content
          ?.filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n') || '';

    if (!text.trim()) {
      throw new Error('Kokoro: User message content is empty.');
    }

    const payload = {
      model:           'kokoro',
      voice:           request.llm.model || this.voice,
      input:           text,
      response_format: this.responseFormat,
    };

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let response;
    try {
      response = await axios.post(`${this.serviceUrl}/v1/audio/speech`, payload, {
        headers,
        responseType: 'arraybuffer',
      });
    } catch (err) {
      if (err.response) {
        const body = Buffer.isBuffer(err.response.data)
          ? err.response.data.toString('utf8')
          : JSON.stringify(err.response.data);
        const httpError = new Error(`Kokoro: service returned ${err.response.status}: ${body}`);
        httpError.status = err.response.status;
        throw httpError;
      }
      throw err;
    }

    const base64Audio = Buffer.from(response.data).toString('base64');
    const mimeType     = response.headers['content-type'] || `audio/${this.responseFormat}`;

    return {
      message:    `data:${mimeType};base64,${base64Audio}`,
      toolCalls:  [],
      stopReason: "end_turn",
      usage: {
        // No token concept for speech synthesis — see class doc comment.
        inputTokens:      0,
        outputTokens:     0,
        cacheWriteTokens: 0,
        cacheReadTokens:  0,
        total:            0,
        characterCount:   text.length,
      },
      latency: Date.now() - start
    };
  }
};
