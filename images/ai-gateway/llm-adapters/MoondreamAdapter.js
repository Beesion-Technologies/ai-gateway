// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const path = require('path');
const { SelfHostedAdapter, CardLoader } = require('../beesion-ai.js');
const { loadCard } = CardLoader;

/**
 * MoondreamAdapter — Vision (image description) adapter for LlmProvider.
 *
 * Self-hosted moondream2 model served behind an OpenAI-compatible
 * `/v1/chat/completions` endpoint (jordanauks/moondream2-api or an
 * equivalent FastAPI wrapper — internal container port 8080).
 *
 * The wire format is already OpenAI chat-completions, including `image_url`
 * content blocks — the same convention ClaudeAdapter/GeminiAdapter already
 * use for image attachments — so this needs no custom request/response
 * mapping at all: SelfHostedAdapter forwards LlmProvider's `messages` array
 * (text + image_url blocks) as-is and parses `choices[0].message.content`
 * straight into `message`. Same relationship as BlazedpathAdapter.
 *
 * SERVICE URL:
 *   Constructor arg → env var BLZ_AI_LLM_MOONDREAM_SERVICE_URL → default
 *   'http://moondream2-service:8080' (the image's internal container port).
 *
 * AUTHENTICATION:
 *   None — the image has no built-in auth ("Authorization" header can be
 *   omitted). SelfHostedAdapter still forwards whatever `apiKey` it's given
 *   as Authorization: Bearer — harmless, the server ignores it — in case a
 *   future deployment proxies it behind something that does check one.
 *
 *   NOTE: Orchestrator.llmCall resolves apiKey via ApiKeyRepository.getApiKey()
 *   BEFORE the adapter ever runs, and that lookup throws if there is no
 *   `aiCredentials.Moondream` entry at all — even a no-auth self-hosted
 *   service needs a placeholder entry (e.g. `aiCredentials.Moondream:
 *   "not-needed"`) for calls made through the real `llm.call` RPC path.
 *   (This applies to WhisperAdapter/KokoroAdapter too — the "omit the
 *   credential" note on those only holds for direct in-process
 *   `llmProvider.send()` calls that bypass Orchestrator, e.g. tests.)
 *
 * USAGE:
 *   provider.register(new MoondreamAdapter());
 *
 *   const result = await provider.send({
 *     llm: { id: 'Moondream', maxTokens: 512 },
 *     messages: [
 *       { role: 'user', content: [
 *         { type: 'text', text: 'Describe esta imagen detalladamente. Si es un diagrama UML o una interfaz, detalla sus componentes y relaciones.' },
 *         { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } }
 *       ]}
 *     ]
 *   }, apiKey);
 */
module.exports = class MoondreamAdapter extends SelfHostedAdapter {
  constructor(serviceUrl) {
    super(serviceUrl
      || process.env.BLZ_AI_LLM_MOONDREAM_SERVICE_URL
      || 'http://moondream2-service:8080');
  }

  get id()    { return 'Moondream'; }
  get model() { return 'moondream2'; }
  get card()  { return loadCard(path.join(__dirname, 'MoondreamAdapter.card.yaml')); }
};
