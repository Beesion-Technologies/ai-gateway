// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const https = require('https');
const http  = require('http');
const path  = require('path');
const { CardLoader } = require('../beesion-ai.js');
const { loadCard } = CardLoader;

/**
 * NllbAdapter — Translation adapter for LlmProvider.
 *
 * Registered with id "NLLB". Calls the self-hosted NLLB-200 translation service.
 *
 * USAGE:
 *   provider.register(new NllbAdapter());
 *
 *   const result = await provider.send({
 *     llm: {
 *       id:    "NLLB",
 *       model: "es>en"    // "source>target" — any pair from SUPPORTED_LANGS
 *     },
 *     messages: [
 *       { role: "user", content: "Hola, ¿cómo estás?" }
 *     ]
 *   }, "");   // apiKey not used for local service
 *
 * RESPONSE (LlmProvider normalized format):
 *   message:    "Hello, how are you?"
 *   toolCalls:  []
 *   stopReason: "end_turn"
 *   usage:      { inputTokens, outputTokens, total }
 *   latency:    number
 *
 * REQUEST TRANSLATION:
 *   The NLLB service receives a simplified payload extracted from the
 *   OpenAI-format request:
 *     { model, text }
 *   where:
 *     model — language pair from llm.model  e.g. "es>en"
 *     text  — content of the last user message in messages[]
 *
 * SUPPORTED LANGUAGES (model field):
 *   en, es, es-co, es-ar, pt, pt-br, fr, de, it, zh, ja, ko, ar
 *   Format: "src>tgt"  e.g.  "pt-br>en"  |  "en>es"  |  "es-co>pt-br"
 */
module.exports = class NllbAdapter {

  /**
   * @param {string} serviceUrl - Base URL of the translation service.
   *                              Default: process.env.NLLB_SERVICE_URL or http://nllb-service:8001
   */
  constructor(serviceUrl) {
    this.serviceUrl = serviceUrl
      || process.env.NLLB_SERVICE_URL
      || 'http://nllb-service:8001';
  }

  get id() {
    return 'NLLB';
  }

  get card() {
    return loadCard(path.join(__dirname, 'NllbAdapter.card.yaml'));
  }

  /**
   * Translates the last user message in the conversation.
   *
   * Extracts the text to translate and language pair from the OpenAI-format
   * request, forwards them to the NLLB service, and returns a normalized response.
   *
   * @param {string} _apiKey  - Not used (local service has no auth). Kept for interface compatibility.
   * @param {object} request  - LlmProvider normalized request (OpenAI format).
   * @returns {Promise<object>} LlmProvider normalized response.
   */
  async send(_apiKey, request) {
    const start = Date.now();

    // Extract the text to translate from the last user message
    const lastUserMessage = [...request.messages]
      .reverse()
      .find(m => m.role === 'user');

    if (!lastUserMessage) {
      throw new Error('NLLB: No user message found in request.');
    }

    const text = typeof lastUserMessage.content === 'string'
      ? lastUserMessage.content
      : lastUserMessage.content
          ?.filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n') || '';

    if (!text.trim()) {
      throw new Error('NLLB: User message content is empty.');
    }

    // Build the simplified payload for the NLLB service
    const payload = {
      model: request.llm.model,   // language pair e.g. "es>en"
      text
    };

    const url      = `${this.serviceUrl}/v1/translate`;
    const body     = JSON.stringify(payload);
    const response = await this._post(url, body);

    // Normalize NLLB service response to LlmProvider output contract
    return {
      message:    response.translation ?? response.message ?? null,
      toolCalls:  [],
      stopReason: "end_turn",
      usage: {
        inputTokens:  response.usage?.inputTokens  || 0,
        outputTokens: response.usage?.outputTokens || 0,
        // NLLB has no cache token concept — kept at 0 only for shape parity
        // across providers (see OpenAIAdapter).
        cacheWriteTokens: 0,
        cacheReadTokens:  0,
        total:        response.usage?.total        || 0
      },
      latency: Date.now() - start
    };
  }

  // ── HTTP helper ──────────────────────────────────────────────────────────────

  _post(url, body) {
    return new Promise((resolve, reject) => {
      const parsed  = new URL(url);
      const lib     = parsed.protocol === 'https:' ? https : http;
      const options = {
        hostname: parsed.hostname,
        port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path:     parsed.pathname + parsed.search,
        method:   'POST',
        headers:  {
          'Content-Type':   'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      };

      const req = lib.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(data));
            } catch (e) {
              reject(new Error(`NLLB: Failed to parse response: ${data}`));
            }
          } else {
            reject(new Error(`NLLB: Service returned ${res.statusCode}: ${data}`));
          }
        });
      });

      req.on('error', (e) => reject(new Error(`NLLB: Connection failed: ${e.message}`)));
      req.write(body);
      req.end();
    });
  }
};