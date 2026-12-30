// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const RequestContext = require('../../../application/helper/RequestContext.js');

/**
 * AiGatewayDispatcher — maps '{section}.{method}' RPC calls to AiGateway methods.
 *
 * Used by AiGatewayHttpSseAdapter, AiGatewayWebSocketAdapter and
 * AiGatewayStdioAdapter. Completely separate from the MCP server protocol
 * which is handled by AiGatewayMcpFacade.
 *
 * metadata is resolved by the adapter from the JWT or session context and
 * forwarded to every AiGateway method for authorization and audit purposes.
 * Shape: { origin, connection, hopCount, taskId }.
 */
module.exports = class AiGatewayDispatcher {

    constructor(aiGateway) {
        this._ai = aiGateway;
    }

    async dispatch(method, params = {}, metadata = {}) {
        switch (method) {

            // ── MCP: connections ───────────────────────────────────────────────
            case 'mcp.addConnection':             return this._ai.mcpAddConnection(params, metadata);
            case 'mcp.getConnection':             return this._ai.mcpGetConnection(params.name, metadata);
            case 'mcp.updateConnection':          return this._ai.mcpUpdateConnection(params, metadata);
            case 'mcp.removeConnection':          return this._ai.mcpRemoveConnection(params.name, metadata);
            case 'mcp.refreshConnection':         return this._ai.mcpRefreshConnection(params.name, metadata);
            case 'mcp.listConnectionNames':       return this._ai.mcpListConnectionNames(metadata);
            case 'mcp.searchConnections':         return this._ai.mcpSearchConnections(params, metadata);
            case 'mcp.listTransportNames':        return this._ai.mcpListTransportNames(metadata);

            // ── MCP: tools ─────────────────────────────────────────────────────
            case 'mcp.listTools':                 return this._ai.mcpListTools(params.connectionName, params.opts, metadata);
            case 'mcp.getTool':                   return this._ai.mcpGetTool(params.toolName, metadata);
            case 'mcp.saveTool':                  return this._ai.mcpSaveTool(params, metadata);
            case 'mcp.callTool':                  return this._ai.mcpCallTool(params.toolName, params.args, metadata);
            case 'mcp.searchTools':               return this._ai.mcpSearchTools(params, metadata);

            // ── MCP: resources ─────────────────────────────────────────────────
            case 'mcp.listResources':             return this._ai.mcpListResources(params.connectionName, params.opts, metadata);
            case 'mcp.readResource':              return this._ai.mcpReadResource(params.uri, metadata);
            case 'mcp.saveResource':              return this._ai.mcpSaveResource(params, metadata);
            case 'mcp.searchResources':           return this._ai.mcpSearchResources(params, metadata);

            // ── MCP: prompts ───────────────────────────────────────────────────
            case 'mcp.listPrompts':               return this._ai.mcpListPrompts(params.connectionName, params.opts, metadata);
            case 'mcp.getPrompt':                 return this._ai.mcpGetPrompt(params.promptName, params.args, metadata);
            case 'mcp.savePrompt':                return this._ai.mcpSavePrompt(params, metadata);
            case 'mcp.searchPrompts':             return this._ai.mcpSearchPrompts(params, metadata);
            case 'mcp.restServerRegisterService': return this._ai.mcpRestServerRegisterService(params, metadata);

            // ── A2A: connections ───────────────────────────────────────────────
            case 'a2a.addConnection':             return this._ai.a2aAddConnection(params, metadata);
            case 'a2a.getConnection':             return this._ai.a2aGetConnection(params.name, metadata);
            case 'a2a.updateConnection':          return this._ai.a2aUpdateConnection(params, metadata);
            case 'a2a.removeConnection':          return this._ai.a2aRemoveConnection(params.name, metadata);
            case 'a2a.listConnectionNames':       return this._ai.a2aListConnectionNames(metadata);
            case 'a2a.searchConnections':         return this._ai.a2aSearchConnections(params, metadata);
            case 'a2a.listTransportNames':        return this._ai.a2aListTransportNames(metadata);

            // ── A2A: agents ────────────────────────────────────────────────────
            case 'a2a.register':                  return this._ai.a2aRegister(params.connectionName, params.config, metadata);
            case 'a2a.unregister':                return this._ai.a2aUnregister(params.agentName, metadata);
            case 'a2a.refreshConnection':         return this._ai.a2aRefreshConnection(params.connectionName ?? params.name, metadata);
            case 'a2a.publishAgents':             return this._ai.a2aPublishAgents(params.connectionName, params, metadata);
            case 'a2a.listCards':                 return this._ai.a2aListCards(params, metadata);
            case 'a2a.getCard':                   return this._ai.a2aGetCard(params.agentName, metadata);
            case 'a2a.welcome':                   return this._ai.a2aWelcome(params.agentName, params.skill, params.data, metadata);
            case 'a2a.searchCards':               return this._ai.a2aSearchCards(params, metadata);
            case 'a2a.searchSkills':              return this._ai.a2aSearchSkills(params, metadata);

            // ── A2A: tasks ─────────────────────────────────────────────────────
            // Identity (roles/username) is never read from params.payload.message.metadata —
            // it always comes from the trusted `metadata` param resolved by the adapter.
            // No merge needed: Orchestrator reads
            // metadata.origin.* directly and only uses payload.message.metadata for
            // application-level fields (skill, etc).
            case 'a2a.sendTask':                  return this._ai.a2aSendTask(params.agentName, params.payload, metadata);
            case 'a2a.getTask':                   return this._ai.a2aGetTask(params.agentName, params.taskId, metadata);
            case 'a2a.cancelTask':                return this._ai.a2aCancelTask(params.agentName, params.taskId, metadata);
            case 'a2a.replyTask':                 return this._ai.a2aReplyTask(params.agentName, params.taskId, params.payload, metadata);
            case 'a2a.failTask':                  return this._ai.a2aFailTask(params.agentName, params.taskId, params.message, metadata);
            case 'a2a.deleteTask':                return this._ai.a2aDeleteTask(params.agentName, params.taskId, metadata);
            case 'a2a.send':                     return this._ai.a2aSend(params.taskId, params.request, params.opts, metadata);
            case 'a2a.callTool':                  return this._ai.a2aCallTool(params.taskId, params.toolName, params.args, metadata);
            case 'a2a.delegateTask':              return this._ai.a2aDelegateTask(params.opts, metadata);

            // ── A2A: trace ─────────────────────────────────────────────────────
            case 'a2a.getTrace':                  return this._ai.a2aGetTrace(params.taskId, metadata);
            case 'a2a.getTraceComplete':          return this._ai.a2aGetTraceComplete(params.taskId, metadata);
            case 'a2a.deleteTrace':               return this._ai.a2aDeleteTrace(params.taskId, metadata);

            // ── A2A: authorization ─────────────────────────────────────────────
            case 'a2a.loadAuthorization':         return this._ai.a2aLoadAuthorization(params, metadata);
            case 'a2a.addRole':                   return this._ai.a2aAddRole(params.name, params, metadata);
            case 'a2a.listRoles':                 return this._ai.a2aListRoles(metadata);
            case 'a2a.getRole':                   return this._ai.a2aGetRole(params.roleName, metadata);
            case 'a2a.updateRole':                return this._ai.a2aUpdateRole(params, metadata);
            case 'a2a.deleteRole':                return this._ai.a2aDeleteRole(params.roleName, metadata);
            case 'a2a.searchRoles':               return this._ai.a2aSearchRoles(params, metadata);
            case 'a2a.addPermission':             return this._ai.a2aAddPermission(params.name, params, metadata);
            case 'a2a.listPermissions':           return this._ai.a2aListPermissions(metadata);
            case 'a2a.getPermission':             return this._ai.a2aGetPermission(params.permissionName, metadata);
            case 'a2a.updatePermission':          return this._ai.a2aUpdatePermission(params, metadata);
            case 'a2a.deletePermission':          return this._ai.a2aDeletePermission(params.permissionName, metadata);
            case 'a2a.searchPermissions':         return this._ai.a2aSearchPermissions(params, metadata);
            case 'a2a.isToolAllowed':             return this._ai.a2aIsToolAllowed(params.toolName, metadata);
            case 'a2a.getTool':                   return this._ai.a2aGetTool(params.toolName, metadata);
            case 'a2a.isSkillAllowed':            return this._ai.a2aIsSkillAllowed(params.skillName, metadata);
            case 'a2a.listToolsForRole':          return this._ai.a2aListToolsForRole(params.role ?? metadata, metadata);
            case 'a2a.listSkillsForRole':         return this._ai.a2aListSkillsForRole(params.role ?? metadata, metadata);
            case 'a2a.listResourcesForRole':      return this._ai.a2aListResourcesForRole(params.role ?? metadata, metadata);
            case 'a2a.listPromptsForRole':        return this._ai.a2aListPromptsForRole(params.role ?? metadata, metadata);
            case 'a2a.listGrantsForRole':         return this._ai.a2aListGrantsForRole(params.role ?? metadata, metadata);
            case 'a2a.listGrantOptions':          return this._ai.a2aListGrantOptions(params, metadata);
            case 'a2a.checkGrant':                return this._ai.a2aCheckGrant(params, metadata);

            // ── A2A: approvals ─────────────────────────────────────────────────
            case 'a2a.getPendingApprovals':       return this._ai.a2aGetPendingApprovals(params.approvedBy, metadata);
            case 'a2a.getApproval':               return this._ai.a2aGetApproval(params.approvalId, metadata);
            case 'a2a.approveTask':               return this._ai.a2aApproveTask(params.approvalId, params.reviewedBy, params.reviewNote, metadata);
            case 'a2a.rejectTask':                return this._ai.a2aRejectTask(params.approvalId, params.reviewedBy, params.reviewNote, metadata);

            // ── A2A: conversations ─────────────────────────────────────────────
            case 'a2a.createConversation':        return this._ai.a2aCreateConversation(params.username, params.agentName, params.skill, params.code, metadata);
            case 'a2a.getConversation':           return this._ai.a2aGetConversation(params.id, metadata);
            case 'a2a.getConversationByCode':     return this._ai.a2aGetConversationByCode(params.code, metadata);
            case 'a2a.insertExchange':            return this._ai.a2aInsertExchange(params, metadata);
            case 'a2a.getExchange':               return this._ai.a2aGetExchange(params.exchangeId, metadata);
            case 'a2a.updateExchange':            return this._ai.a2aUpdateExchange(params.exchangeId, params.patch, metadata);
            case 'a2a.removeExchange':            return this._ai.a2aRemoveExchange(params.exchangeId, metadata);
            case 'a2a.removeConversation':         return this._ai.a2aRemoveConversation(params.id, metadata);
            case 'a2a.searchConversations':        return this._ai.a2aSearchConversations(params, metadata);
            case 'a2a.searchExchanges':            return this._ai.a2aSearchExchanges(params, metadata);
            case 'a2a.saveExchangeTrace':          return this._ai.a2aSaveExchangeTrace(params, metadata);
            case 'a2a.getExchangeTrace':           return this._ai.a2aGetExchangeTrace(params.exchangeId, metadata);
            case 'a2a.listExchangeTracesByConversationId':   return this._ai.a2aListExchangeTracesByConversationId(params.conversationId, metadata);
            case 'a2a.listExchangeTracesByTaskId':  return this._ai.a2aListExchangeTracesByTaskId(params.taskId, metadata);
            case 'a2a.removeExchangeTrace':        return this._ai.a2aRemoveExchangeTrace(params.exchangeId, metadata);

            // ── LLM ────────────────────────────────────────────────────────────
            case 'llm.listPrices':                return this._ai.llmListPrices(metadata);
            case 'llm.getPrice':                  return this._ai.llmGetPrice(params.adapterId, params.model, metadata);
            case 'llm.setPrice':                  return this._ai.llmSetPrice(params.adapterId, params.model, params.price, metadata);
            case 'llm.retirePrice':               return this._ai.llmRetirePrice(params.adapterId, params.model, params.effectiveFrom, metadata);
            case 'finops.listLimits':             return this._ai.finopsListLimits(metadata);
            case 'finops.getLimit':               return this._ai.finopsGetLimit(params.id, metadata);
            case 'finops.saveLimit':              return this._ai.finopsSaveLimit(params.id, params.limit, metadata);
            case 'finops.deleteLimit':            return this._ai.finopsDeleteLimit(params.id, metadata);
            case 'finops.limitStatus':            return this._ai.finopsLimitStatus(params.id, params.scopeId, metadata);
            case 'usage.list':                    return this._ai.usageList(params, metadata);
            case 'usage.get':                     return this._ai.usageGet(params.id, metadata);
            case 'usage.summary':                 return this._ai.usageSummary(params, metadata);
            case 'usage.mySummary':               return this._ai.usageMySummary(params, metadata);
            case 'usage.sessions':                return this._ai.usageSessions(params, metadata);
            case 'usage.sessionCost':             return this._ai.usageSessionCost(params.sessionId, metadata, { provider: params.provider === true });
            case 'memory.mySessions':             return this._ai.memoryMySessions(params, metadata);
            case 'memory.deleteMySession':        return this._ai.memoryDeleteMySession(params.sessionId, metadata);

            // ── Administration (phases 4–5): same capabilities as the HTTP API ──
            case 'admin.capabilities':            return this._ai.adminCapabilities(metadata);
            case 'admin.resilience':              return this._ai.adminResilience(metadata);
            case 'audit.list':                    return this._ai.auditList(params, metadata);
            case 'audit.get':                     return this._ai.auditGet(params.id, metadata);
            case 'feedback.submit':               return this._ai.feedbackSubmit(params, metadata);
            case 'feedback.list':                 return this._ai.feedbackList(params, metadata);
            case 'feedback.summary':              return this._ai.feedbackSummary(params, metadata);
            case 'prompts.list':                  return this._ai.promptsList(metadata);
            case 'prompts.get':                   return this._ai.promptsGet(params.name, metadata);
            case 'prompts.getVersion':            return this._ai.promptsGetVersion(params.name, params.version, metadata);
            case 'prompts.createVersion':         return this._ai.promptsCreateVersion(params.name, params, metadata);
            case 'prompts.setLabel':              return this._ai.promptsSetLabel(params.name, params.label, params.version, metadata);
            case 'prompts.removeLabel':           return this._ai.promptsRemoveLabel(params.name, params.label, metadata);
            case 'prompts.render':                return this._ai.promptsRender(params, metadata);
            case 'mcp.approveConnection':         return this._ai.mcpApproveConnection(params.name, metadata);
            case 'mcp.rejectConnection':          return this._ai.mcpRejectConnection(params.name, metadata);
            case 'mcp.toolHistory':               return this._ai.mcpToolHistory(params.toolName, metadata);
            case 'privacy.erasures':             return this._ai.privacyErasures(params ?? {}, metadata);
            case 'privacy.eraseUser':             return this._ai.privacyEraseUser(params.username, metadata);
            case 'admin.config.list':             return this._ai.runtimeConfigList(metadata);
            case 'admin.config.get':              return this._ai.runtimeConfigGet(params.section, metadata);
            case 'admin.config.set':              return this._ai.runtimeConfigSet(params.section, params.value, metadata, { expectedVersion: params.expectedVersion });
            case 'admin.config.reset':            return this._ai.runtimeConfigDelete(params.section, metadata, { expectedVersion: params.expectedVersion });
            case 'admin.config.history':          return this._ai.runtimeConfigHistory(params.section, metadata);
            case 'admin.config.rollback':         return this._ai.runtimeConfigRollback(params.section, params.version, metadata, { expectedVersion: params.expectedVersion });
            case 'security.guardrails.describe':  return this._ai.guardrailsDescribe(metadata);
            case 'batch.files.upload':            return this._ai.batchFileUpload(params, metadata);
            case 'batch.files.list':              return this._ai.batchFileList(params, metadata);
            case 'batch.files.get':               return this._ai.batchFileGet(params.fileId, metadata);
            case 'batch.files.delete':            return this._ai.batchFileDelete(params.fileId, metadata);
            case 'batch.files.content':           return this._ai.batchFileContent(params.fileId, metadata);
            case 'batch.create':                  return this._ai.batchCreate(params, metadata);
            case 'batch.list':                    return this._ai.batchList(params, metadata);
            case 'batch.get':                     return this._ai.batchGet(params.batchId, metadata);
            case 'batch.cancel':                  return this._ai.batchCancel(params.batchId, metadata);
            case 'tenant.residency.set':          return this._ai.tenantSetResidency(params.tenantId, { regions: params.regions }, metadata);
            case 'tenant.residency.reset':        return this._ai.tenantClearResidency(params.tenantId, metadata);
            case 'tenant.llm.key.baseUrl':        return this._ai.tenantSetLlmKeyBaseUrl(params.tenantId, params.adapterId, params.keyId, params.baseUrl ?? null, metadata);
            case 'tenant.llm.limits.set':         return this._ai.tenantSetLlmLimits(params.tenantId, params.adapterId, params.limits ?? null, metadata);
            case 'tenant.llm.limits.reset':       return this._ai.tenantClearLlmLimits(params.tenantId, params.adapterId, metadata);
            case 'account.llm.limits.set':        return this._ai.accountSetLlmLimits(params.accountId, params.adapterId, params.limits ?? null, metadata);
            case 'account.llm.limits.reset':      return this._ai.accountClearLlmLimits(params.accountId, params.adapterId, metadata);
            case 'tenant.llm.key.region':         return this._ai.tenantSetLlmKeyRegion(params.tenantId, params.adapterId, params.keyId, params.region ?? null, metadata);
            case 'tenant.guardrails.set':         return this._ai.tenantSetGuardrails(params.tenantId, params.policy, metadata);
            case 'tenant.guardrails.reset':       return this._ai.tenantClearGuardrails(params.tenantId, metadata);
            case 'tenant.network.set':            return this._ai.tenantSetNetwork(params.tenantId, { allowedCidrs: params.allowedCidrs }, metadata);
            case 'tenant.network.reset':          return this._ai.tenantClearNetwork(params.tenantId, metadata);
            case 'account.apikeys.list':          return this._ai.accountListApiKeys(params.accountId, params.username, metadata);
            case 'account.apikeys.create':        return this._ai.accountCreateApiKey(params.accountId, params.username, params, metadata);
            case 'account.apikeys.revoke':        return this._ai.accountRevokeApiKey(params.accountId, params.username, params.keyId, metadata);
            case 'account.apikeys.rotate':        return this._ai.accountRotateApiKey(params.accountId, params.username, params.keyId, params, metadata);
            case 'me.apikeys.list':               return this._ai.meListApiKeys(metadata);
            case 'me.apikeys.create':             return this._ai.meCreateApiKey(params, metadata);
            case 'me.apikeys.revoke':             return this._ai.meRevokeApiKey(params.keyId, metadata);
            case 'me.apikeys.rotate':             return this._ai.meRotateApiKey(params.keyId, params, metadata);
            case 'gateway.health.live':           return this._ai.health?.live() ?? { status: 'ok' };
            case 'gateway.health.ready':          return this._ai.health ? this._ai.health.ready() : { status: 'ok', checks: [] };

            case 'llm.call': {
                const { debug, ...request } = params;
                return this._ai.llmCall(request, metadata, { debug: debug === true });
            }
            // Text-to-speech over RPC: the audio comes back base64-encoded.
            case 'llm.speak': {
                const r = await this._ai.llmSpeak(params, metadata);
                return { audio: r.buffer.toString('base64'), contentType: r.contentType, usage: r.usage, latency: r.latency };
            }

            // ── Secure Data policy ─────────────────────────────────────────────
            case 'security.dataProtection.get':   return this._ai.secureDataGetPolicy(metadata);
            case 'security.dataProtection.set':   return this._ai.secureDataSetPolicy(params.policy ?? params, metadata);
            case 'security.dataProtection.reset': return this._ai.secureDataResetPolicy(metadata);
            case 'security.dataProtection.preview': return this._ai.secureDataPreview(params, metadata);
            case 'security.dataProtection.selfTest': return this._ai.secureDataRunSelfTests(params, metadata);
            case 'security.dataProtection.configurations.list':   return this._ai.secureDataListConfigurations(metadata);
            case 'security.dataProtection.configurations.get':    return this._ai.secureDataGetConfiguration(params.name, metadata);
            case 'security.dataProtection.configurations.create': return this._ai.secureDataCreateConfiguration(params, metadata);
            case 'security.dataProtection.configurations.update': return this._ai.secureDataUpdateConfiguration(params.name, params, metadata);
            case 'security.dataProtection.configurations.remove': return this._ai.secureDataRemoveConfiguration(params.name, metadata);
            case 'security.dataProtection.drafts.get':            return this._ai.secureDataGetDraft(params.name, metadata);
            case 'security.dataProtection.drafts.save':           return this._ai.secureDataSaveDraft(params.name, params, metadata);
            case 'security.dataProtection.drafts.remove':         return this._ai.secureDataRemoveDraft(params.name, metadata);
            case 'security.dataProtection.versions.list':         return this._ai.secureDataListVersions(params.name, { range: params.range }, metadata);
            case 'security.dataProtection.versions.get':          return this._ai.secureDataGetVersion(params.name, params.version, metadata);
            case 'security.dataProtection.versions.publish':      return this._ai.secureDataPublishVersion(params.name, params, metadata);
            case 'security.dataProtection.versions.retire':       return this._ai.secureDataRetireVersion(params.name, params.version, metadata);
            case 'security.dataProtection.tests.list':            return this._ai.secureDataListTests(params.name, { version: params.version }, metadata);
            case 'security.dataProtection.tests.create':          return this._ai.secureDataCreateTest(params.name, params.test ?? {}, metadata);
            case 'security.dataProtection.tests.update':          return this._ai.secureDataUpdateTest(params.name, params.id, params.test ?? {}, metadata);
            case 'security.dataProtection.tests.remove':          return this._ai.secureDataRemoveTest(params.name, params.id, metadata);
            case 'tenant.dataProtection.get':                     return this._ai.tenantGetDataProtection(params.tenantId, metadata);
            case 'tenant.dataProtection.set':                     return this._ai.tenantSetDataProtection(params.tenantId, params.ref ?? params, metadata);
            case 'tenant.dataProtection.reset':                   return this._ai.tenantClearDataProtection(params.tenantId, metadata);
            // MCP tool transformations
            case 'mcp.toolTransformations.configurations.list':   return this._ai.toolTransformationListConfigurations(metadata);
            case 'mcp.toolTransformations.configurations.get':    return this._ai.toolTransformationGetConfiguration(params.name, metadata);
            case 'mcp.toolTransformations.configurations.create': return this._ai.toolTransformationCreateConfiguration(params, metadata);
            case 'mcp.toolTransformations.configurations.update': return this._ai.toolTransformationUpdateConfiguration(params.name, params, metadata);
            case 'mcp.toolTransformations.configurations.remove': return this._ai.toolTransformationRemoveConfiguration(params.name, metadata);
            case 'mcp.toolTransformations.drafts.get':            return this._ai.toolTransformationGetDraft(params.name, metadata);
            case 'mcp.toolTransformations.drafts.save':           return this._ai.toolTransformationSaveDraft(params.name, params, metadata);
            case 'mcp.toolTransformations.drafts.remove':         return this._ai.toolTransformationRemoveDraft(params.name, metadata);
            case 'mcp.toolTransformations.versions.list':         return this._ai.toolTransformationListVersions(params.name, { range: params.range }, metadata);
            case 'mcp.toolTransformations.versions.get':          return this._ai.toolTransformationGetVersion(params.name, params.version, metadata);
            case 'mcp.toolTransformations.versions.publish':      return this._ai.toolTransformationPublishVersion(params.name, params, metadata);
            case 'mcp.toolTransformations.versions.retire':       return this._ai.toolTransformationRetireVersion(params.name, params.version, metadata);
            case 'mcp.toolTransformations.preview':               return this._ai.toolTransformationPreview(params, metadata);
            case 'mcp.toolTransformations.selfTest':              return this._ai.toolTransformationRunSelfTestsOfContent(params, metadata);
            case 'mcp.toolTransformations.versions.selfTest':     return this._ai.toolTransformationRunSelfTests(params.name, params.version, metadata);
            case 'mcp.toolTransformations.tests.list':            return this._ai.toolTransformationListTests(params.name, { version: params.version }, metadata);
            case 'mcp.toolTransformations.tests.create':          return this._ai.toolTransformationCreateTest(params.name, params.test ?? {}, metadata);
            case 'mcp.toolTransformations.tests.update':          return this._ai.toolTransformationUpdateTest(params.name, params.id, params.test ?? {}, metadata);
            case 'mcp.toolTransformations.tests.remove':          return this._ai.toolTransformationRemoveTest(params.name, params.id, metadata);
            case 'tenant.toolTransformation.get':                 return this._ai.tenantGetToolTransformation(params.tenantId, metadata);
            case 'tenant.toolTransformation.set':                 return this._ai.tenantSetToolTransformation(params.tenantId, params.ref ?? params, metadata);
            case 'tenant.toolTransformation.reset':               return this._ai.tenantClearToolTransformation(params.tenantId, metadata);

            // ── Status ─────────────────────────────────────────────────────────
            case 'gateway.getStatus':             return this._ai.getStatus?.() ?? { status: 'ok' };
            case 'gateway.getUserInfo':           return metadata;

            // ── Sessions ───────────────────────────────────────────────────────
            case 'gateway.listSessions':          return this._ai.listSessions(params, metadata);
            case 'gateway.getSession':            return this._ai.getSession(params.sessionId, metadata);
            case 'gateway.deleteSession':         return this._ai.deleteSession(params.sessionId, metadata);
            case 'gateway.cleanOrphanSessions':   return this._ai.cleanOrphanSessions(metadata);

            default: {
                const err    = new Error(`Unknown AiGateway method: "${method}"`);
                err._rpcCode = -32601;
                throw err;
            }
        }
    }

    async handle(msg, metadata = {}, { transport = 'rpc', correlationId } = {}) {
        // One RequestContext per RPC message (HTTP+SSE POST /rpc, WebSocket,
        // stdio): the correlation id comes from the transport (e.g. the POST's
        // X-Request-Id), else the message's own `correlationId`, else a new one.
        // It is echoed back on the response so the caller can correlate logs.
        const ctx = {
            correlationId: RequestContext.correlationIdFrom(correlationId ?? msg?.correlationId),
            transport,
            route: msg?.method ?? null,
        };
        const response = await RequestContext.run(ctx, () => this._handle(msg ?? {}, metadata));
        return { ...response, correlationId: ctx.correlationId };
    }

    async _handle({ id, method, params = {} }, metadata) {
        try {
            const result = await this.dispatch(method, params, metadata);
            return { id, result };
        } catch (err) {
            // err.code is a stable, machine-readable reason (e.g.
            // SENSITIVE_DATA_POLICY_VIOLATION) — only forwarded when set.
            // httpStatus/upstream (UpstreamError) let an RPC consumer react the
            // same way an HTTP one does — e.g. refresh its token on a 401.
            return {
                id,
                error: err.message,
                ...(err.code ? { code: err.code } : {}),
                ...(Number.isInteger(err.httpStatus) ? { httpStatus: err.httpStatus } : {}),
                ...(err.upstream ? { upstream: err.upstream } : {})
            };
        }
    }
};