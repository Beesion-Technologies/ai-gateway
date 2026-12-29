// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Every export below is a getter that requires its module on first access: a process that
// only calls e.g. startEmbeddedMcpServer never loads the LLM SDKs (openai, @anthropic-ai/sdk,
// @google/generative-ai), mongodb/ioredis repositories or the other gateway transports.

// ─── Singletons ───────────────────────────────────────────────────────────────

let aiGateway = null;
const getAiGateway = async function () {
    if (!aiGateway) {
        const AiGatewayBuilder = require('./blz-ai-gateway/infraestructure/build/AiGatewayBuilder.js');
        aiGateway = await (new AiGatewayBuilder()).build();
    }
    return aiGateway;
};

let mcpRestServer = null;
const getMcpRestServer = async function () {
    if (!mcpRestServer) {
        const McpRestServerBuilder = require('./blz-mcp-restserver/infraestructure/build/McpRestServerBuilder.js');
        mcpRestServer = new McpRestServerBuilder().build();
    }
    return mcpRestServer;
};

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {

    /** @type {typeof import('./blz-mcp-restserver/infraestructure/build/McpRestServerBuilder')} */
    get McpRestServerBuilder() { return require('./blz-mcp-restserver/infraestructure/build/McpRestServerBuilder.js') },
    /** @type {typeof import('./blz-agent-server/infraestructure/build/AgentServerBuilder')} */
    get AgentServerBuilder() { return require('./blz-agent-server/infraestructure/build/AgentServerBuilder.js') },
    /**
     * Runtime of the no-code "blz-ai-client" extension (one async function per
     * AiClient .ExtFunction.json); formerly reached through @blazedpath/commons' run-helper.
     * @type {typeof import('./blz-ai-client-runtime/index')}
     */
    get BlzAiClient() { return require('./blz-ai-client-runtime/index.js') },
    /** @type {typeof import('./blz-mcp-embedded/index').startEmbeddedMcpServer} */
    get startEmbeddedMcpServer() { return require('./blz-mcp-embedded/index.js').startEmbeddedMcpServer },
    /** @type {typeof import('./blz-mcp-embedded/index').loadEmbeddedMcpConfig} */
    get loadEmbeddedMcpConfig() { return require('./blz-mcp-embedded/index.js').loadEmbeddedMcpConfig },
    /** @type {typeof import('./blz-mcp-embedded/index').buildSwaggerFromFunctions} */
    get buildSwaggerFromFunctions() { return require('./blz-mcp-embedded/index.js').buildSwaggerFromFunctions },

    //AgentServer
    /** @type {typeof import('./blz-agent-server/infraestructure/output/repository/StateMongoRepository')} */
    get StateMongoRepository() { return require('./blz-agent-server/infraestructure/output/repository/StateMongoRepository.js') },
    /** @type {typeof import('./blz-agent-server/infraestructure/output/repository/StateRedisRepository')} */
    get StateRedisRepository() { return require('./blz-agent-server/infraestructure/output/repository/StateRedisRepository.js') },
    /** @type {typeof import('./blz-agent-server/application/port/IStateRepository')} */
    get IStateRepository() { return require('./blz-agent-server/application/port/IStateRepository.js') },
    /** @type {typeof import('./blz-agent-server/application/StateService')} */
    get StateService() { return require('./blz-agent-server/application/StateService.js') },

    // Application
    /** @type {typeof import('./blz-ai-gateway/application/core/AgentGateway')} */
    get AgentGateway() { return require('./blz-ai-gateway/application/core/AgentGateway.js') },
    /** @type {typeof import('./blz-ai-gateway/application/facade/AiGateway')} */
    get AiGateway() { return require('./blz-ai-gateway/application/facade/AiGateway') },
    /** @type {typeof import('./blz-ai-gateway/application/facade/AiExecutionService')} */
    get AiExecutionService() { return require('./blz-ai-gateway/application/facade/AiExecutionService.js') },
    /** @type {typeof import('./blz-ai-gateway/application/core/AuthorizationService')} */
    get AuthorizationService() { return require('./blz-ai-gateway/application/core/AuthorizationService.js') },
    /** @type {typeof import('./blz-ai-gateway/application/core/ConnectionService')} */
    get ConnectionService() { return require('./blz-ai-gateway/application/core/ConnectionService.js') },
    /** @type {typeof import('./blz-ai-gateway/application/core/LlmProvider')} */
    get LlmProvider() { return require('./blz-ai-gateway/application/core/LlmProvider.js') },
    /** @type {typeof import('./blz-ai-gateway/application/core/McpGateway')} */
    get McpGateway() { return require('./blz-ai-gateway/application/core/McpGateway') },
    /** @type {typeof import('./blz-ai-gateway/application/core/Orchestrator')} */
    get Orchestrator() { return require('./blz-ai-gateway/application/core/Orchestrator.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/authentication/AuthResolver')} */
    get AuthResolver() { return require('./blz-ai-gateway/infraestructure/input/authentication/AuthResolver.js') },
    /** @type {typeof import('./blz-ai-gateway/application/helper/MessageParser')} */
    get MessageParser() { return require('./blz-ai-gateway/application/helper/MessageParser') },
    /** @type {typeof import('./blz-ai-gateway/application/helper/OverrideTools')} */
    get OverrideTools() { return require('./blz-ai-gateway/application/helper/OverrideTools') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/AgentPipeline')} */
    get AgentPipeline() { return require('./blz-ai-gateway/application/pipeline/AgentPipeline') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/PipelineContext')} */
    get PipelineContext() { return require('./blz-ai-gateway/application/pipeline/PipelineContext') },

    // Security Handlers
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/handlers/ApprovalGateHandler')} */
    get ApprovalGateHandler() { return require('./blz-ai-gateway/application/pipeline/handlers/ApprovalGateHandler') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/handlers/EvaluatorHandler')} */
    get EvaluatorHandler() { return require('./blz-ai-gateway/application/pipeline/handlers/EvaluatorHandler') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/handlers/SanitizerHandler')} */
    get SanitizerHandler() { return require('./blz-ai-gateway/application/pipeline/handlers/SanitizerHandler') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/handlers/ToxicityHandler')} */
    get ToxicityHandler() { return require('./blz-ai-gateway/application/pipeline/handlers/ToxicityHandler') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/security/AgentGuard')} */
    get AgentGuard() { return require('./blz-ai-gateway/application/pipeline/security/AgentGuard') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/security/PromptSanitizer')} */
    get PromptSanitizer() { return require('./blz-ai-gateway/application/pipeline/security/PromptSanitizer') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/security/ResponseEvaluator')} */
    get ResponseEvaluator() { return require('./blz-ai-gateway/application/pipeline/security/ResponseEvaluator') },
    /** @type {typeof import('./blz-ai-gateway/application/pipeline/security/ToxicityDetector')} */
    get ToxicityDetector() { return require('./blz-ai-gateway/application/pipeline/security/ToxicityDetector') },

    // Builders & Infrastructure
    /** @type {typeof import('./blz-ai-gateway/infraestructure/build/AgentGatewayBuilder')} */
    get AgentGatewayBuilder() { return require('./blz-ai-gateway/infraestructure/build/AgentGatewayBuilder.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/build/AiGatewayBuilder')} */
    get AiGatewayBuilder() { return require('./blz-ai-gateway/infraestructure/build/AiGatewayBuilder.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/build/AuthorizationServiceBuilder')} */
    get AuthorizationServiceBuilder() { return require('./blz-ai-gateway/infraestructure/build/AuthorizationServiceBuilder.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/build/GatewayFactory')} */
    get GatewayFactory() { return require('./blz-ai-gateway/infraestructure/build/GatewayFactory.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/build/McpGatewayBuilder')} */
    get McpGatewayBuilder() { return require('./blz-ai-gateway/infraestructure/build/McpGatewayBuilder.js') },
    /** @type {typeof import('./blz-ai-gateway-client/infraestructure/build/GatewayClientBuilder')} */
    get GatewayClientBuilder() { return require('./blz-ai-gateway-client/infraestructure/build/GatewayClientBuilder.js') },

    // Input Adapters
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/agentGateway/AgentGatewayHttpAdapter')} */
    get AgentGatewayHttpAdapter() { return require('./blz-ai-gateway/infraestructure/input/agentGateway/AgentGatewayHttpAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerDispatcher')} */
    get AgentServerDispatcher() { return require('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerDispatcher.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerHttpAdapter')} */
    get AgentServerHttpAdapter() { return require('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerHttpAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerStdioAdapter')} */
    get AgentServerStdioAdapter() { return require('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerStdioAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerWebSocketAdapter')} */
    get AgentServerWebSocketAdapter() { return require('./blz-ai-gateway/infraestructure/input/agentServer/AgentServerWebSocketAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/aiGateway/AiGatewayHttpAdapter')} */
    get AiGatewayHttpAdapter() { return require('./blz-ai-gateway/infraestructure/input/aiGateway/AiGatewayHttpAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/mcpGateway/McpGatewayHttpAdapter')} */
    get McpGatewayHttpAdapter() { return require('./blz-ai-gateway/infraestructure/input/mcpGateway/McpGatewayHttpAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/mcpServer/McpServerHttpAdapter')} */
    get McpServerHttpAdapter() { return require('./blz-ai-gateway/infraestructure/input/mcpServer/McpServerHttpAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/mcpServer/McpServerStdioAdapter')} */
    get McpServerStdioAdapter() { return require('./blz-ai-gateway/infraestructure/input/mcpServer/McpServerStdioAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/mcpServer/McpServerWebSocketAdapter')} */
    get McpServerWebSocketAdapter() { return require('./blz-ai-gateway/infraestructure/input/mcpServer/McpServerWebSocketAdapter.js') },

    // Output Adapters
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/agentClient/AgentHttpClient')} */
    get AgentHttpClient() { return require('./blz-ai-gateway/infraestructure/output/agentClient/AgentHttpClient.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/agentClient/AgentStdioClient')} */
    get AgentStdioClient() { return require('./blz-ai-gateway/infraestructure/output/agentClient/AgentStdioClient.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/agentClient/AgentWebSocketClient')} */
    get AgentWebSocketClient() { return require('./blz-ai-gateway/infraestructure/output/agentClient/AgentWebSocketClient.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/agentGateway/AgentGatewayHttpClient')} */
    get AgentGatewayHttpClient() { return require('./blz-ai-gateway/infraestructure/output/agentGateway/AgentGatewayHttpClient.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/aiGateway/AiGatewayClientHttp')} */
    get AiGatewayClientHttp() { return require('./blz-ai-gateway/infraestructure/output/aiGateway/AiGatewayClientHttp.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/mcpClient/McpHttpClient')} */
    get McpHttpClient() { return require('./blz-ai-gateway/infraestructure/output/mcpClient/McpHttpClient.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/mcpClient/McpStdioClient')} */
    get McpStdioClient() { return require('./blz-ai-gateway/infraestructure/output/mcpClient/McpStdioClient.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/mcpClient/McpWebSocketClient')} */
    get McpWebSocketClient() { return require('./blz-ai-gateway/infraestructure/output/mcpClient/McpWebSocketClient.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/mcpGateway/McpGatewayHttpClient')} */
    get McpGatewayHttpClient() { return require('./blz-ai-gateway/infraestructure/output/mcpGateway/McpGatewayHttpClient.js') },

    // Auth & LLM
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/authorization/CompositeAuthorizationAdapter')} */
    get CompositeAuthorizationAdapter() { return require('./blz-ai-gateway/infraestructure/input/authorization/CompositeAuthorizationAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/authorization/JwtOidcAuthorizationAdapter')} */
    get JwtOidcAuthorizationAdapter() { return require('./blz-ai-gateway/infraestructure/input/authorization/JwtOidcAuthorizationAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/authorization/OpaAuthorizationAdapter')} */
    get OpaAuthorizationAdapter() { return require('./blz-ai-gateway/infraestructure/input/authorization/OpaAuthorizationAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/input/authorization/YamlRbacAuthorizationAdapter')} */
    get YamlRbacAuthorizationAdapter() { return require('./blz-ai-gateway/infraestructure/input/authorization/YamlRbacAuthorizationAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/ClaudeAdapter')} */
    get ClaudeAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/ClaudeAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/GeminiAdapter')} */
    get GeminiAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/GeminiAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/OpenAIAdapter')} */
    get OpenAIAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/OpenAIAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/OpenAiAudioAdapter')} */
    get OpenAiAudioAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/OpenAiAudioAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/AzureOpenAiAdapter')} */
    get AzureOpenAiAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/AzureOpenAiAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/ElevenLabsAdapter')} */
    get ElevenLabsAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/ElevenLabsAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/BlazedpathAdapter')} */
    get BlazedpathAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/BlazedpathAdapter.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/base/SelfHostedAdapter').SelfHostedAdapter} */
    get SelfHostedAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/base/SelfHostedAdapter.js').SelfHostedAdapter },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/llm/base/WhisperCompatibleAdapter').WhisperCompatibleAdapter} */
    get WhisperCompatibleAdapter() { return require('./blz-ai-gateway/infraestructure/output/llm/base/WhisperCompatibleAdapter.js').WhisperCompatibleAdapter },
    /** @type {typeof import('./blz-ai-gateway/application/helper/CardLoader')} */
    get CardLoader() { return require('./blz-ai-gateway/application/helper/CardLoader.js') },

    // Telemetry & Events
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/events/GatewayEventBus')} */
    get GatewayEventBus() { return require('./blz-ai-gateway/infraestructure/output/events/GatewayEventBus.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/telemetry/NoopTelemetryAdapter')} */
    get NoopTelemetryAdapter() { return require('./blz-ai-gateway/infraestructure/output/telemetry/NoopTelemetryAdapter.js') },
    //OtelTelemetryAdapter,

    // Repositories
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/apikey/ApiKeyRepository')} */
    get ApiKeyRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/apikey/ApiKeyRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/approval/MemoryApprovalRepository')} */
    get MemoryApprovalRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/approval/MemoryApprovalRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/approval/RedisApprovalRepository')} */
    get RedisApprovalRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/approval/RedisApprovalRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/authorization/AuthorizationRepository')} */
    get AuthorizationRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/authorization/AuthorizationRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/conversation/MemoryConversationRepository')} */
    get MemoryConversationRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/conversation/MemoryConversationRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/conversation/MongoDbConversationRepository')} */
    get MongoDbConversationRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/conversation/MongoDbConversationRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/exchange/MemoryExchangeRepository')} */
    get MemoryExchangeRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/exchange/MemoryExchangeRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/exchange/MongoDbExchangeRepository')} */
    get MongoDbExchangeRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/exchange/MongoDbExchangeRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/exchangeTrace/MemoryExchangeTraceRepository')} */
    get MemoryExchangeTraceRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/exchangeTrace/MemoryExchangeTraceRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/exchangeTrace/MongoDbExchangeTraceRepository')} */
    get MongoDbExchangeTraceRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/exchangeTrace/MongoDbExchangeTraceRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/document/MemoryDocumentRepository')} */
    get MemoryDocumentRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/document/MemoryDocumentRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/document/MongoDbDocumentRepository')} */
    get MongoDbDocumentRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/document/MongoDbDocumentRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/mcp/McpRepository')} */
    get McpRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/mcp/McpRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/session/MemorySessionRepository')} */
    get MemorySessionRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/session/MemorySessionRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/session/RedisSessionRepository')} */
    get RedisSessionRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/session/RedisSessionRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/trace/MemoryTraceRepository')} */
    get MemoryTraceRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/trace/MemoryTraceRepository.js') },
    /** @type {typeof import('./blz-ai-gateway/infraestructure/output/repository/trace/RedisTraceRepository')} */
    get RedisTraceRepository() { return require('./blz-ai-gateway/infraestructure/output/repository/trace/RedisTraceRepository.js') },

    // Singletons
    getAiGateway,
    getMcpRestServer,

    // ─── Init ─────────────────────────────────────────────────────────────────

    /**
     * Initializes the AiGateway singleton with persistent storage.
     * Call this once at startup when using MCP or A2A connections
     * without an embedded AgentServer.
     *
     * @param {object} mongoDbConnection - Active MongoDB connection (connections, agents, conversations, authorization).
     * @param {object} redisConnection   - Active Redis connection (traces, approvals).
     * @returns {Promise<void>}
     */
    a2aInitialize: async function (mongoDbConnection, redisConnection) {
        const gateway = await getAiGateway();
        gateway.setPersistConnections({ mongoDbConnection, redisConnection });
    },

    /**
     * Initializes the AiGateway singleton with persistent storage and an embedded AgentServer.
     * Builds an AgentServer (Case A orchestration loop) and registers it as a direct A2A connection.
     * Call this once at startup when the process hosts its own agent.
     *
     * @param {object} mongoDbConnection - Active MongoDB connection (connections, agents, conversations, authorization).
     * @param {object} redisConnection   - Active Redis connection (traces, approvals, task state).
     * @param {object} aiCredentials     - API keys for the LLM adapters (e.g. { Claude: 'sk-...' }).
     * @returns {Promise<void>}
     */
    a2aAgentInitialize: async function (mongoDbConnection, redisConnection, aiCredentials) {
        const gateway = await getAiGateway();
        gateway.setPersistConnections({ mongoDbConnection, redisConnection });
        const AgentServerBuilder = require('./blz-agent-server/infraestructure/build/AgentServerBuilder.js');
        const agentServer = new AgentServerBuilder().build({ aiServer: gateway, aiCredentials });
        agentServer.setPersistConnections({ mongoDbConnection, redisConnection });
        await gateway.a2aAddConnection({ name: 'AgentServer', transport: 'direct', agentServer });
    },

    // ─── MCP: connections ─────────────────────────────────────────────────────

    /**
     * Adds a new MCP connection and registers its capabilities (tools, resources, prompts).
     *
     * @param {object}   connection
     * @param {string}   connection.name        - Unique connection name.
     * @param {string}   connection.adapter     - Adapter type. e.g. 'http', 'websocket', 'stdio'
     * @param {string[]} connection.implements  - Capabilities to register. e.g. ['tools', 'resources']
     * @param {string}   [connection.prefix]    - Optional name prefix to avoid collisions across connections.
     * @param {object}   [connection.npmrc]     - npm config entries for private registry auth (stdio only).
     *                                           e.g. { '@scope:registry': 'https://...', '//host/:_auth': 'base64' }
     * @param {string}   [connection.cwd]       - Working directory for the child process (stdio only).
     * @returns {Promise<void>}
     */
    mcpAddConnection: async function (connection) {
        const gateway = await getAiGateway();
        return gateway.mcpAddConnection(connection);
    },

    /**
     * Returns a registered MCP connection config by name.
     *
     * @param {string} name - Connection name.
     * @returns {Promise<object|null>}
     */
    mcpGetConnection: async function (name) {
        const gateway = await getAiGateway();
        return gateway.mcpGetConnection(name);
    },

    /**
     * Updates an existing MCP connection and re-registers its capabilities.
     * Only provided fields are overwritten — other fields are preserved.
     *
     * @param {object} connection
     * @param {string} connection.name - Must match an existing connection.
     * @returns {Promise<void>}
     */
    mcpUpdateConnection: async function (connection) {
        const gateway = await getAiGateway();
        return gateway.mcpUpdateConnection(connection);
    },

    /**
     * Re-fetches and re-registers all capabilities for an existing connection
     * without modifying the connection config itself.
     * Useful to sync the repository after the remote server's capability list changes.
     *
     * @param {string} connectionName - Name of the connection to refresh.
     * @returns {Promise<void>}
     */
    mcpRefreshConnection: async function (connectionName) {
        const gateway = await getAiGateway();
        return gateway.mcpRefreshConnection(connectionName);
    },

    /**
     * Removes an MCP connection from the registry and client cache.
     *
     * @param {string} connectionName - Connection name to remove.
     * @returns {Promise<void>}
     */
    mcpRemoveConnection: async function (connectionName) {
        const gateway = await getAiGateway();
        return gateway.mcpRemoveConnection(connectionName);
    },

    /**
     * Returns the names of all registered MCP connections.
     *
     * @returns {Promise<string[]>}
     */
    mcpListConnectionNames: async function () {
        const gateway = await getAiGateway();
        return gateway.mcpListConnectionNames();
    },

    /**
     * Returns the names of all registered MCP adapter types.
     *
     * @returns {string[]}
     */
    mcpListAdapterNames: async function () {
        const gateway = await getAiGateway();
        return gateway.mcpListAdapterNames();
    },
    // ─── MCP: tools ───────────────────────────────────────────────────────────

    /**
     * Lists MCP tools from McpRepository with cursor-based pagination.
     * Tools from unhealthy services are excluded.
     *
     * @param {string} connectionName       - Required. Filter by connection name.
     * @param {object} [opts]
     * @param {string} [opts.cursor]        - Pagination cursor.
     * @returns {Promise<{ tools: object[], nextCursor?: string }>}
     */
    mcpListTools: async function (connectionName, opts) {
        const gateway = await getAiGateway();
        return gateway.mcpListTools(connectionName, opts);
    },

    /**
     * Returns a single tool schema by name from McpRepository.
     *
     * @param {string} toolName - Tool name (with prefix if applicable).
     * @returns {Promise<object|null>}
     */
    mcpGetTool: async function (toolName) {
        const gateway = await getAiGateway();
        return gateway.mcpGetTool(toolName);
    },

    /**
     * Persists a tool document into McpRepository, stamping it with the current timestamp.
     * Use this to manually upsert or patch a tool outside of the automatic registration flow —
     * for example, to apply description overrides, update annotations, or disable a tool.
     *
     * @param {object} tool      - Tool document to save. Must include `name`.
     * @returns {Promise<object>} Saved tool document.
     */
    mcpSaveTool: async function (tool) {
        const gateway = await getAiGateway();
        return gateway.mcpSaveTool(tool);
    },

    /**
     * Executes a tool call. Resolves the owning connection from McpRepository
     * via the tool's connection annotation and routes to the correct MCP client.
     * Input is validated against the tool's inputSchema before execution.
     *
     * @param {string} toolName  - Tool name (with prefix if applicable).
     * @param {object} [args={}]
     * @returns {Promise<{ content: Array<{ type: string, text: string }>, isError: boolean }>}
     */
    mcpCallTool: async function (toolName, args) {
        const gateway = await getAiGateway();
        return gateway.mcpCallTool(toolName, args);
    },

    // ─── MCP: resources ───────────────────────────────────────────────────────

    /**
     * Lists MCP resources from McpRepository with cursor-based pagination.
     *
     * @param {string} connectionName - Required. Filter by connection name.
     * @param {object} [opts]
     * @param {string} [opts.cursor]  - Pagination cursor.
     * @returns {Promise<{ resources: object[], nextCursor?: string }>}
     */
    mcpListResources: async function (connectionName, opts) {
        const gateway = await getAiGateway();
        return gateway.mcpListResources(connectionName, opts);
    },

    /**
     * Reads a resource by URI. Proxied to the connection that owns it.
     *
     * @param {string} uri - Resource URI.
     * @returns {Promise<{ contents: Array<{ uri, mimeType, text }> }>}
     */
    mcpReadResource: async function (uri) {
        const gateway = await getAiGateway();
        return gateway.mcpReadResource(uri);
    },

    /**
     * Persists a resource document into McpRepository, stamping it with the current timestamp.
     * Use this to manually upsert or patch a resource outside of the automatic registration flow —
     * for example, to update annotations, override metadata, or disable a resource.
     *
     * @param {object} resource  - Resource document to save. Must include `uri`.
     * @returns {Promise<object>} Saved resource document.
     */
    mcpSaveResource: async function (resource) {
        const gateway = await getAiGateway();
        return gateway.mcpSaveResource(resource);
    },

    // ─── MCP: prompts ─────────────────────────────────────────────────────────

    /**
     * Lists MCP prompts from McpRepository with cursor-based pagination.
     *
     * @param {string} connectionName - Required. Filter by connection name.
     * @param {object} [opts]
     * @param {string} [opts.cursor]  - Pagination cursor.
     * @returns {Promise<{ prompts: object[], nextCursor?: string }>}
     */
    mcpListPrompts: async function (connectionName, opts) {
        const gateway = await getAiGateway();
        return gateway.mcpListPrompts(connectionName, opts);
    },

    /**
     * Returns a rendered MCP prompt by name with the given arguments.
     *
     * @param {string} promptName - Prompt name.
     * @param {object} [args={}]  - Arguments to inject into the prompt template.
     * @returns {Promise<{ description?: string, messages: object[] }>}
     */
    mcpGetPrompt: async function (promptName, args) {
        const gateway = await getAiGateway();
        return gateway.mcpGetPrompt(promptName, args);
    },

    /**
     * Persists a prompt document into McpRepository, stamping it with the current timestamp.
     * Use this to manually upsert or patch a prompt outside of the automatic registration flow —
     * for example, to update the description, override argument definitions, or disable a prompt.
     *
     * @param {object} prompt    - Prompt document to save. Must include `name`.
     * @returns {Promise<object>} Saved prompt document.
     */
    mcpSavePrompt: async function (prompt) {
        const gateway = await getAiGateway();
        return gateway.mcpSavePrompt(prompt);
    },

    // ─── MCP: search ──────────────────────────────────────────────────────────

    /**
     * Offset-based search over registered MCP tools.
     *
     * @param {object}   [opts]
     * @param {string}   [opts.connection]  - Exact match on connection name.
     * @param {string}   [opts.name]        - Partial, case-insensitive match on tool name.
     * @param {string}   [opts.description] - Partial, case-insensitive match on description.
     * @param {string[]} [opts.tags]        - Filter by tags.
     * @param {number}   [opts.limit=20]
     * @param {number}   [opts.offset=0]
     * @param {'simple'} [opts.view]        - 'simple' returns only name and description.
     * @returns {Promise<{ tools: object[], total: number, limit: number, offset: number }>}
     */
    mcpSearchTools: async function (opts) {
        const gateway = await getAiGateway();
        return gateway.mcpSearchTools(opts);
    },

    /**
     * Offset-based search over registered MCP resources.
     *
     * @param {object}   [opts] - Same filters as mcpSearchTools.
     * @returns {Promise<{ resources: object[], total: number, limit: number, offset: number }>}
     */
    mcpSearchResources: async function (opts) {
        const gateway = await getAiGateway();
        return gateway.mcpSearchResources(opts);
    },

    /**
     * Offset-based search over registered MCP prompts.
     *
     * @param {object}   [opts] - Same filters as mcpSearchTools.
     * @returns {Promise<{ prompts: object[], total: number, limit: number, offset: number }>}
     */
    mcpSearchPrompts: async function (opts) {
        const gateway = await getAiGateway();
        return gateway.mcpSearchPrompts(opts);
    },

    // ─── A2A: connections ─────────────────────────────────────────────────────

    /**
     * Adds a new A2A connection to an agent server.
     *
     * @param {object} connection
     * @param {string} connection.name    - Unique connection name.
     * @param {string} connection.adapter - Adapter type. e.g. 'http', 'stdio', 'direct'
     * @returns {Promise<void>}
     */
    a2aAddConnection: async function (connection) {
        const gateway = await getAiGateway();
        return gateway.a2aAddConnection(connection);
    },

    /**
     * Returns a registered A2A connection config by name.
     *
     * @param {string} name - Connection name.
     * @returns {Promise<object|null>}
     */
    a2aGetConnection: async function (name) {
        const gateway = await getAiGateway();
        return gateway.a2aGetConnection(name);
    },

    /**
     * Updates an existing A2A connection config.
     * Only provided fields are overwritten — other fields are preserved.
     *
     * @param {object} connection
     * @param {string} connection.name - Must match an existing connection.
     * @returns {Promise<void>}
     */
    a2aUpdateConnection: async function (connection) {
        const gateway = await getAiGateway();
        return gateway.a2aUpdateConnection(connection);
    },

    /**
     * Removes an A2A connection from the registry and client cache.
     *
     * @param {string} connectionName - Connection name to remove.
     * @returns {Promise<void>}
     */
    a2aRemoveConnection: async function (connectionName) {
        const gateway = await getAiGateway();
        return gateway.a2aRemoveConnection(connectionName);
    },

    /**
     * Returns the names of all registered A2A connections.
     *
     * @returns {Promise<string[]>}
     */
    a2aListConnectionNames: async function () {
        const gateway = await getAiGateway();
        return gateway.a2aListConnectionNames();
    },

    /**
     * Returns the names of all registered A2A adapter types.
     *
     * @returns {string[]}
     */
    a2aListAdapterNames: async function () {
        const gateway = await getAiGateway();
        return gateway.a2aListAdapterNames();
    },

    // ─── A2A: agents ──────────────────────────────────────────────────────────

    /**
     * Registers an agent by fetching its AgentCard from the connection server,
     * applying overrides, attaching connection metadata, and persisting it
     * in AgentRepository for routing.
     *
     * @param {object}   doc
     * @param {string}   doc.connection               - Connection name where the agent lives.
     * @param {string}   doc.name                    - Agent name as known by the server.
     * @param {object}   [doc.overrides]             - Partial overrides to apply to the card.
     * @param {string}   [doc.overrides.description] - Replaces the agent description.
     * @param {object[]} [doc.overrides.skills]      - Per-skill overrides: [{ id, name, description }]
     * @param {object}   [doc.config]                - Agent pipeline/runtime config stored in metadata.
     * @returns {Promise<void>}
     */
    a2aRegister: async function (doc) {
        const gateway = await getAiGateway();
        return gateway.a2aRegister(doc);
    },

    /**
     * Makes the registry match a connection's agent server catalog (registers every
     * agent it hosts, removes the cards of agents it no longer hosts).
     *
     * @param {string} connectionName
     * @returns {Promise<{ connection: string, registered: string[], removed: string[], failed: object[] }>}
     */
    a2aRefreshConnection: async function (connectionName) {
        const gateway = await getAiGateway();
        return gateway.a2aRefreshConnection(connectionName);
    },

    /**
     * Removes an agent's card from the registry.
     *
     * @param {string} agentName
     * @returns {Promise<{ name: string, removed: boolean }>}
     */
    a2aUnregister: async function (agentName) {
        const gateway = await getAiGateway();
        return gateway.a2aUnregister(agentName);
    },

    /**
     * Lists registered agent cards with cursor-based pagination.
     *
     * @param {object} opts
     * @param {string} opts.connection  - Required. Exact match on connection name.
     * @param {string} [opts.cursor]    - Pagination cursor.
     * @param {number} [opts.limit]     - Max results per page.
     * @returns {Promise<{ cards: object[], nextCursor: string|null }>}
     */
    a2aListCards: async function (opts) {
        const gateway = await getAiGateway();
        return gateway.a2aListCards(opts);
    },

    /**
     * Returns the AgentCard for a registered agent.
     *
     * @param {string} agentName - Agent name.
     * @returns {Promise<object>} AgentCard.
     */
    a2aGetCard: async function (agentName) {
        const gateway = await getAiGateway();
        return gateway.a2aGetCard(agentName);
    },

    /**
     * Returns the welcome message for an agent skill,
     * with template variables resolved from the provided data.
     *
     * @param {string} agentName  - Agent name.
     * @param {string} skill      - Skill ID.
     * @param {object} [data={}]  - Variables to inject into the welcome template.
     * @returns {Promise<string>} Rendered welcome message.
     */
    a2aWelcome: async function (agentName, skill, data) {
        const gateway = await getAiGateway();
        return gateway.a2aWelcome(agentName, skill, data);
    },

    /**
     * Offset-based search over registered agent cards.
     *
     * @param {object}   [opts]
     * @param {string}   [opts.connection]  - Exact match on connection name.
     * @param {string}   [opts.name]        - Partial, case-insensitive match on agent name.
     * @param {string}   [opts.description] - Partial, case-insensitive match on description.
     * @param {string}   [opts.skill]       - Partial match on skills.id or skills.name.
     * @param {number}   [opts.limit=20]
     * @param {number}   [opts.offset=0]
     * @param {'simple'} [opts.view]        - 'simple' returns only name and description.
     * @returns {Promise<{ cards: object[], total: number, limit: number, offset: number }>}
     */
    a2aSearchCards: async function (opts) {
        const gateway = await getAiGateway();
        return gateway.a2aSearchCards(opts);
    },

    /**
     * Offset-based search over skills across all registered agents.
     *
     * @param {object}   [opts]
     * @param {string}   [opts.connection]      - Exact match on connection name.
     * @param {string}   [opts.cardName]        - Partial match on agent card name.
     * @param {string}   [opts.cardDescription] - Partial match on agent card description.
     * @param {string}   [opts.id]              - Partial match on skill id.
     * @param {string}   [opts.name]            - Partial match on skill name.
     * @param {string}   [opts.description]     - Partial match on skill description.
     * @param {number}   [opts.limit=20]
     * @param {number}   [opts.offset=0]
     * @param {'simple'} [opts.view]            - 'simple' returns only skill id, name and description.
     * @returns {Promise<{ skills: Array<{ agentName: string, skill: object }>, total: number, limit: number, offset: number }>}
     */
    a2aSearchSkills: async function (opts) {
        const gateway = await getAiGateway();
        return gateway.a2aSearchSkills(opts);
    },

    // ─── A2A: task lifecycle ──────────────────────────────────────────────────

    /**
     * Submits a task to an agent via AgentOrchestrator.
     * Enforces skill-level authorization and runs input/output pipeline handlers.
     * Returns immediately with state: submitted — execution is asynchronous.
     *
     * Required metadata fields in payload.message.metadata:
     *   agent    — agent name for routing
     *   role     — caller role for tool/skill authorization
     *   skill    — (optional) skill ID to scope tools and operating rules
     *   username — (optional) caller username for LLM attribution
     *
     * @param {string} agentName - Agent name.
     * @param {object} payload   - A2A TaskSendParams { id?, message }
     * @returns {Promise<{ id: string, status: { state: 'submitted' } }>}
     */
    a2aSendTask: async function (agentName, payload) {
        const gateway = await getAiGateway();
        return gateway.a2aSendTask(agentName, payload);
    },

    /**
     * Returns the current state of a task.
     * Poll after a2aSendTask until the state reaches a terminal value.
     * Terminal states: completed | failed | cancelled | input-required
     *
     * @param {string} agentName - Agent name.
     * @param {string} taskId    - Task ID.
     * @returns {Promise<object>} Task.
     */
    a2aGetTask: async function (agentName, taskId) {
        const gateway = await getAiGateway();
        return gateway.a2aGetTask(agentName, taskId);
    },

    /**
     * Cancels a task if it has not yet reached a terminal state.
     *
     * @param {string} agentName - Agent name.
     * @param {string} taskId    - Task ID.
     * @returns {Promise<object>} Task with state 'cancelled'.
     */
    a2aCancelTask: async function (agentName, taskId) {
        const gateway = await getAiGateway();
        return gateway.a2aCancelTask(agentName, taskId);
    },

    /**
     * Deletes a task from the repository.
     *
     * @param {string} agentName - Agent name.
     * @param {string} taskId    - Task ID to delete.
     * @returns {Promise<void>}
     */
    a2aDeleteTask: async function (agentName, taskId) {
        const gateway = await getAiGateway();
        return gateway.a2aDeleteTask(agentName, taskId);
    },

    /**
     * Resumes a paused (input-required) task by sending a user reply.
     * The message must contain at least one text part.
     *
     * @param {string} agentName - Agent name.
     * @param {string} taskId    - Task ID to resume.
     * @param {object} payload   - { message: A2AMessage } with at least one text part.
     * @returns {Promise<object>} Current task state (working).
     */
    a2aReplyTask: async function (agentName, taskId, payload) {
        const gateway = await getAiGateway();
        return gateway.a2aReplyTask(agentName, taskId, payload);
    },

    /**
     * Marks a task as failed with an error message.
     *
     * @param {string} agentName    - Agent name.
     * @param {string} taskId       - Task ID.
     * @param {string} errorMessage - Human-readable error description.
     * @returns {Promise<object>} Task with state 'failed'.
     */
    a2aFailTask: async function (agentName, taskId, errorMessage) {
        const gateway = await getAiGateway();
        return gateway.a2aFailTask(agentName, taskId, errorMessage);
    },

    // ─── A2A: trace ───────────────────────────────────────────────────────────

    /**
     * Returns all trace entries for a task in chronological order.
     * Trace entries are generated automatically by AgentOrchestrator during execution
     * and include: task_start, llm_call, llm_response, mcp_call, mcp_result,
     * agent_call, a2a_result, completed, input_required, error.
     *
     * @param {string} taskId
     * @returns {Promise<object[]>}
     */
    a2aGetTrace: async function (taskId) {
        const gateway = await getAiGateway();
        return gateway.a2aGetTrace(taskId);
    },

    /**
     * Returns the full delegation tree for a task: same entries as a2aGetTrace(),
     * but every agent_call entry gets a nested `trace` field holding the
     * recursively-built trace of its delegatedTaskId.
     *
     * @param {string} taskId
     * @returns {Promise<object[]>}
     */
    a2aGetTraceComplete: async function (taskId) {
        const gateway = await getAiGateway();
        return gateway.a2aGetTraceComplete(taskId);
    },

    /**
     * Deletes the execution trace for a task.
     * Has no effect if no trace exists for the given taskId.
     *
     * @param {string} taskId
     * @returns {Promise<void>}
     */
    a2aDeleteTrace: async function (taskId) {
        const gateway = await getAiGateway();
        return gateway.a2aDeleteTrace(taskId);
    },

    // ─── A2A: pipeline ────────────────────────────────────────────────────────

    /**
     * Registers a pipeline handler by name. Delegated to AgentOrchestrator.
     * Handlers are activated per-agent via the pipeline config set at a2aRegister() time.
     *
     * @param {string} name    - Handler identifier. e.g. 'sanitizer', 'toxicity'
     * @param {object} handler - Object with handleInput() and/or handleOutput() methods.
     * @returns {this}
     */
    a2aRegisterHandler: async function (name, handler) {
        const gateway = await getAiGateway();
        return gateway.a2aRegisterHandler(name, handler);
    },

    // ─── A2A: authorization ───────────────────────────────────────────────────

    /**
     * Loads permissions and roles into the authorization repository.
     * Always additive — existing entries are merged, new ones are created.
     * Arrays use union semantics (no duplicates, no removal of existing values).
     * Safe to call multiple times, e.g. once per service config file.
     *
     * @param {object} config
     * @param {Array}  [config.permissions=[]] - Permission definitions to load.
     * @param {Array}  [config.roles=[]]       - Role definitions to load.
     * @returns {Promise<void>}
     */
    a2aLoadAuthorization: async function (config) {
        const gateway = await getAiGateway();
        return gateway.a2aLoadAuthorization(config);
    },

    /**
     * Creates a new role. Throws if a role with the same name already exists.
     *
     * @param {string}   name
     * @param {object}   [opts]
     * @param {string[]} [opts.extends=[]]     - Role names this role inherits from.
     * @param {string[]} [opts.permissions=[]] - Permission names granted to this role.
     * @returns {Promise<object>} Created role.
     */
    a2aAddRole: async function (name, opts) {
        const gateway = await getAiGateway();
        return gateway.a2aAddRole(name, opts);
    },

    /**
     * Returns all registered roles.
     *
     * @returns {Promise<object[]>}
     */
    a2aListRoles: async function () {
        const gateway = await getAiGateway();
        return gateway.a2aListRoles();
    },

    /**
     * Offset-based search over roles for admin/UI use.
     *
     * @param {object}   [filter]
     * @param {string}   [filter.name]        - Partial, case-insensitive match on role name.
     * @param {string}   [filter.permission]  - Partial match on a permission name granted by the role.
     * @param {number}   [filter.limit=20]    - Maximum number of results to return.
     * @param {number}   [filter.offset=0]    - Number of results to skip.
     * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
     */
    a2aSearchRoles: async function (filter) {
        const gateway = await getAiGateway();
        return gateway.a2aSearchRoles(filter);
    },

    /**
     * Returns a role definition by name.
     *
     * @param {string} roleName
     * @returns {Promise<object|null>}
     */
    a2aGetRole: async function (roleName) {
        const gateway = await getAiGateway();
        return gateway.a2aGetRole(roleName);
    },

    /**
     * Updates an existing role by merging with incoming values (union semantics).
     *
     * @param {object}   roleDef
     * @param {string}   roleDef.name
     * @param {string[]} [roleDef.extends]
     * @param {string[]} [roleDef.permissions]
     * @param {Array}    [roleDef.requiresApproval]
     * @returns {Promise<object>} Updated role.
     */
    a2aUpdateRole: async function (roleDef) {
        const gateway = await getAiGateway();
        return gateway.a2aUpdateRole(roleDef);
    },

    /**
     * Deletes a role by name.
     *
     * @param {string} roleName
     * @returns {Promise<void>}
     */
    a2aDeleteRole: async function (roleName) {
        const gateway = await getAiGateway();
        return gateway.a2aDeleteRole(roleName);
    },

    /**
     * Creates a new permission. Throws if a permission with the same name already exists.
     *
     * @param {string}   name
     * @param {object}   [opts]
     * @param {string[]} [opts.extends=[]] - Permission names this permission inherits from.
     * @param {string[]} [opts.tools=[]]   - Tool names granted by this permission.
     * @param {string[]} [opts.skills=[]]  - Skill names granted by this permission.
     * @returns {Promise<object>} Created permission.
     */
    a2aAddPermission: async function (name, opts) {
        const gateway = await getAiGateway();
        return gateway.a2aAddPermission(name, opts);
    },

    /**
     * Returns all registered permissions.
     *
     * @returns {Promise<object[]>}
     */
    a2aListPermissions: async function () {
        const gateway = await getAiGateway();
        return gateway.a2aListPermissions();
    },

    /**
     * Offset-based search over permissions for admin/UI use.
     *
     * @param {object}   [filter]
     * @param {string}   [filter.name]        - Partial, case-insensitive match on permission name.
     * @param {string}   [filter.tool]        - Partial match on a tool name granted by the permission.
     * @param {string}   [filter.skill]       - Partial match on a skill name granted by the permission.
     * @param {number}   [filter.limit=20]    - Maximum number of results to return.
     * @param {number}   [filter.offset=0]    - Number of results to skip.
     * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
     */
    a2aSearchPermissions: async function (filter) {
        const gateway = await getAiGateway();
        return gateway.a2aSearchPermissions(filter);
    },

    /**
     * Returns a permission definition by name.
     *
     * @param {string} permissionName
     * @returns {Promise<object|null>}
     */
    a2aGetPermission: async function (permissionName) {
        const gateway = await getAiGateway();
        return gateway.a2aGetPermission(permissionName);
    },

    /**
     * Updates an existing permission by merging with incoming values (union semantics).
     *
     * @param {object}   permDef
     * @param {string}   permDef.name
     * @param {string[]} [permDef.extends]
     * @param {string[]} [permDef.tools]
     * @param {string[]} [permDef.skills]
     * @returns {Promise<object>} Updated permission.
     */
    a2aUpdatePermission: async function (permDef) {
        const gateway = await getAiGateway();
        return gateway.a2aUpdatePermission(permDef);
    },

    /**
     * Deletes a permission by name.
     *
     * @param {string} permissionName
     * @returns {Promise<void>}
     */
    a2aDeletePermission: async function (permissionName) {
        const gateway = await getAiGateway();
        return gateway.a2aDeletePermission(permissionName);
    },

    /**
     * Returns true if a tool is allowed for the caller's roles.
     * role='*' bypasses all checks and always returns true.
     * Deny by default — only tools explicitly listed in resolved permissions are allowed.
     *
     * @param {string} toolName - Tool name. e.g. 'billing__getInvoice'
     * @param {object} metadata - Metadata containing role information.
     * @param {string[]} metadata.roles - Array of role names.
     * @returns {Promise<boolean>}
     */
    a2aIsToolAllowed: async function (toolName, metadata) {
        const gateway = await getAiGateway();
        return gateway.a2aIsToolAllowed(toolName, metadata);
    },

    /**
     * Returns true if a skill is allowed for the caller's roles.
     * role='*' bypasses all checks and always returns true.
     *
     * @param {string} skillName - Skill name. Format: '{agentName}__{skillId}'
     * @param {object} metadata - Metadata containing role information.
     * @param {string[]} metadata.roles - Array of role names.
     * @returns {Promise<boolean>}
     */
    a2aIsSkillAllowed: async function (skillName, metadata) {
        const gateway = await getAiGateway();
        return gateway.a2aIsSkillAllowed(skillName, metadata);
    },

    /**
     * Returns all tool names granted by a role, resolved recursively through
     * role extends and permission extends chains.
     *
     * @param {object} metadata - Metadata containing role information.
     * @param {string[]} metadata.roles - Array of role names.
     * @returns {Promise<string[]>} Sorted array of tool names.
     */
    a2aListToolsForRole: async function (metadata) {
        const gateway = await getAiGateway();
        return gateway.a2aListToolsForRole(metadata);
    },

    /**
     * Returns all skill names granted by a role, resolved recursively.
     *
     * @param {object} metadata - Metadata containing role information.
     * @param {string[]} metadata.roles - Array of role names.
     * @returns {Promise<string[]>} Sorted array of skill names.
     */
    a2aListSkillsForRole: async function (metadata) {
        const gateway = await getAiGateway();
        return gateway.a2aListSkillsForRole(metadata);
    },

    /**
     * Returns all resource names granted by a role, resolved recursively.
     *
     * @param {object} metadata - Metadata containing role information.
     * @param {string[]} metadata.roles - Array of role names.
     * @returns {Promise<string[]>} Sorted array of resource names/URIs.
     */
    a2aListResourcesForRole: async function (metadata) {
        const gateway = await getAiGateway();
        return gateway.a2aListResourcesForRole(metadata);
    },

    /**
     * Returns all prompt names granted by a role, resolved recursively.
     *
     * @param {object} metadata - Metadata containing role information.
     * @param {string[]} metadata.roles - Array of role names.
     * @returns {Promise<string[]>} Sorted array of prompt names.
     */
    a2aListPromptsForRole: async function (metadata) {
        const gateway = await getAiGateway();
        return gateway.a2aListPromptsForRole(metadata);
    },

    // ─── A2A: approval gate ───────────────────────────────────────────────────

    /**
     * Returns all pending approvals for a given approver role.
     *
     * @param {string} approvedBy - Approver role name.
     * @returns {Promise<object[]>}
     */
    a2aGetPendingApprovals: async function (approvedBy) {
        const gateway = await getAiGateway();
        return gateway.a2aGetPendingApprovals(approvedBy);
    },

    /**
     * Returns a specific approval entry by ID.
     *
     * @param {string} approvalId
     * @returns {Promise<object|null>}
     */
    a2aGetApproval: async function (approvalId) {
        const gateway = await getAiGateway();
        return gateway.a2aGetApproval(approvalId);
    },

    /**
     * Approves a pending task approval.
     *
     * @param {string} approvalId
     * @param {string} reviewedBy  - Reviewer identity.
     * @param {string} [reviewNote='']
     * @returns {Promise<object>} Updated approval entry.
     */
    a2aApproveTask: async function (approvalId, reviewedBy, reviewNote) {
        const gateway = await getAiGateway();
        return gateway.a2aApproveTask(approvalId, reviewedBy, reviewNote);
    },

    /**
     * Rejects a pending task approval.
     *
     * @param {string} approvalId
     * @param {string} reviewedBy  - Reviewer identity.
     * @param {string} [reviewNote='']
     * @returns {Promise<object>} Updated approval entry.
     */
    a2aRejectTask: async function (approvalId, reviewedBy, reviewNote) {
        const gateway = await getAiGateway();
        return gateway.a2aRejectTask(approvalId, reviewedBy, reviewNote);
    },

    // ─── A2A: conversations ───────────────────────────────────────────────────

    /**
     * Creates a new conversation record for a user + agent + skill combination.
     *
     * @param {string} username  - Username of the conversation owner.
     * @param {string} agentName - Agent name associated with the conversation.
     * @param {string} skill     - Skill ID being used in the conversation.
     * @param {string} [code]    - Optional external reference code.
     * @returns {Promise<object>} Created conversation.
     */
    a2aCreateConversation: async function (username, agentName, skill, code) {
        const gateway = await getAiGateway();
        return gateway.a2aCreateConversation(username, agentName, skill, code);
    },

    /**
     * Returns a conversation by its internal ID.
     *
     * @param {string} id - Conversation ID.
     * @returns {Promise<object|null>}
     */
    a2aGetConversation: async function (id) {
        const gateway = await getAiGateway();
        return gateway.a2aGetConversation(id);
    },

    /**
     * Returns a conversation by its external reference code.
     *
     * @param {string} code - External reference code.
     * @returns {Promise<object|null>}
     */
    a2aGetConversationByCode: async function (code) {
        const gateway = await getAiGateway();
        return gateway.a2aGetConversationByCode(code);
    },

    /**
     * Inserts a new exchange (message turn) into a conversation.
     *
     * @param {object} exchange - Exchange object to insert.
     * @returns {Promise<object>} Inserted exchange.
     */
    a2aInsertExchange: async function (exchange) {
        const gateway = await getAiGateway();
        return gateway.a2aInsertExchange(exchange);
    },

    /**
     * Returns an exchange by ID.
     *
     * @param {string} exchangeId - Exchange ID.
     * @returns {Promise<object|null>}
     */
    a2aGetExchange: async function (exchangeId) {
        const gateway = await getAiGateway();
        return gateway.a2aGetExchange(exchangeId);
    },


    // ─── MCP Rest Server ────────────────────────────────────────────────────

    /**
     * Registers a REST service in the MCP RestServer.
     * Fetches the Swagger/OpenAPI spec, generates MCP tool schemas, and persists them in MongoDB.
     * Tools are immediately available via mcpListTools and mcpCallTool.
     *
     * @param {object}        config
     * @param {string}        config.name            - Unique service name. Used as the tool name prefix.
     * @param {string|object} config.swaggerUrl      - URL to fetch the Swagger spec, or the spec object directly.
     * @param {string}        config.baseUrl         - Base URL for REST requests. e.g. 'https://api.example.com'
     * @param {object}        [config.auth]          - Auth B config for this service.
     * @param {string}         config.auth.type      - 'bearer' | 'basic' | 'apikey'
     * @param {string}        [config.auth.token]    - Static bearer token.
     * @param {string}        [config.auth.tokenEnv] - Env var name that holds the bearer token.
     * @param {object}        [config.transformConfig] - Optional transform config for Transformers.
     * @returns {Promise<{ tools: object[], skipped: object[] }>}
     */
    mcpRestServerRegisterService: async function (config) {
        const server = await getMcpRestServer();
        return server.registerService(config);
    },

    mcpRestServerSearchServices: async function (opts) {
        const server = await getMcpRestServer();
        return server.searchServices(opts);
    },

    mcpRestServerGetService: async function (serviceName) {
        const server = await getMcpRestServer();
        return server.getService(serviceName);
    },

    mcpRestServerDeleteService: async function (serviceName) {
        const server = await getMcpRestServer();
        return server.deleteService(serviceName);
    },

    mcpRestServerSearchTools: async function (opts) {
        const server = await getMcpRestServer();
        return server.searchTools(opts);
    },

    mcpRestServerGetTool: async function (toolName) {
        const server = await getMcpRestServer();
        return server.getTool(toolName);
    },

    mcpRestServerSaveTool: async function (tool) {
        const server = await getMcpRestServer();
        return server.saveTool(tool);
    },

    mcpRestServerDeleteTool: async function (toolName) {
        const server = await getMcpRestServer();
        return server.deleteTool(toolName);
    },
};