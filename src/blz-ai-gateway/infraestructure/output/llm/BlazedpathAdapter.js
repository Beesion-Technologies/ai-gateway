// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const path = require('path');
const { SelfHostedAdapter } = require('./base/SelfHostedAdapter');
const { loadCard } = require('../../../application/helper/CardLoader.js');

/**
 * BlazedpathAdapter — Self-hosted fine-tuned model for Blazedpath JSON generation.
 *
 * Served behind an OpenAI-compatible `/v1/chat/completions` endpoint.
 * Base URL: env var BLZ_AI_LLM_BLAZEDPATH_URL
 *   e.g. https://my-tunnel.ngrok-free.dev  (dev tunnel)
 * API key: env var BLZ_AI_LLM_BLAZEDPATH_API_KEY, referenced from the
 *   `aiCredentials` entry for agent id "Blazedpath" (e.g. apiKey: $BLZ_AI_LLM_BLAZEDPATH_API_KEY)
 *   and sent as `Authorization: Bearer <apiKey>`.
 *
 * USAGE:
 *   provider.register(new BlazedpathAdapter());
 *
 *   const result = await provider.send({
 *     llm: { id: 'Blazedpath', maxTokens: 1024, temperature: 0.1 },
 *     messages: [
 *       { role: 'system', content: 'You are a Blazedpath architecture expert...' },
 *       { role: 'user',   content: 'Generate a RdsTable for TblOrders' }
 *     ]
 *   }, apiKey);
 */
module.exports = class BlazedpathAdapter extends SelfHostedAdapter {
  constructor(serviceUrl) {
    super(serviceUrl || process.env.BLZ_AI_LLM_BLAZEDPATH_URL);
  }

  get id()    { return 'Blazedpath'; }
  get model() { return 'blazedpath'; }
  get card()  { return loadCard(path.join(__dirname, 'BlazedpathAdapter.card.yaml')); }

  // Required so ngrok's free-tier interstitial warning page doesn't get
  // served instead of the API response.
  get extraHeaders() { return { 'ngrok-skip-browser-warning': '1' }; }
};