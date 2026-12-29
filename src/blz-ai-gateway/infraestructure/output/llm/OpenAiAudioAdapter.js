// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const path = require('path');
const { WhisperCompatibleAdapter } = require('./base/WhisperCompatibleAdapter.js');
const { loadCard } = require('../../../application/helper/CardLoader.js');

/**
 * OpenAiAudioAdapter — Speech-to-text adapter for LlmProvider, backed by
 * OpenAI's real cloud transcription API (`https://api.openai.com/v1/audio/transcriptions`)
 * instead of a self-hosted faster-whisper-server.
 *
 * Registered with id "OpenAiAudio" — deliberately separate from both
 * `WhisperAdapter` (id "Whisper", self-hosted, cluster-local, no real auth —
 * lives outside this package, see WhisperCompatibleAdapter below) and
 * `OpenAIAdapter` (id "OpenAI", chat completions only — its `send()` is
 * hardcoded to `chat.completions.create()`, no audio branch). Splitting
 * transcription into its own id keeps LlmProvider's per-adapter
 * CircuitBreaker/RateLimiter isolated: a spike of transcription failures
 * must not trip the circuit for regular OpenAI chat calls, or vice versa.
 *
 * Protocol-identical to WhisperAdapter (same multipart POST to
 * `{serviceUrl}/v1/audio/transcriptions`, same `audio_url`/`file` input
 * content-block contract, same Authorization: Bearer forwarding) — OpenAI's
 * real endpoint speaks the exact same shape faster-whisper-server mirrors, so
 * both extend the shared `WhisperCompatibleAdapter` base
 * (`infraestructure/output/llm/base/WhisperCompatibleAdapter.js`, also
 * exported from the package root so adapters packaged outside this repo can
 * extend it too) and this only overrides id/model/default serviceUrl.
 *
 * SERVICE URL:
 *   Constructor arg → env var BLZ_AI_LLM_OPENAI_AUDIO_SERVICE_URL → default
 *   'https://api.openai.com'.
 *
 * AUTHENTICATION:
 *   Required — unlike WhisperAdapter's self-hosted target, OpenAI's API
 *   rejects requests without a valid key. The `apiKey` passed into `send()`
 *   must be a real OpenAI key (resolved via `aiCredentials.OpenAiAudio`, or
 *   a Tenant/Account key for adapter id "OpenAiAudio" in `tenant` mode) —
 *   forwarded as `Authorization: Bearer <apiKey>`, same as WhisperAdapter.
 *
 * USAGE:
 *   provider.register(new OpenAiAudioAdapter());
 *
 *   const result = await provider.send({
 *     llm: { id: 'OpenAiAudio' },
 *     messages: [
 *       { role: 'user', content: [
 *         { type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,...' } }
 *       ] }
 *     ]
 *   }, apiKey);
 */
module.exports = class OpenAiAudioAdapter extends WhisperCompatibleAdapter {
  constructor(serviceUrl) {
    super(serviceUrl
      || process.env.BLZ_AI_LLM_OPENAI_AUDIO_SERVICE_URL
      || 'https://api.openai.com');
  }

  get id()    { return 'OpenAiAudio'; }
  get model() { return 'whisper-1'; }
  get card()  { return loadCard(path.join(__dirname, 'OpenAiAudioAdapter.card.yaml')); }
};
