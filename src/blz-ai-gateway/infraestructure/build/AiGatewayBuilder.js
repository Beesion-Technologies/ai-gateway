// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../application/helper/Log.js').get('AiGatewayBuilder');

const AuthorizationServiceBuilder   = require('./AuthorizationServiceBuilder.js');
const McpGatewayBuilder             = require('./McpGatewayBuilder.js');
const AgentGatewayBuilder           = require('./AgentGatewayBuilder.js');
const GatewayFactory                = require('./GatewayFactory.js');
const Helpers                       = require('@beesionllc/commons').Helpers;
const LlmProvider                   = require('../../application/core/LlmProvider.js');
const ClaudeAdapter                 = require('../output/llm/ClaudeAdapter.js');
const OpenAIAdapter                 = require('../output/llm/OpenAIAdapter.js');
const GeminiAdapter                 = require('../output/llm/GeminiAdapter.js');
const BlazedpathAdapter             = require('../output/llm/BlazedpathAdapter.js');
const OpenAiAudioAdapter             = require('../output/llm/OpenAiAudioAdapter.js');
const AzureOpenAiAdapter          = require('../output/llm/AzureOpenAiAdapter.js');
const ElevenLabsAdapter           = require('../output/llm/ElevenLabsAdapter.js');
const AiGateway                     = require('../../application/facade/AiGateway.js');
const ConversationService           = require('../../application/core/ConversationService.js');
const ExchangeTraceService          = require('../../application/core/ExchangeTraceService.js');
const Orchestrator                  = require('../../application/core/Orchestrator.js');
const AgentPipeline                 = require('../../application/pipeline/AgentPipeline.js');
const MessageParser                 = require('../../application/helper/MessageParser.js');
const SanitizerHandler              = require('../../application/pipeline/handlers/SanitizerHandler.js');
const ToxicityHandler               = require('../../application/pipeline/handlers/ToxicityHandler.js');
const EvaluatorHandler              = require('../../application/pipeline/handlers/EvaluatorHandler.js');
const ApprovalGateHandler           = require('../../application/pipeline/handlers/ApprovalGateHandler.js');
const PromptSanitizer               = require('../../application/pipeline/security/PromptSanitizer.js');
const ToxicityDetector              = require('../../application/pipeline/security/ToxicityDetector.js');
const ResponseEvaluator             = require('../../application/pipeline/security/ResponseEvaluator.js');
const McpConnectionsConfigParser    = require('./McpConnectionsConfigParser.js');
const TenantDomainResolver          = require('../../application/helper/TenantDomainResolver.js');
const UsageStage                    = require('../../application/core/usage/UsageStage.js');
const CostStage                     = require('../../application/core/finops/CostStage.js');
const AdmissionStage                = require('../../application/core/finops/AdmissionStage.js');
const CallerDirectory               = require('../../application/helper/CallerDirectory.js');
const CapabilityStage               = require('../../application/core/routing/CapabilityStage.js');
const createBatchExecutor           = require('../input/aiGateway/openai/OpenAiBatch.js');
const KnowledgeMcpServer            = require('../../application/core/knowledge/KnowledgeMcpServer.js');
const McpInProcessClient            = require('../output/mcpClient/McpInProcessClient.js');
const ResidencyStage                = require('../../application/core/residency/ResidencyStage.js');
const { validateRegions }           = require('../../application/core/residency/Residency.js');
const HealthService                 = require('../../application/core/health/HealthService.js');
const PrivacyService                = require('../../application/core/privacy/PrivacyService.js');
const AuditedFacade                 = require('../../application/core/audit/AuditedFacade.js');
const RateLimitRule                 = require('../../application/core/resilience/RateLimitRule.js');
const ResponseCacheService          = require('../../application/core/cache/ResponseCacheService.js');
const HealthChecks                  = require('./HealthChecks.js');
const { CredentialScopeStage }      = require('../../application/core/security/CredentialScope.js');
const { ModelAccessStage, ExternalAuthorization } = require('../../application/core/security/ModelAccess.js');
const RateLimitStage                = require('../../application/core/resilience/RateLimitStage.js');
const ToolLimitGuard                = require('../../application/core/resilience/ToolLimitGuard.js');
const ToolResultCache               = require('../../application/core/tools/ToolResultCache.js');
const ProviderCostReconciler        = require('../../application/core/usage/ProviderCostReconciler.js');
const StructuredOutputValidator     = require('../../application/core/llm/StructuredOutputValidator.js');
const { derive, PURPOSES }         = require('../../application/helper/KeyDerivation.js');
const { AccessPolicy }             = require('../../application/core/security/AccessPolicy.js');
const ModelDefaultsStage           = require('../../application/core/llm/ModelDefaultsStage.js');
const ProviderLimiter              = require('../../application/core/resilience/ProviderLimiter.js');
const BeesionLegacy                = require('../input/aiGateway/legacy/BeesionLegacy.js');
const RealtimeService              = require('../../application/core/realtime/RealtimeService.js');
const ToolPolicyEngine             = require('../../application/core/tools/ToolPolicyEngine.js');
const LlmRetryPolicy                = require('../../application/core/resilience/LlmRetryPolicy.js');
const ModelRouter                   = require('../../application/core/routing/ModelRouter.js');
const RouterStage                   = require('../../application/core/routing/RouterStage.js');
const { seedTenants, seedTenantDataProtection, seedTenantToolTransformation } = require('./TenantSeeder.js');
const ToolTransformationView = require('../../application/core/tools/ToolTransformationView.js');

/**
 * AiGatewayBuilder — constructs a fully wired AiGateway instance.
 *
 * SessionService is built once via GatewayFactory (singleton) and shared with
 * McpGatewayBuilder and AiGateway so all components resolve sessions from the
 * same ActiveSessionRepository instance.
 */
module.exports = class AiGatewayBuilder {

    /**
     * @param {object}  [opts={}]
     * @param {object}  [opts.factory]  - Pre-built GatewayFactory (takes precedence).
     * @param {object}  [opts.config]   - Raw config object.
     * @returns {Promise<AiGateway>}
     */
    async build({ factory, config } = {}) {

        // ── Resolve factory ───────────────────────────────────────────────────
        const gf = factory ?? new GatewayFactory({
            config: config ?? {},
            helpers: Helpers,
            mcpConnectionsConfigParser: new McpConnectionsConfigParser()
        });

        // Logging first, so everything built below already logs through it.
        gf.buildLogging?.();

        // ── Repositories via factory ──────────────────────────────────────────
        const conversationService    = new ConversationService(gf.buildConversation(), gf.buildExchange());
        const exchangeTraceService   = new ExchangeTraceService(gf.buildExchangeTrace());
        const traceRepository        = gf.buildTrace();
        const approvalRepository     = gf.buildApproval();
        const apiKeyRepository       = gf.buildApiKeyRepository();
        const authorizationService   = new AuthorizationServiceBuilder().build({ dbPrefix: 'A2A', factory: gf });

        // ── Authorization seed (config `authorization:`), merged into the repository
        const authorizationSeed = gf.buildAuthorizationSeed();
        if (authorizationSeed) {
            await authorizationService.load(authorizationSeed);
            log.info(`authorization seed loaded: ${authorizationSeed.permissions.length} permissions, ${authorizationSeed.roles.length} roles`);
        }

        // tenant/account are optional — only built when configured, so
        // deployments that don't use them (persistence.usecases.apiKey stays
        // 'flat') never need a security.apiKeyEncryptionSecret.
        const tenantService  = gf.hasUsecase('tenant')  ? gf.buildTenantService()  : null;
        const accountService = gf.hasUsecase('account') ? gf.buildAccountService() : null;
        // Available to buildAuthenticationForTransport() below (via startTransports)
        // so authentication.adapter = 'account-apikey' can resolve callers.
        gf.setAccountService(accountService);

        // Optional declarative bootstrap — pre-creates Tenants/Accounts/llms/
        // users from config.tenants so a fresh deployment starts configured.
        // Additive-only and safe to re-run on every restart (see TenantSeeder).
        // Reads gf.config (the $VAR-resolved config), not the raw `config`
        // param — tenants[].llms[].apiKey holds an unresolved "$VAR" placeholder
        // in the raw object; only GatewayFactory's resolveEnvDeep pass resolves it.
        if (tenantService && accountService && gf.config?.tenants) {
            await seedTenants(gf.config.tenants, tenantService, accountService);
            // Their keys are re-applied on every startup: the UI warns before generating one for them.
            accountService.setConfigUsernames(gf.config.tenants
                .flatMap(t => t?.accounts ?? []).flatMap(a => a?.users ?? [])
                .filter(u => u?.username && u.apikey).map(u => u.username));
        }

        // Resolves metadata.origin.username -> Tenant.domains for filtering
        // MCP/Agent/Skill/LLM listings (see TenantDomainResolver). Deps default
        // to undefined when tenant/account aren't configured, in which case
        // resolveDomains() always returns null — "don't filter".
        const tenantDomainResolver = new TenantDomainResolver({ accountService, tenantService });

        // ── SessionService — singleton shared across all components ───────────
        const sessionService = gf.buildSessionService();

        // ── LLM provider ──────────────────────────────────────────────────────
        // Only the most common providers are wired in here. Any other adapter
        // (Cohere, Groq, Mistral, OpenRouter, HuggingFace, Whisper, Kokoro,
        // Moondream, Nllb, or a new one) can live in its own package/repo and
        // be added after build() via aiGateway.llmRegisterAdapter(new X()) —
        // an open/closed extension point, see LlmProvider.register().
        const llmProvider = new LlmProvider();
        // LLMs / models out of service (llmAvailability; also a runtime config section).
        llmProvider.setDisabled(gf.config?.llmAvailability ?? {});
        llmProvider.register(new ClaudeAdapter());
        llmProvider.register(new OpenAIAdapter());
        llmProvider.register(new GeminiAdapter());
        llmProvider.register(new BlazedpathAdapter());
        llmProvider.register(new OpenAiAudioAdapter());
        // Azure OpenAI (llmAdapters.azureOpenAi): chat, embeddings, images, STT and TTS on the resource's deployments.
        if (gf.config?.llmAdapters?.azureOpenAi) llmProvider.register(new AzureOpenAiAdapter(gf.config.llmAdapters.azureOpenAi));
        // ElevenLabs (llmAdapters.elevenLabs): realtime voice with ElevenLabs Agents (one per channel) and TTS.
        if (gf.config?.llmAdapters?.elevenLabs) llmProvider.register(new ElevenLabsAdapter(gf.config.llmAdapters.elevenLabs));
        // Models added at runtime through the API, on top of each adapter's card
        // (persistence.usecases.llmModel). Throws if they can't be read: the
        // OpenAI-compatible endpoint resolves the LLM from the model, so the
        // gateway must not start with an incomplete model catalog.
        const llmModelService = await gf.buildLlmModelService({ llmProvider });

        // ── Pipeline ──────────────────────────────────────────────────────────
        const pipeline      = new AgentPipeline();
        const messageParser = new MessageParser();

        // ── Adapters via factory ──────────────────────────────────────────────
        const telemetry   = await gf.buildTelemetry();
        // NOT currently invoked anywhere in the live request path — no transport
        // adapter calls authAdapter.isAllowed()/.authenticate(), and Orchestrator
        // doesn't accept it as a constructor param (see below). The only live,
        // enforced authorization today is AuthorizationService.isToolAllowed/
        // isSkillAllowed, called directly from Orchestrator via metadata.origin.roles.
        // Built and exposed on aiGateway.authAdapter (below) for future wiring —
        // configuring auth.adapter: jwt-oidc/opa today has no runtime effect.
        // Circuit breaker state per provider, read at every metric export.
        telemetry.observeGauge?.('circuit.state', () => llmProvider.circuitStates());
        const authAdapter = gf.buildAuthorization({ authorizationService });
        const eventBus    = gf.buildEventBus();

        // Secure Data — PII/secrets protection on every LLM call. The policy
        // lives in SecureDataPolicyService (config value as initial/fallback,
        // overridable at runtime through the API, shared by every replica), so
        // the guard is always built and decides per call whether protection
        // is on. init() throws on an invalid policy so the gateway never
        // starts believing it's protected when it isn't.
        const secureDataPolicyService = await gf.buildSecureDataPolicyService();
        const secureDataGuard = gf.buildSecureDataGuard({ policyService: secureDataPolicyService, traceRepository, telemetry });
        if (tenantService && gf.config?.tenants) {
            await seedTenantDataProtection(gf.config.tenants, tenantService, secureDataPolicyService);
        }

        // ── Core infrastructure ───────────────────────────────────────────────
        // Tool/skill authorization in the core (AccessPolicy): McpGateway.callTool and
        // AgentGateway.sendTask apply it themselves, whoever calls them.
        const externalAuthorization = new ExternalAuthorization(authAdapter, { enforce: gf.config?.auth?.enforce === true });
        const accessPolicy = new AccessPolicy({ authorizationService, externalAuthorization, telemetry, strictApiKeys: AccessPolicy.strictApiKeys(gf.config) });
        const mcpGateway   = await new McpGatewayBuilder().build({ factory: gf, sessionService, accessPolicy });
        const agentGateway = await new AgentGatewayBuilder().build({ factory: gf, accessPolicy });

        // MCP tool transformations per Tenant: configurations with
        // immutable versions, one assigned per Tenant (none: no transformation). Drafts are
        // checked against the tools registered right now.
        const toolTransformationService = await gf.buildToolTransformationService({
            toolsProvider: async () => (await mcpGateway.searchTools({ limit: 100000 })).tools ?? [],
        });
        if (tenantService && gf.config?.tenants) {
            await seedTenantToolTransformation(gf.config.tenants, tenantService, toolTransformationService);
        }
        // Where it applies: the facade (list/search/get/call) and Orchestrator.callTool, both
        // translating to original names before McpGateway — RBAC, limits and policies stay on originals.
        const toolTransformationView = toolTransformationService
            ? new ToolTransformationView({ service: toolTransformationService, getTool: (name) => mcpGateway.getTool(name) })
            : null;

        // ── Orchestrator ──────────────────────────────────────────────────────
        // authAdapter/eventBus are deliberately NOT passed here — Orchestrator's
        // constructor doesn't accept them, and passing unused params previously
        // made this look wired when it wasn't. Both are exposed on aiGateway
        // instead, below.
        const orchestrator = new Orchestrator({
            llmProvider,
            apiKeyRepository,
            traceRepository,
            approvalRepository,
            agentGateway,
            mcpGateway,
            pipeline,
            messageParser,
            authorizationService,
            telemetry,
            secureDataGuard,
            accessPolicy,
        });

        // Usage records (persistence.usecases.usage) — optional. The `usage`
        // stage must stay the last one added to the pipeline: it records what
        // every other stage contributed (cost, cache, fallback…).
        // Cost of each call (card prices + persistence.usecases.llmPrice) — before `usage`, which records it.
        const priceCatalog = await gf.buildPriceCatalog({ llmProvider });
        orchestrator.llmCallPipeline.addStage(new CostStage(priceCatalog, telemetry));
        // Scopes of managed account API keys (models, routes) — before anything else runs.
        orchestrator.llmCallPipeline.addStage(new CredentialScopeStage());
        // Model RBAC (permissions with `models`) + the external auth.adapter when auth.enforce: true.
        orchestrator.llmCallPipeline.addStage(new ModelAccessStage({ authorizationService, external: externalAuthorization, accessPolicy }));
        // Budgets and quotas (finops.limits / persistence.usecases.finopsLimit). After `cost` so
        // its reconcile sees the real cost, before `usage` so the record gets tenant/account.
        // Retries and timeouts of every provider call (routing.defaults / routing.policies).
        orchestrator.llmCallPipeline.setRetryPolicy(new LlmRetryPolicy(gf.config?.routing ?? {}));
        // Virtual models (routing.models): the router stage goes first, so every later
        // stage sees a real model; the pipeline falls back through the candidates.
        const modelRouter = new ModelRouter(gf.config?.routing?.models ?? {}, { llmProvider });
        let routerStage = null;
        const runtimeOn = gf.runtimeConfigEnabled; // routing/rate limits/cache/guardrails editable at runtime
        if (modelRouter.size || runtimeOn) {
            llmProvider.setVirtualModels(modelRouter.definitions());
            routerStage = new RouterStage(modelRouter);
            orchestrator.llmCallPipeline.setRouter(modelRouter).setEventBus(eventBus).addStage(routerStage);
        }
        // Model capabilities (card models[].capabilities): after the router, so it checks the real
        // model and narrows a virtual model's candidates to the ones that can do the job.
        orchestrator.llmCallPipeline.addStage(new CapabilityStage(llmProvider));
        // Documents (PDF, .docx, text) → text on the gateway for models without the `file` capability
        // (documents.extract), before Secure Data so the text is protected; before the memory, so a
        // conversation stores the text and not the binary.
        const documentStage = gf.buildDocumentExtractionStage({ llmProvider, telemetry });
        if (documentStage) orchestrator.llmCallPipeline.addStage(documentStage);
        // Structured outputs (structuredOutputs.validate): replies checked against response_format, retried with feedback.
        const structuredOutputs = StructuredOutputValidator.from(gf.config?.structuredOutputs);
        if (structuredOutputs) orchestrator.llmCallPipeline.setStructuredOutputs(structuredOutputs);
        const callerDirectory = new CallerDirectory({ accountService });
        routerStage?.setCallerDirectory(callerDirectory);
        // Rate limits / quotas on MCP tool calls (toolLimits.rules), checked by McpGateway.callTool.
        const toolLimits = gf.buildToolLimits();
        let toolLimitGuard = null;
        if (toolLimits) {
            toolLimitGuard = new ToolLimitGuard({ ...toolLimits, callerDirectory, telemetry });
            mcpGateway.setToolLimits(toolLimitGuard);
        }
        // Tool policies (toolPolicies): business rules of tools enforced by the gateway on every path.
        const toolPolicies = (gf.config?.toolPolicies || gf.runtimeConfigEnabled) ? new ToolPolicyEngine(gf.config?.toolPolicies ?? {}, { telemetry }) : null;
        if (toolPolicies) mcpGateway.setToolPolicies(toolPolicies);
        // Cache of read-only tool results (toolCache.rules; runtime config section too).
        const toolCache = gf.buildToolResultCache({ callerDirectory, toolPolicies, telemetry, force: gf.runtimeConfigEnabled });
        if (toolCache) mcpGateway.setToolCache(toolCache);
        // Data residency (Tenant.residency / security.residency.regions): after the router and
        // capabilities (narrows the candidates to models served in an allowed region); the key's
        // region is checked when the pipeline picks it.
        const defaultRegions = gf.config?.security?.residency?.regions ? validateRegions(gf.config.security.residency.regions) : null;
        let residencyStage = null;
        if (tenantService || defaultRegions?.length) {
            residencyStage = new ResidencyStage({
                llmProvider, callerDirectory, defaultRegions,
                tenantLookup: tenantService ? (tenantId) => tenantService.get(tenantId) : null,
            });
            orchestrator.llmCallPipeline.addStage(residencyStage);
        }
        // Exact response cache (cache.rules + persistence.usecases.responseCache) — inside the
        // pipeline, after Secure Data protect: the key and the stored value are the protected forms.
        // Content guardrails (guardrails.policies): after Secure Data protect, before restore.
        const contentGuard = gf.buildContentGuard({
            force: runtimeOn,
            traceRepository, telemetry,
            tenantLookup: accountService && tenantService
                ? async (username) => { const a = await accountService.getByUsername(username); return a ? tenantService.get(a.tenantId) : null; }
                : null,
            // mcpServers.<x>.guardrails: inherit | off | strict — applied to the results of that connection's tools.
            toolMode: async (toolName) => {
                const tool = await mcpGateway.getTool(toolName);
                const connection = tool?.annotations?.connection ? await mcpGateway.getConnection(tool.annotations.connection) : null;
                return connection?.guardrails ?? 'inherit';
            },
        });
        if (contentGuard) orchestrator.llmCallPipeline.setContentGuard(contentGuard);
        const responseCache = gf.buildResponseCache({ callerDirectory, telemetry, force: runtimeOn });
        if (responseCache) orchestrator.llmCallPipeline.setResponseCache(responseCache);
        // Server-side conversation memory (memory extension / X-Session-Id): before rate limits and
        // admission, so their token estimate counts the history that goes with the call.
        const memoryStage = gf.buildConversationMemoryStage({ telemetry });
        if (memoryStage) orchestrator.llmCallPipeline.addStage(memoryStage);
        // Attribution tags (`session`, `internal`) on the usage record; `internal` only for these roles.
        orchestrator.llmCallPipeline.setUsageTags({ internalRoles: gf.config?.security?.internalUsageRoles ?? [] });
        // Parameters applied when the caller doesn't send them, per LLM / model / virtual model, and
        // OpenAI prompt caching (modelDefaults; runtime config section). After the router and the memory.
        // Always on: it also namespaces a client's own prompt_cache_key per caller.
        const modelDefaultsStage = new ModelDefaultsStage(gf.config?.modelDefaults ?? {});
        orchestrator.llmCallPipeline.addStage(modelDefaultsStage);
        // Per-consumer rate limits (rateLimits.rules) — before FinOps admission: cheaper to refuse here.
        const rateLimits = gf.buildRateLimits({ force: runtimeOn });
        let rateLimitStage = null;
        if (rateLimits) {
            rateLimitStage = new RateLimitStage({ ...rateLimits, callerDirectory, telemetry });
            orchestrator.llmCallPipeline.addStage(rateLimitStage);
        }
        // Provider-side limits (providerLimits): RPM/TPM per LLM / model / key, cluster-wide.
        const providerLimiter = gf.buildProviderLimiter({ telemetry, force: runtimeOn });
        if (providerLimiter) orchestrator.llmCallPipeline.setProviderLimiter(providerLimiter);
        // How much each Tenant may use of each LLM (limits on the Tenant's LLM entries), per candidate.
        const tenantLlmLimiter = tenantService
            ? gf.buildTenantLlmLimiter({
                tenantLookup: (tenantId) => tenantService.get(tenantId),
                accountLookup: accountService ? (accountId) => accountService.get(accountId) : null,
                callerDirectory, telemetry,
            })
            : null;
        if (tenantLlmLimiter) orchestrator.llmCallPipeline.setTenantLlmLimiter(tenantLlmLimiter);
        const limitService = await gf.buildLimitService();
        // Also installed without limits when there are accounts: it identifies the caller's
        // tenant/account at call time (usage record, `tenant` label of gateway.llm.cost_usd).
        if (limitService || accountService) {
            const admissionStage = new AdmissionStage({
                limitService,
                callerDirectory,
                priceCatalog,
                llmProvider,
                telemetry,
                eventBus,
                failMode: gf.config?.finops?.failMode ?? 'open',
            });
            orchestrator.llmCallPipeline.addStage(admissionStage);
            // Budget/quota utilization per limit (global, tenant, agent) as a gauge read at export.
            if (limitService) telemetry.observeGauge?.('finops.utilization', () => admissionStage.utilizations());
        }
        const usageService = await gf.buildUsageService({ accountService, telemetry });
        if (usageService) orchestrator.llmCallPipeline.addStage(new UsageStage(usageService));

        // ── AiGateway — pure facade ───────────────────────────────────────────
        const aiGateway = new AiGateway({
            mcpGateway,
            agentGateway,
            orchestrator,
            authorizationService,
            conversationService,
            exchangeTraceService,
            sessionService,
            tenantService,
            accountService,
            tenantDomainResolver,
            secureDataPolicyService,
            secureDataGuard,
            llmModelService,
            usageService,
            priceCatalog,
            limitService,
        });

        aiGateway.eventBus = eventBus;
        aiGateway.telemetry = telemetry;
        aiGateway.authAdapter = authAdapter;
        aiGateway.secureDataGuard = secureDataGuard;
        aiGateway.toolTransformations = toolTransformationService;
        aiGateway.toolTransformationView = toolTransformationView;
        orchestrator.setToolTransformationView(toolTransformationView);
        aiGateway._contentGuard = contentGuard;
        aiGateway._guardrailsAdminRoles = gf.config?.security?.guardrailsAdminRoles ?? null;
        aiGateway._userRoleAdminRoles = gf.config?.security?.userRoleAdminRoles ?? null;
        aiGateway._apiKeyAdminRoles = gf.config?.security?.apiKeyAdminRoles ?? null;
        aiGateway._networkAdminRoles = gf.config?.security?.networkAdminRoles ?? null;
        aiGateway._residencyAdminRoles = gf.config?.security?.residencyAdminRoles ?? null;
        aiGateway.residencyStage = residencyStage;
        aiGateway.tenantLlmLimiter = tenantLlmLimiter;
        aiGateway._mcpApproverRoles = gf.config?.security?.mcpApproverRoles ?? null;
        // OAuth 2.1 protected-resource metadata (MCP authorization spec, RFC 9728): security.oauth.
        const oauth = gf.config?.security?.oauth;
        aiGateway.oauthResourceMetadata = oauth?.resource
            ? { resource: oauth.resource, authorization_servers: [].concat(oauth.authorizationServers ?? []), bearer_methods_supported: ['header'], scopes_supported: oauth.scopes ?? undefined }
            : null;
        // MCP registry: tool poisoning with the default guardrail policy's tool_description
        // rules, and an event + metric whenever a tool's description/schema changes.
        mcpGateway.setRegistry({
            inspector: contentGuard ? (tools) => contentGuard.inspectToolDescriptions(tools) : null,
            onToolChanged: (change) => {
                eventBus?.emit?.('gateway.mcp.tool_changed', change);
                try { telemetry?.recordMetric('mcp.tool_changed', 1, { connection: change.connection }); } catch { /* never breaks */ }
            },
            flaggedNeedsApproval: Boolean(gf.config?.security?.mcpApproverRoles?.length),
        });
        aiGateway._externalAuthorization = externalAuthorization;
        // Beesion legacy contract (compatibility.beesionLegacy, DEPRECATED): validated here, served by the
        // HTTP adapter; also a runtime config section (default chat/stt/tts models and voice per provider).
        BeesionLegacy.normalize(gf.config?.compatibility?.beesionLegacy ?? null);
        aiGateway.beesionLegacy = gf.config?.compatibility?.beesionLegacy ?? null;
        // Runtime config (persistence.usecases.runtimeConfig): the same validation as at startup,
        // applied to the running components; stored values win over the config file's.
        aiGateway.runtimeConfig = await gf.buildRuntimeConfigStore({ sections: {
            toolCache: {
                fromConfig: gf.config?.toolCache ?? { rules: [] },
                validate: (raw) => { ToolResultCache.normalize(raw ?? {}); return raw ?? { rules: [] }; },
                apply: (v) => toolCache?.setConfig(v),
            },
            llmAvailability: {
                fromConfig: gf.config?.llmAvailability ?? { adapters: [], models: [] },
                validate: (raw) => LlmProvider.normalizeAvailability(raw ?? {}),
                apply: (v) => llmProvider.setDisabled(v),
            },
            beesionLegacy: {
                fromConfig: gf.config?.compatibility?.beesionLegacy ?? { enabled: false },
                validate: (raw) => {
                    try { BeesionLegacy.normalize(raw ?? { enabled: false }); } catch (err) { throw Object.assign(new Error(err.message), { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' }); }
                    return raw ?? { enabled: false };
                },
                apply: (v) => { aiGateway.beesionLegacy = v; },
            },
            'routing.models': {
                fromConfig: gf.config?.routing?.models ?? {},
                validate: (raw) => {
                    const models = raw ?? {};
                    new ModelRouter(models, { llmProvider }); // throws on an invalid definition
                    for (const name of Object.keys(models)) {
                        const real = llmProvider.resolveModel(name);
                        if (real && !real.virtual) throw Object.assign(new Error(`virtual model "${name}" has the id of a model of LLM "${real.adapterId}"`), { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
                    }
                    return models;
                },
                apply: (models) => modelRouter.setModels(models),
            },
            rateLimits: {
                fromConfig: gf.config?.rateLimits ?? { rules: [] },
                validate: (raw) => ({ rules: RateLimitRule.normalize(raw?.rules ?? []), failMode: raw?.failMode === 'closed' ? 'closed' : 'open' }),
                apply: (v) => rateLimitStage?.setRules(v.rules, v.failMode),
            },
            cache: {
                fromConfig: gf.config?.cache ?? { rules: [] },
                validate: (raw) => { ResponseCacheService.normalizeRules(raw?.rules ?? []); return raw ?? { rules: [] }; },
                apply: (v) => responseCache?.setConfig(v),
            },
            providerLimits: {
                fromConfig: gf.config?.providerLimits ?? { rules: [] },
                validate: (raw) => ProviderLimiter.normalize(raw ?? {}),
                apply: (v) => providerLimiter?.setConfig(v),
            },
            toolPolicies: {
                fromConfig: gf.config?.toolPolicies ?? { rules: [] },
                validate: (raw) => { ToolPolicyEngine.normalize(raw ?? {}); return raw ?? { rules: [] }; },
                apply: (v) => toolPolicies?.setConfig(v),
            },
            modelDefaults: {
                fromConfig: gf.config?.modelDefaults ?? {},
                validate: (raw) => ModelDefaultsStage.normalize(raw ?? {}),
                apply: (v) => modelDefaultsStage?.setConfig(v),
            },
            guardrails: {
                fromConfig: gf.config?.guardrails ?? { policies: {} },
                validate: (raw) => { contentGuard?.compile(raw?.policies ?? {}, raw?.default ?? null); return raw ?? { policies: {} }; },
                apply: (v) => contentGuard?.setPolicies(v.policies ?? {}, v.default ?? null),
            },
        } });

        // What this deployment has enabled (GET /admin/capabilities) — the console shows only that.
        const cfgOf = gf.config ?? {};
        aiGateway.capabilities = () => ({
            api: ['/v1/chat/completions', '/v1/embeddings', '/v1/audio/transcriptions', '/v1/images/generations', '/v1/responses', '/v1/messages', '/v1/models', '/llm/call'],
            tenants: Boolean(tenantService), accounts: Boolean(accountService), managedApiKeys: Boolean(accountService),
            usage: Boolean(usageService), prices: true, finopsLimits: Boolean(limitService),
            rateLimits: Boolean(rateLimitStage), toolLimits: toolLimitGuard?.size ?? 0, toolPolicies: toolPolicies?.size ?? 0, toolCache: toolCache?.size ?? 0, structuredOutputValidation: structuredOutputs ? { retries: structuredOutputs.retries, onFailure: structuredOutputs.onFailure } : null, virtualModels: modelRouter.size, modelDefaults: modelDefaultsStage?.size ?? 0, providerLimits: providerLimiter?.size ?? 0, tenantLlmLimits: Boolean(tenantLlmLimiter), accountLlmLimits: Boolean(tenantLlmLimiter && accountService), conversationMemory: Boolean(memoryStage), realtime: Boolean(gf.config?.transports?.realtime),
            cache: { exact: Boolean(responseCache), semantic: Boolean(cfgOf.cache?.semantic?.enabled) },
            guardrails: contentGuard ? { policies: contentGuard.policyNames, default: contentGuard.defaultPolicy } : null,
            secureData: true,
            // MCP tool transformations: configurations and versions; assigned per Tenant (needs tenants).
            toolTransformations: { perTenant: Boolean(tenantService) },
            // A2A registry: POST /a2a/connections/{name}/refresh, POST /a2a/agents/publish, DELETE /a2a/agents/{name}
            a2aRegistry: { refresh: true, publish: true, unregister: true },
            audit: Boolean(aiGateway.audit),
            prompts: Boolean(aiGateway.prompts),
            feedback: Boolean(aiGateway.feedback),
            batch: Boolean(aiGateway.batch),
            knowledge: aiGateway.knowledge ? { embeddingModel: cfgOf.knowledge?.embeddingModel ?? null } : null,
            residency: residencyStage ? { defaultRegions: defaultRegions ?? [], perTenant: Boolean(tenantService) } : null,
            runtimeConfig: Boolean(aiGateway.runtimeConfig), runtimeConfigSections: aiGateway.runtimeConfig?.sectionNames ?? [],
            networkAllowLists: Boolean(cfgOf.security?.allowedCidrs?.length) || Boolean(tenantService),
            secretsProvider: cfgOf.security?.secrets?.provider ?? 'config',
            authAdapterEnforced: cfgOf.auth?.enforce === true,
            telemetry: { adapter: cfgOf.telemetry?.adapter ?? 'noop', prometheus: Boolean(cfgOf.telemetry?.prometheus?.enabled) },
        });

        // Right to erasure (DELETE /privacy/users/{username}) and the audit trail.
        aiGateway.privacy = new PrivacyService({
            conversationRepository: conversationService._conversationRepository,
            exchangeRepository: conversationService._exchangeRepository,
            exchangeTraceRepository: exchangeTraceService._exchangeTraceRepository,
            traceRepository,
            vaultRepository: secureDataGuard?._vaultRepository ?? null,
            usageRepository: usageService?._repository ?? null,
            accountService,
            adminRoles: gf.config?.security?.privacyAdminRoles ?? null,
            // Its own HKDF-derived salt, never the master secret (a dump of aliases says nothing about it).
            conversationMemory: memoryStage,
            salt: gf.config?.security?.apiKeyEncryptionSecret ? derive(gf.config.security.apiKeyEncryptionSecret, PURPOSES.PRIVACY_SALT).toString('hex') : '',
        });
        aiGateway.prompts = gf.buildPromptService(); // `prompt` on LLM requests
        aiGateway.conversationMemory = memoryStage; // null = memory extension refused (404)
        // Realtime voice (transports.realtime / realtime): sessions admitted and accounted through the pipeline.
        aiGateway.realtime = new RealtimeService({
            pipeline: orchestrator.llmCallPipeline,
            resolveModel: (model, md) => aiGateway.llmResolveModel(model, md),
            config: gf.config?.realtime ?? {},
            tenantOf: accountService ? async (username) => (username ? (await accountService.getByUsername(username))?.tenantId ?? null : null) : null,
            telemetry,
            // Gateway-run tools of a call (session.start.mcpTools): the ones the caller may call, schemas
            // without the arguments their tool policy injects; run through the facade (RBAC, limits, policies).
            toolCatalog: async (patterns, md) => {
                const rx = patterns.map(p => new RegExp(`^${p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
                const out = [];
                for (let offset = 0; ; offset += 200) {
                    const page = await aiGateway.mcpSearchTools({ limit: 200, offset }, md);
                    for (const t of page.tools ?? []) {
                        if (!rx.some(r => r.test(t.name)) || t.annotations?.enabled === false || t.annotations?.deleted) continue;
                        // Names seen through the caller's tool transformation: RBAC and policies use the original.
                        const original = t.annotations?.transformation?.originalName ?? t.name;
                        try { await accessPolicy.requireTool(original, md); } catch { continue; }
                        out.push({ name: t.name, description: t.description, inputSchema: toolPolicies ? toolPolicies.modelSchema(original, t.inputSchema) : t.inputSchema });
                    }
                    if (!page.tools?.length || offset + 200 >= (page.total ?? 0)) break;
                }
                return out;
            },
            callTool: (name, args, md) => aiGateway.mcpCallTool(name, args, md),
            endToolScope: (id) => toolPolicies?.endScope(id),
        });
        // GET /admin/resilience: breakers, local limiters, provider limits and key cooldowns of this replica.
        aiGateway.resilience = {
            readerRoles: gf.config?.security?.resilienceReaderRoles ?? null,
            status: async () => ({
                replica: { hostname: require('os').hostname(), pid: process.pid },
                ...llmProvider.resilienceStatus(),
                providerLimits: providerLimiter ? await providerLimiter.status() : [],
                keyCooldowns: apiKeyRepository?.keyCooldowns?.() ?? [],
            }),
        };
        aiGateway._secureDataVaultRepository = secureDataGuard?._vaultRepository ?? null;
        aiGateway.feedback = gf.buildFeedbackService({ usageRepository: usageService?._repository ?? null });
        // Estimated session costs → what the provider reported (ElevenLabs), as adjustment usage records.
        const reconcileCfg = ProviderCostReconciler.normalize(gf.config?.providerCostReconciliation ?? {});
        if (reconcileCfg.enabled) {
            if (!usageService || usageService._repository?.readable === false) {
                log.warn('providerCostReconciliation needs a readable usage store (persistence.usecases.usage: mongodb, clickhouse or memory) — off');
            } else {
                aiGateway.providerCostReconciler = new ProviderCostReconciler({
                    repository: usageService._repository, usage: usageService, pipeline: orchestrator.llmCallPipeline, config: reconcileCfg, telemetry,
                }).start();
            }
        }
        // Batch API: every line runs through this same facade (route openai.batch).
        aiGateway.batch = await gf.buildBatchService({ executor: createBatchExecutor(aiGateway) });
        if (aiGateway.batch && gf.config?.batch?.workers !== false) aiGateway.batch.start();
        // Knowledge / RAG: an in-process MCP server registered as the connection `knowledge`
        // — its tools get role authorization, domains, traces and tool_result guardrails like any other.
        aiGateway.knowledge = gf.buildKnowledgeService({
            tenantOf: async (md) => (await callerDirectory.resolve(md?.origin?.username)).tenantId,
            embed: async (texts, md, route) => {
                const model = gf.config.knowledge.embeddingModel;
                const target = await aiGateway.llmResolveModel(model, md);
                if (target.type !== 'embedding') throw new Error(`knowledge.embeddingModel "${model}" is not an embedding model`);
                const result = await aiGateway.llmEmbed({ llm: { id: target.adapterId, model: target.providerModel }, input: texts }, md, { route });
                return [...result.data].sort((a, b) => a.index - b.index).map(d => d.embedding);
            },
        });
        if (aiGateway.knowledge) {
            const knowledgeServer = new KnowledgeMcpServer(aiGateway.knowledge);
            mcpGateway.addTransport('inprocess', () => new McpInProcessClient(knowledgeServer));
            await mcpGateway.addConnection({
                name: 'knowledge', transport: 'inprocess', implements: ['tools'],
                description: 'Knowledge collections of your organization (search, list, ingest, delete)',
                ...(gf.config.knowledge.domain ? { domain: gf.config.knowledge.domain } : {}),
            });
        }
        aiGateway.audit = await gf.buildAuditService({ telemetry });
        if (aiGateway.audit) aiGateway.auditedMethods = AuditedFacade.install(aiGateway, aiGateway.audit);

        // Liveness/readiness (GET /health/live, /health/ready): one check per external dependency in use.
        aiGateway.health = new HealthService({
            service: gf.config?.telemetry?.serviceName ?? 'ai-gateway',
            checks: HealthChecks.fromConfig(gf.config, { endpointOf: (n, u) => gf._contentDetectionEndpoint(n, u) }),
        });
        // IP allow-lists for every transport (global + per Tenant) — read by startTransports().
        aiGateway.networkGuard = gf.buildNetworkGuard({
            tenantLookup: accountService && tenantService
                ? async (username) => { const a = await accountService.getByUsername(username); return a ? tenantService.get(a.tenantId) : null; }
                : null,
        });

        // ── Pipeline handlers ─────────────────────────────────────────────────
        aiGateway.a2aRegisterHandler('sanitizer',    new SanitizerHandler(new PromptSanitizer()));
        aiGateway.a2aRegisterHandler('toxicity',     new ToxicityHandler(new ToxicityDetector({ orchestrator })));
        aiGateway.a2aRegisterHandler('evaluator',    new EvaluatorHandler(new ResponseEvaluator({ orchestrator })));
        aiGateway.a2aRegisterHandler('approvalGate', new ApprovalGateHandler({ authorizationService, approvalRepository }));

        // ── Transports ────────────────────────────────────────────────────────
        await gf.startTransports(aiGateway, { sessionService });

        return aiGateway;
    }
};