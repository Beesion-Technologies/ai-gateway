#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const yaml = require('js-yaml');
const ai = require('./beesion-ai.js');

// Extra LLM adapters — everything beyond the "most common" providers
// (Claude, OpenAI, OpenAiAudio, Gemini, Blazedpath) that AiGatewayBuilder
// wires in by default. Each of these lives here rather than inside
// @beesionllc/ai-gateway and is added via the open/closed extension point
// AiGateway#llmRegisterAdapter() below — no core file needs to change to
// add, remove, or version one of these independently.
//
// CardLoader, SelfHostedAdapter, WhisperCompatibleAdapter and
// AiGateway#llmRegisterAdapter come from @beesionllc/ai-gateway.
const CohereAdapter = require('./llm-adapters/CohereAdapter.js');
const GroqAdapter = require('./llm-adapters/GroqAdapter.js');
const HuggingFaceAdapter = require('./llm-adapters/HuggingFaceAdapter.js');
const KokoroAdapter = require('./llm-adapters/KokoroAdapter.js');
const MistralAdapter = require('./llm-adapters/MistralAdapter.js');
const MoondreamAdapter = require('./llm-adapters/MoondreamAdapter.js');
const NllbAdapter = require('./llm-adapters/NllbAdapter.js');
const OpenRouterAdapter = require('./llm-adapters/OpenRouterAdapter.js');
const WhisperAdapter = require('./llm-adapters/WhisperAdapter.js');

/**
 * blz-ai-gateway — full AiGateway container.
 *
 * All configuration (telemetry, persistence, mcpServers, agentServers,
 * authentication, inbound transports, sessions) comes from a single mounted
 * gateway.config.yaml — never baked into the image (see config/ for an example).
 * $VAR placeholders inside that file are resolved from this container's own
 * env vars — GatewayFactory does this internally (Helpers.resolveEnvDeep), so this entrypoint doesn't
 * need to parse or build the config object itself, only load the YAML file
 * and hand it off as-is.
 *
 * Telemetry (OTel spans/metrics) is batched — without an explicit flush on
 * shutdown, the last batch (including the root span of any in-flight task)
 * is lost when the process exits. SIGTERM/SIGINT below
 * call aiGateway.close() before exiting so the final export goes out.
 */
async function main() {
  const configPath = process.env.AI_GATEWAY_CONFIG_PATH || '/config/gateway.config.yaml';

  if (!fs.existsSync(configPath)) {
    console.error(`[entrypoint] Config file not found: ${configPath} (mount it as a volume — set AI_GATEWAY_CONFIG_PATH to override the path)`);
    process.exit(1);
  }

  const config = yaml.load(fs.readFileSync(configPath, 'utf8'));
  const aiGateway = await (new ai.AiGatewayBuilder()).build({ config });

  // Each still needs a matching `aiCredentials.<id>` (or Tenant/Account key)
  // entry in gateway.config.yaml — even self-hosted/no-auth ones (Whisper,
  // Kokoro, Moondream, Nllb) — ApiKeyRepository throws before the adapter
  // ever runs if none exists.
  aiGateway.llmRegisterAdapter(new CohereAdapter());
  aiGateway.llmRegisterAdapter(new GroqAdapter());
  aiGateway.llmRegisterAdapter(new HuggingFaceAdapter());
  aiGateway.llmRegisterAdapter(new KokoroAdapter());
  aiGateway.llmRegisterAdapter(new MistralAdapter());
  aiGateway.llmRegisterAdapter(new MoondreamAdapter());
  aiGateway.llmRegisterAdapter(new NllbAdapter());
  aiGateway.llmRegisterAdapter(new OpenRouterAdapter());
  aiGateway.llmRegisterAdapter(new WhisperAdapter());

  console.log(`[entrypoint] blz-ai-gateway ready (config: ${configPath})`);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[entrypoint] Received ${signal}, flushing telemetry and shutting down`);
    setTimeout(() => process.exit(process.exitCode ?? 0), 90000).unref(); // over any step's own limit
    try {
      await aiGateway.close();
    } catch (err) {
      console.error('[entrypoint] Error during shutdown:', err.message);
    }
    process.exit(process.exitCode ?? 0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Last resort, for an error nobody handled: one request's failed promise must not end the calls of everybody
// else. After an exception the state is unknown: it ends, in order, and the orchestrator starts another one.
process.on('unhandledRejection', (err) => console.error('[entrypoint] Unhandled rejection:', err));
process.on('uncaughtException', (err) => {
  console.error('[entrypoint] Uncaught exception, shutting down:', err);
  process.exitCode = 1;
  if (!process.emit('SIGTERM')) process.exit(1);
});

main().catch(err => {
  console.error('[entrypoint] Fatal error:', err);
  process.exit(1);
});
