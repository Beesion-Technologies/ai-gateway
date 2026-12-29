// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const path = require('path');
const { WhisperCompatibleAdapter, CardLoader } = require('../beesion-ai.js');
const { loadCard } = CardLoader;

/**
 * WhisperAdapter — Speech-to-text adapter for LlmProvider.
 *
 * Calls a self-hosted `faster-whisper-server` instance (OpenAI Audio API
 * compatible: https://github.com/fedirz/faster-whisper-server) over
 * `POST /v1/audio/transcriptions` (multipart/form-data). Protocol handling
 * lives in the shared `WhisperCompatibleAdapter` base (`@beesionllc/ai-gateway`)
 * — this class only supplies id/model/serviceUrl/card. The core package's
 * `OpenAiAudioAdapter` (OpenAI's real cloud transcription API) extends the
 * same base.
 *
 * Registered with id "Whisper".
 *
 * SERVICE URL:
 *   Constructor arg → env var BLZ_AI_LLM_WHISPER_SERVICE_URL → default
 *   'http://faster-whisper-server:8000'
 *
 * AUTHENTICATION:
 *   faster-whisper-server has no built-in auth — most deployments put it
 *   behind a reverse proxy/gateway that requires an API key. The `apiKey`
 *   passed into `send()` (resolved by ApiKeyRepository from the
 *   `aiCredentials` entry for adapter id "Whisper") is forwarded, when
 *   present, as `Authorization: Bearer <apiKey>`. Deployments that don't
 *   require auth can simply omit the `aiCredentials.Whisper` entry.
 *
 * USAGE:
 *   aiGateway.llmRegisterAdapter(new WhisperAdapter());
 */
module.exports = class WhisperAdapter extends WhisperCompatibleAdapter {

  /**
   * @param {string} [serviceUrl] - Base URL of the faster-whisper-server instance.
   */
  constructor(serviceUrl) {
    super(serviceUrl
      || process.env.BLZ_AI_LLM_WHISPER_SERVICE_URL
      || 'http://faster-whisper-server:8000');
  }

  get id()    { return 'Whisper'; }
  get model() { return 'Systran/faster-whisper-small'; }
  get card()  { return loadCard(path.join(__dirname, 'WhisperAdapter.card.yaml')); }
};
