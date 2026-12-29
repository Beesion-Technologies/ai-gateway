// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const OpenAI = require('openai');
const GatewayClientBuilder = require('../blz-ai-gateway-client/infraestructure/build/GatewayClientBuilder.js');

/**
 * blz-ai-client-runtime — no-code runtime dispatch for the "AiClient" system
 * type. One exported async function per .ExtFunction.json in
 * blz-commons/essentials/extensions/blz-ai-client/, generated from the same
 * table used to generate those files (see scratchpad/generate-ai-client-extension.js,
 * not part of the shipped codebase — this file is the committed output).
 *
 * Each export takes (connection, ...args): `connection` is the diagram-declared
 * AiClient connection object (this._connections[name] in runHelper.js, i.e.
 * {name, type, ...connectionData} — see run-or-test.js's 'connect' branch).
 * A single GatewayClient is built and cached per connection.name (mirrors
 * blz-kafka's producer cache), connected lazily on first use.
 *
 * A connection with clientKind 'Llm' and an apiKey configured skips the
 * gateway entirely — aiClientLlmCall talks straight to the OpenAI Chat
 * Completions API instead (see _directOpenAiCall below), mirroring
 * OpenAIAdapter.js in blz-ai-gateway but as a standalone HTTP call with no
 * GatewayClient/GatewayClientContext involved.
 */

const clients = {};

/**
 * @param {object} connection - AiClient connection with clientKind 'Llm' and an apiKey.
 * @param {object} request    - Same shape LlmProvider/OpenAIAdapter expect: { llm: { model, ... }, messages, tools, tool_choice }.
 */
async function _directOpenAiCall(connection, request = {}) {
    const client = new OpenAI({ apiKey: connection.apiKey, baseURL: connection.baseUrl || undefined });
    const llm = request.llm || {};

    const params = {
        model: llm.model || 'gpt-4o',
        messages: request.messages,
    };
    if (llm.temperature !== undefined) params.temperature = llm.temperature;
    if (llm.maxTokens !== undefined) params.max_completion_tokens = llm.maxTokens;
    if (llm.topP !== undefined) params.top_p = llm.topP;
    if (llm.stopSequences?.length) params.stop = llm.stopSequences;
    if (llm.presencePenalty !== undefined) params.presence_penalty = llm.presencePenalty;
    if (llm.frequencyPenalty !== undefined) params.frequency_penalty = llm.frequencyPenalty;
    if (request.tools?.length) {
        params.tools = request.tools;
        if (request.tool_choice !== undefined) params.tool_choice = request.tool_choice;
    }

    const start = Date.now();
    const response = await client.chat.completions.create(params);
    const choice = response.choices[0];
    const toolCalls = choice.message?.tool_calls;

    const usage = {
        inputTokens: response.usage?.prompt_tokens || 0,
        outputTokens: response.usage?.completion_tokens || 0,
        total: response.usage?.total_tokens || 0,
    };

    if (toolCalls?.length) {
        return {
            message: null,
            toolCalls: toolCalls.map(tc => ({ id: tc.id, name: tc.function.name, input: JSON.parse(tc.function.arguments) })),
            stopReason: 'tool_use',
            usage,
            latency: Date.now() - start,
        };
    }

    return {
        message: choice.message?.content ?? null,
        toolCalls: [],
        stopReason: 'end_turn',
        usage,
        latency: Date.now() - start,
    };
}

async function resolveClient(connection) {
    if (clients[connection.name]) return clients[connection.name];
    const client = await new GatewayClientBuilder().build({
        config: {
            gateway: {
                host: connection.host,
                wsPort: connection.wsPort,
                httpPort: connection.httpPort,
                ssePort: connection.ssePort,
                transport: connection.transport,
                name: connection.sessionName,
                username: connection.username,
                password: connection.password,
                timeout: connection.timeout,
                pingInterval: connection.pingInterval
            }
        }
    });
    await client.connect();
    clients[connection.name] = client;
    return client;
}

// { fnName, client: 'mcp'|'a2a'|'llm'|'conversation'|null, method }
// client === null means the method lives on the GatewayClient facade itself
// (GatewayClientContext-backed: getUserInfo/getMetadata/session admin/getStatus).
const DISPATCH_TABLE = [
    { fnName: 'aiClientMcpAddConnection', client: 'mcp', method: 'mcpAddConnection' },
    { fnName: 'aiClientMcpGetConnection', client: 'mcp', method: 'mcpGetConnection' },
    { fnName: 'aiClientMcpUpdateConnection', client: 'mcp', method: 'mcpUpdateConnection' },
    { fnName: 'aiClientMcpRemoveConnection', client: 'mcp', method: 'mcpRemoveConnection' },
    { fnName: 'aiClientMcpRefreshConnection', client: 'mcp', method: 'mcpRefreshConnection' },
    { fnName: 'aiClientMcpListConnectionNames', client: 'mcp', method: 'mcpListConnectionNames' },
    { fnName: 'aiClientMcpSearchConnections', client: 'mcp', method: 'mcpSearchConnections' },
    { fnName: 'aiClientMcpListTransportNames', client: 'mcp', method: 'mcpListTransportNames' },
    { fnName: 'aiClientMcpListTools', client: 'mcp', method: 'mcpListTools' },
    { fnName: 'aiClientMcpGetTool', client: 'mcp', method: 'mcpGetTool' },
    { fnName: 'aiClientMcpSaveTool', client: 'mcp', method: 'mcpSaveTool' },
    { fnName: 'aiClientMcpCallTool', client: 'mcp', method: 'mcpCallTool' },
    { fnName: 'aiClientMcpSearchTools', client: 'mcp', method: 'mcpSearchTools' },
    { fnName: 'aiClientMcpListResources', client: 'mcp', method: 'mcpListResources' },
    { fnName: 'aiClientMcpReadResource', client: 'mcp', method: 'mcpReadResource' },
    { fnName: 'aiClientMcpSaveResource', client: 'mcp', method: 'mcpSaveResource' },
    { fnName: 'aiClientMcpSearchResources', client: 'mcp', method: 'mcpSearchResources' },
    { fnName: 'aiClientMcpListPrompts', client: 'mcp', method: 'mcpListPrompts' },
    { fnName: 'aiClientMcpGetPrompt', client: 'mcp', method: 'mcpGetPrompt' },
    { fnName: 'aiClientMcpSavePrompt', client: 'mcp', method: 'mcpSavePrompt' },
    { fnName: 'aiClientMcpSearchPrompts', client: 'mcp', method: 'mcpSearchPrompts' },
    { fnName: 'aiClientMcpRestServerRegisterService', client: 'mcp', method: 'mcpRestServerRegisterService' },
    { fnName: 'aiClientA2aAddConnection', client: 'a2a', method: 'a2aAddConnection' },
    { fnName: 'aiClientA2aGetConnection', client: 'a2a', method: 'a2aGetConnection' },
    { fnName: 'aiClientA2aUpdateConnection', client: 'a2a', method: 'a2aUpdateConnection' },
    { fnName: 'aiClientA2aRemoveConnection', client: 'a2a', method: 'a2aRemoveConnection' },
    { fnName: 'aiClientA2aListConnectionNames', client: 'a2a', method: 'a2aListConnectionNames' },
    { fnName: 'aiClientA2aSearchConnections', client: 'a2a', method: 'a2aSearchConnections' },
    { fnName: 'aiClientA2aListTransportNames', client: 'a2a', method: 'a2aListTransportNames' },
    { fnName: 'aiClientA2aRegister', client: 'a2a', method: 'a2aRegister' },
    { fnName: 'aiClientA2aListCards', client: 'a2a', method: 'a2aListCards' },
    { fnName: 'aiClientA2aGetCard', client: 'a2a', method: 'a2aGetCard' },
    { fnName: 'aiClientA2aWelcome', client: 'a2a', method: 'a2aWelcome' },
    { fnName: 'aiClientA2aSearchCards', client: 'a2a', method: 'a2aSearchCards' },
    { fnName: 'aiClientA2aSearchSkills', client: 'a2a', method: 'a2aSearchSkills' },
    { fnName: 'aiClientA2aSendTask', client: 'a2a', method: 'a2aSendTask' },
    { fnName: 'aiClientA2aGetTask', client: 'a2a', method: 'a2aGetTask' },
    { fnName: 'aiClientA2aCancelTask', client: 'a2a', method: 'a2aCancelTask' },
    { fnName: 'aiClientA2aReplyTask', client: 'a2a', method: 'a2aReplyTask' },
    { fnName: 'aiClientA2aFailTask', client: 'a2a', method: 'a2aFailTask' },
    { fnName: 'aiClientA2aDeleteTask', client: 'a2a', method: 'a2aDeleteTask' },
    { fnName: 'aiClientA2aCallTool', client: 'a2a', method: 'a2aCallTool' },
    { fnName: 'aiClientA2aDelegateTask', client: 'a2a', method: 'a2aDelegateTask' },
    { fnName: 'aiClientA2aSend', client: 'a2a', method: 'a2aSend' },
    { fnName: 'aiClientA2aGetTrace', client: 'a2a', method: 'a2aGetTrace' },
    { fnName: 'aiClientA2aGetTraceComplete', client: 'a2a', method: 'a2aGetTraceComplete' },
    { fnName: 'aiClientA2aDeleteTrace', client: 'a2a', method: 'a2aDeleteTrace' },
    { fnName: 'aiClientA2aLoadAuthorization', client: 'a2a', method: 'a2aLoadAuthorization' },
    { fnName: 'aiClientA2aAddRole', client: 'a2a', method: 'a2aAddRole' },
    { fnName: 'aiClientA2aListRoles', client: 'a2a', method: 'a2aListRoles' },
    { fnName: 'aiClientA2aGetRole', client: 'a2a', method: 'a2aGetRole' },
    { fnName: 'aiClientA2aUpdateRole', client: 'a2a', method: 'a2aUpdateRole' },
    { fnName: 'aiClientA2aDeleteRole', client: 'a2a', method: 'a2aDeleteRole' },
    { fnName: 'aiClientA2aSearchRoles', client: 'a2a', method: 'a2aSearchRoles' },
    { fnName: 'aiClientA2aAddPermission', client: 'a2a', method: 'a2aAddPermission' },
    { fnName: 'aiClientA2aListPermissions', client: 'a2a', method: 'a2aListPermissions' },
    { fnName: 'aiClientA2aGetPermission', client: 'a2a', method: 'a2aGetPermission' },
    { fnName: 'aiClientA2aUpdatePermission', client: 'a2a', method: 'a2aUpdatePermission' },
    { fnName: 'aiClientA2aDeletePermission', client: 'a2a', method: 'a2aDeletePermission' },
    { fnName: 'aiClientA2aSearchPermissions', client: 'a2a', method: 'a2aSearchPermissions' },
    { fnName: 'aiClientA2aIsToolAllowed', client: 'a2a', method: 'a2aIsToolAllowed' },
    { fnName: 'aiClientA2aIsSkillAllowed', client: 'a2a', method: 'a2aIsSkillAllowed' },
    { fnName: 'aiClientA2aListToolsForRole', client: 'a2a', method: 'a2aListToolsForRole' },
    { fnName: 'aiClientA2aListSkillsForRole', client: 'a2a', method: 'a2aListSkillsForRole' },
    { fnName: 'aiClientA2aListResourcesForRole', client: 'a2a', method: 'a2aListResourcesForRole' },
    { fnName: 'aiClientA2aListPromptsForRole', client: 'a2a', method: 'a2aListPromptsForRole' },
    { fnName: 'aiClientA2aGetPendingApprovals', client: 'a2a', method: 'a2aGetPendingApprovals' },
    { fnName: 'aiClientA2aGetApproval', client: 'a2a', method: 'a2aGetApproval' },
    { fnName: 'aiClientA2aApproveTask', client: 'a2a', method: 'a2aApproveTask' },
    { fnName: 'aiClientA2aRejectTask', client: 'a2a', method: 'a2aRejectTask' },
    { fnName: 'aiClientLlmCall', client: 'llm', method: 'llmCall' },
    { fnName: 'aiClientConversationCreateConversation', client: 'conversation', method: 'createConversation' },
    { fnName: 'aiClientConversationGetConversation', client: 'conversation', method: 'getConversation' },
    { fnName: 'aiClientConversationGetConversationByCode', client: 'conversation', method: 'getConversationByCode' },
    { fnName: 'aiClientConversationRemoveConversation', client: 'conversation', method: 'removeConversation' },
    { fnName: 'aiClientConversationSearchConversations', client: 'conversation', method: 'searchConversations' },
    { fnName: 'aiClientConversationInsertExchange', client: 'conversation', method: 'insertExchange' },
    { fnName: 'aiClientConversationGetExchange', client: 'conversation', method: 'getExchange' },
    { fnName: 'aiClientConversationUpdateExchange', client: 'conversation', method: 'updateExchange' },
    { fnName: 'aiClientConversationRemoveExchange', client: 'conversation', method: 'removeExchange' },
    { fnName: 'aiClientConversationSearchExchanges', client: 'conversation', method: 'searchExchanges' },
    { fnName: 'aiClientConversationSaveExchangeTrace', client: 'conversation', method: 'saveExchangeTrace' },
    { fnName: 'aiClientConversationGetExchangeTrace', client: 'conversation', method: 'getExchangeTrace' },
    { fnName: 'aiClientConversationListExchangeTracesByConversationId', client: 'conversation', method: 'listExchangeTracesByConversationId' },
    { fnName: 'aiClientConversationListExchangeTracesByTaskId', client: 'conversation', method: 'listExchangeTracesByTaskId' },
    { fnName: 'aiClientConversationRemoveExchangeTrace', client: 'conversation', method: 'removeExchangeTrace' },
    { fnName: 'aiClientGetUserInfo', client: null, method: 'getUserInfo' },
    { fnName: 'aiClientGetMetadata', client: null, method: 'getMetadata' },
    { fnName: 'aiClientListSessions', client: null, method: 'listSessions' },
    { fnName: 'aiClientCleanOrphanSessions', client: null, method: 'cleanOrphanSessions' },
    { fnName: 'aiClientGetSession', client: null, method: 'getSession' },
    { fnName: 'aiClientDeleteSession', client: null, method: 'deleteSession' },
    { fnName: 'aiClientGetStatus', client: null, method: 'getStatus' },
];

module.exports = DISPATCH_TABLE.reduce((exportsObj, { fnName, client, method }) => {
    exportsObj[fnName] = async function (connection, ...args) {
        if (fnName === 'aiClientLlmCall' && connection.clientKind === 'Llm' && connection.apiKey) {
            return _directOpenAiCall(connection, args[0]);
        }
        const gw = await resolveClient(connection);
        const target = client ? gw[client] : gw;
        return target[method](...args);
    };
    return exportsObj;
}, {});
