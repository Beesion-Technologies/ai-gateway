// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../application/helper/Log.js').get('GatewayFactory');
const ShortCache = require('../../application/helper/ShortCache.js');
const { validateBaseUrl, normalizeAllowedHosts } = require('../../application/helper/BaseUrl.js');
const ToolResultCache = require('../../application/core/tools/ToolResultCache.js');

// ── Telemetry ─────────────────────────────────────────────────────────────────
const NoopTelemetryAdapter = require('./../output/telemetry/NoopTelemetryAdapter.js');
const OtelTelemetryAdapter = require('./../output/telemetry/OtelTelemetryAdapter.js');

// ── Authorization ──────────────────────────────────────────────────────────────
const YamlRbacAuthorizationAdapter = require('../input/authorization/YamlRbacAuthorizationAdapter.js');
const JwtOidcAuthorizationAdapter = require('../input/authorization/JwtOidcAuthorizationAdapter.js');
const OpaAuthorizationAdapter = require('../input/authorization/OpaAuthorizationAdapter.js');
const CompositeAuthorizationAdapter = require('../input/authorization/CompositeAuthorizationAdapter.js');

// ── Transports — AiGateway ────────────────────────────────────────────────────
const AiGatewayHttpAdapter = require('../input/aiGateway/AiGatewayHttpAdapter.js');
const AiGatewayHttpSseAdapter = require('../input/aiGateway/AiGatewayHttpSseAdapter.js');
const AiGatewayWebSocketAdapter = require('../input/aiGateway/AiGatewayWebSocketAdapter.js');
const AiGatewayMcpWrapper = require('../../application/facade/AiGatewayMcpWrapper.js');
const McpServerHttpSseAdapter = require('../input/mcpServer/McpServerHttpSseAdapter.js');
const McpServerWebSocketAdapter = require('../input/mcpServer/McpServerWebSocketAdapter.js');

// ── Transports — McpRestServer ────────────────────────────────────────────────
const McpServerHttpAdapter = require('../input/mcpServer/McpServerHttpAdapter.js');

// ── Transports — AgentServer ──────────────────────────────────────────────────
const AgentServerHttpAdapter = require('../input/agentServer/AgentServerHttpAdapter.js');
const AgentServerHttpSseAdapter = require('../input/agentServer/AgentServerHttpSseAdapter.js');
const AgentServerWebSocketAdapter = require('../input/agentServer/AgentServerWebSocketAdapter.js');

// ── Authentication (Auth A) ────────────────────────────────────────────────────
const AuthenticationLocalAdapter = require('../input/authentication/AuthenticationLocalAdapter.js');
const AuthenticationKeycloakAdapter = require('../input/authentication/AuthenticationKeycloakAdapter.js');
const AuthenticationKeycloakBasicAdapter = require('../input/authentication/AuthenticationKeycloakBasicAdapter.js');
const AuthenticationAzureAdAdapter = require('../input/authentication/AuthenticationAzureAdAdapter.js');
const AuthenticationOidcAdapter = require('../input/authentication/AuthenticationOidcAdapter.js');
const AuthenticationMockAdapter = require('../input/authentication/AuthenticationMockAdapter.js');
const AuthenticationAccountApiKeyAdapter = require('../input/authentication/AuthenticationAccountApiKeyAdapter.js');
const AuthenticationAnyOfAdapter = require('../input/authentication/AuthenticationAnyOfAdapter.js');

// ── Persistence — composite ───────────────────────────────────────────────────
const AuthorizationRepository = require('../output/repository/authorization/AuthorizationRepository.js');
const MongoDbMcpRepository = require('../output/repository/mcp/MongoDbMcpRepository.js');
const MemoryMcpRepository = require('../output/repository/mcp/MemoryMcpRepository.js');
const ApiKeyRepository = require('../output/repository/apikey/ApiKeyRepository.js');

// ── Session ───────────────────────────────────────────────────────────────────
const SessionService = require('../../application/core/SessionService.js');

// ── Events ────────────────────────────────────────────────────────────────────
const GatewayEventBus = require('./../output/events/GatewayEventBus.js');

// ── Persistence — document (base) ─────────────────────────────────────────────
const MongoDbDocumentRepository = require('./../output/repository/document/MongoDbDocumentRepository.js');
const MemoryDocumentRepository = require('./../output/repository/document/MemoryDocumentRepository.js');

// ── Persistence — approval ────────────────────────────────────────────────────
const RedisApprovalRepository = require('./../output/repository/approval/RedisApprovalRepository.js');
const MemoryApprovalRepository = require('./../output/repository/approval/MemoryApprovalRepository.js');

// ── Persistence — conversation ────────────────────────────────────────────────
const MongoDbConversationRepository = require('./../output/repository/conversation/MongoDbConversationRepository.js');
const MemoryConversationRepository = require('./../output/repository/conversation/MemoryConversationRepository.js');

// ── Persistence — tenant / account ────────────────────────────────────────────
const MongoDbTenantRepository = require('./../output/repository/tenant/MongoDbTenantRepository.js');
const MemoryTenantRepository = require('./../output/repository/tenant/MemoryTenantRepository.js');
const MongoDbAccountRepository = require('./../output/repository/account/MongoDbAccountRepository.js');
const MemoryAccountRepository = require('./../output/repository/account/MemoryAccountRepository.js');
const TenantAwareApiKeyRepository = require('./../output/repository/apikey/TenantAwareApiKeyRepository.js');
const ApiKeyCipher = require('../../application/helper/ApiKeyCipher.js');
const ApiKeyHasher = require('../../application/helper/ApiKeyHasher.js');
const TenantService = require('../../application/core/TenantService.js');
const AccountService = require('../../application/core/AccountService.js');

// ── Persistence — exchange ────────────────────────────────────────────────────
const MongoDbExchangeRepository = require('./../output/repository/exchange/MongoDbExchangeRepository.js');
const MemoryExchangeRepository = require('./../output/repository/exchange/MemoryExchangeRepository.js');

// ── Persistence — exchangeTrace ───────────────────────────────────────────────
const MongoDbExchangeTraceRepository = require('./../output/repository/exchangeTrace/MongoDbExchangeTraceRepository.js');
const MemoryExchangeTraceRepository = require('./../output/repository/exchangeTrace/MemoryExchangeTraceRepository.js');

// ── Persistence — session ─────────────────────────────────────────────────────
const RedisSessionRepository = require('./../output/repository/session/RedisSessionRepository.js');
const MemorySessionRepository = require('./../output/repository/session/MemorySessionRepository.js');

// ── Persistence — trace ───────────────────────────────────────────────────────
const RedisTraceRepository = require('./../output/repository/trace/RedisTraceRepository.js');
const MemoryTraceRepository = require('./../output/repository/trace/MemoryTraceRepository.js');

// ── LLM models added at runtime (OpenAI-compatible endpoint) ──
const RedisLlmModelRepository = require('./../output/repository/llmModel/RedisLlmModelRepository.js');
const MemoryLlmModelRepository = require('./../output/repository/llmModel/MemoryLlmModelRepository.js');
const RedisPubSubMessageProvider = require('./../output/messaging/RedisPubSubMessageProvider.js');
const RedisStreamsMessageProvider = require('./../output/messaging/RedisStreamsMessageProvider.js');
const MemoryUsageRepository = require('../output/repository/usage/MemoryUsageRepository.js');
const MongoDbUsageRepository = require('../output/repository/usage/MongoDbUsageRepository.js');
const ClickHouseUsageRepository = require('../output/repository/usage/ClickHouseUsageRepository.js');
const MessagingUsageRepository = require('../output/repository/usage/MessagingUsageRepository.js');
const UsageService = require('../../application/core/usage/UsageService.js');
const PriceCatalog = require('../../application/core/finops/PriceCatalog.js');
const MemoryPriceRepository = require('../output/repository/price/MemoryPriceRepository.js');
const RedisPriceRepository = require('../output/repository/price/RedisPriceRepository.js');
const MongoDbPriceRepository = require('../output/repository/price/MongoDbPriceRepository.js');
const LimitService = require('../../application/core/finops/LimitService.js');
const MemoryLimitRepository = require('../output/repository/limit/MemoryLimitRepository.js');
const MongoDbLimitRepository = require('../output/repository/limit/MongoDbLimitRepository.js');
const MemoryCounterStore = require('../output/repository/counter/MemoryCounterStore.js');
const RedisCounterStore = require('../output/repository/counter/RedisCounterStore.js');
const MemoryTokenBucketStore = require('../output/repository/ratelimit/MemoryTokenBucketStore.js');
const RedisTokenBucketStore = require('../output/repository/ratelimit/RedisTokenBucketStore.js');
const MemoryResponseCache = require('../output/repository/cache/MemoryResponseCache.js');
const RedisResponseCache = require('../output/repository/cache/RedisResponseCache.js');
const MemoryVectorStore = require('../output/repository/cache/MemoryVectorStore.js');
const BuiltinContentDetector = require('../output/guardrails/BuiltinContentDetector.js');
const RuntimeConfigStore = require('../../application/core/runtime/RuntimeConfigStore.js');
const AuditService = require('../../application/core/audit/AuditService.js');
const PromptService = require('../../application/core/prompts/PromptService.js');
const FeedbackService = require('../../application/core/feedback/FeedbackService.js');
const { MemoryFeedbackRepository, MongoDbFeedbackRepository } = require('../output/repository/feedback/FeedbackRepositories.js');
const { MemoryConversationMemoryRepository, MongoDbConversationMemoryRepository } = require('../output/repository/memory/ConversationMemoryRepositories.js');
const ConversationMemoryStage = require('../../application/core/memory/ConversationMemoryStage.js');
const DocumentExtractionStage = require('../../application/core/llm/DocumentExtractionStage.js');
const ProviderLimiter = require('../../application/core/resilience/ProviderLimiter.js');
const TenantLlmLimiter = require('../../application/core/resilience/TenantLlmLimiter.js');
const AiGatewayRealtimeAdapter = require('../input/realtime/AiGatewayRealtimeAdapter.js');
const BuiltinDocumentExtractor = require('../output/documents/BuiltinDocumentExtractor.js');
const BatchService = require('../../application/core/batch/BatchService.js');
const KnowledgeService = require('../../application/core/knowledge/KnowledgeService.js');
const { MemoryBatchRepository, MongoDbBatchRepository } = require('../output/repository/batch/BatchRepositories.js');
const { MemoryPromptRepository, MongoDbPromptRepository } = require('../output/repository/prompts/PromptRepositories.js');
const { MemoryAuditRepository, MongoDbAuditRepository, ClickHouseAuditRepository, MessagingAuditRepository } = require('../output/repository/audit/AuditRepositories.js');
const { MemoryRuntimeConfigRepository, RedisRuntimeConfigRepository, MongoDbRuntimeConfigRepository } = require('../output/repository/runtime/RuntimeConfigRepositories.js');
const HfClassifierDetector = require('../output/guardrails/HfClassifierDetector.js');
const ContentGuard = require('../../application/core/guardrails/ContentGuard.js');
const TransportSecurity = require('../input/TransportSecurity.js');
const NetworkGuard = require('../../application/core/security/NetworkGuard.js');
const QdrantVectorStore = require('../output/repository/cache/QdrantVectorStore.js');
const ResponseCacheService = require('../../application/core/cache/ResponseCacheService.js');
const RateLimitRule = require('../../application/core/resilience/RateLimitRule.js');
const ToolLimitGuard = require('../../application/core/resilience/ToolLimitGuard.js');
const LlmModelService = require('../../application/core/LlmModelService.js');

// ── Secure Data (PII / secrets protection on LLM calls) ───────────────────────
const RedisSecureDataVaultRepository = require('./../output/repository/secureDataVault/RedisSecureDataVaultRepository.js');
const MemorySecureDataVaultRepository = require('./../output/repository/secureDataVault/MemorySecureDataVaultRepository.js');
const RegexPiiDetector = require('./../output/pii/RegexPiiDetector.js');
const PresidioPiiDetector = require('./../output/pii/PresidioPiiDetector.js');
const PiiFilterChain = require('./../output/pii/PiiFilterChain.js');
const BuiltinSurrogateGenerator = require('./../output/pii/surrogate/BuiltinSurrogateGenerator.js');
const SecurityPolicy = require('../../application/helper/secureData/SecurityPolicy.js');
const SecureDataPolicyService = require('../../application/core/SecureDataPolicyService.js');
const SecureDataSelfTest = require('../../application/core/SecureDataSelfTest.js');
const DocumentSecureDataPolicyRepository = require('./../output/repository/secureDataPolicy/DocumentSecureDataPolicyRepository.js');
const DocumentSecureDataConfigurationRepository = require('./../output/repository/secureDataPolicy/DocumentSecureDataConfigurationRepository.js');
const DocumentSecureDataPolicyVersionRepository = require('./../output/repository/secureDataPolicy/DocumentSecureDataPolicyVersionRepository.js');
const DocumentSecureDataTestRepository = require('./../output/repository/secureDataPolicy/DocumentSecureDataTestRepository.js');
const SecureDataConfigurationService = require('../../application/core/SecureDataConfigurationService.js');
const ToolTransformationConfigurationService = require('../../application/core/tools/ToolTransformationConfigurationService.js');
const ToolTransformationService = require('../../application/core/tools/ToolTransformationService.js');
const TenantResolver = require('../../application/helper/TenantResolver.js');
const { validateRegion } = require('../../application/core/residency/Residency.js');
const SecureDataGuard = require('../../application/core/SecureDataGuard.js');
const AesCipher = require('../../application/helper/AesCipher.js');
const LayeredCipher = require('../../application/helper/LayeredCipher.js');
const OpenBaoTransitCipher = require('../output/secrets/OpenBaoTransitCipher.js');
const LoggingResolver = require('./LoggingResolver.js');

/**
 * GatewayFactory — single factory for ALL gateway adapters.
 *
 * Four axes: telemetry · auth (authorization) · events · persistence.
 * Config source is agnostic — pass any plain object from YAML, JSON, env vars or tests.
 *
 * ─── Config shape ─────────────────────────────────────────────────────────────
 *
 *   telemetry:
 *     adapter: noop | otel                     (default: noop)
 *     serviceName:    ai-gateway
 *     serviceVersion: 1.0.0
 *
 *   auth:
 *     ⚠️ NOT WIRED INTO THE LIVE REQUEST PATH — buildAuthorization() below builds
 *     the adapter and AiGatewayBuilder exposes it on aiGateway.authAdapter, but
 *     nothing calls .isAllowed()/.authenticate() on it. Real, enforced
 *     authorization is 100% AuthorizationService.isToolAllowed/isSkillAllowed,
 *     called directly by Orchestrator via metadata.origin.roles — changing
 *     `adapter` below has no runtime effect today.
 *     adapter: yaml-rbac                       (default — zero behaviour change)
 *           | jwt-oidc
 *           | opa
 *           | jwt-oidc+yaml-rbac
 *           | jwt-oidc+opa
 *     roleHeader:   x-gateway-role
 *     issuer:       https://keycloak/realms/prod
 *     audience:     ai-gateway
 *     roleClaim:    gateway_roles
 *     opaEndpoint:  http://opa:8181/v1/data/gateway/allow
 *     opaTimeoutMs: 3000
 *
 *   authentication:
 *     adapter: none | local | keycloak | keycloak-basic | azure-entra-id | oidc | mock | account-apikey
 *              (default: none = open access)
 *              Join two OR MORE with '+' — not limited to a pair — e.g.
 *              "keycloak+keycloak-basic+account-apikey" to accept a raw
 *              Bearer JWT (keycloak), Basic credentials exchanged for one
 *              (keycloak-basic — what Swagger UI's "Authorize" Basic field
 *              sends), and a personal Account API key, all on the same
 *              transport at once — a request is authenticated as soon as
 *              ANY ONE adapter in the list validates it (see
 *              AuthenticationAnyOfAdapter); it never requires more than one
 *              of them together. Note `keycloak` (raw Bearer) and
 *              `keycloak-basic` (Basic → password-grant → JWT) are
 *              different adapters for different client capabilities — a
 *              caller who already holds a JWT and sends it as
 *              `Authorization: Bearer <jwt>` needs `keycloak` in the list;
 *              `keycloak-basic` alone will reject that request (wrong
 *              scheme) and fall through to whatever's next. All named
 *              adapters read the SAME cfg block below — each just ignores
 *              the fields it doesn't need (keycloak's host/realm/clientId
 *              vs account-apikey's header), so no per-adapter namespacing.
 *
 *              `adapter` may ALSO be an array of per-adapter config blocks
 *              instead of a '+'-joined string — required whenever you need
 *              the SAME adapter name more than once with different fields,
 *              e.g. `local` configured for apikey, bearer, and basic all as
 *              interchangeable alternatives (a '+'-joined "local+local+local"
 *              can't do this — every name would read the same shared cfg
 *              and build identical adapters). Each list entry needs its own
 *              `name` (the adapter key from the table above) plus whatever
 *              fields that adapter needs; entries do NOT share fields with
 *              each other or with the rest of this block. Still resolves
 *              through AuthenticationAnyOfAdapter — any one entry validating
 *              is enough:
 *                adapter:
 *                  - name: local
 *                    type: apikey
 *                    header: X-Api-Key
 *                    value: $BLZ_AI_STATIC_APIKEY
 *                  - name: local
 *                    type: bearer
 *                    token: $BLZ_AI_STATIC_BEARER
 *                  - name: local
 *                    type: basic
 *                    username: $BLZ_AI_BASIC_USER
 *                    password: $BLZ_AI_BASIC_PASSWORD
 *
 *     # local — static credential, no IDP required
 *     type:     bearer | basic | apikey
 *     token:    xxx                            (bearer)
 *     username: xxx                            (basic)
 *     password: xxx                            (basic)
 *     header:   X-Api-Key                      (apikey)
 *     value:    xxx                            (apikey)
 *     principal:                               (optional — returned on success)
 *       sub:   my-service
 *       roles: [caller]
 *
 *     # keycloak — JWT signed by Keycloak, validated via JWKS
 *     host:        https://keycloak.example.com
 *     realm:       my-realm
 *     clientRoles: my-client-id               (optional — also merge client-level roles)
 *     cacheTtlMs:  600000                      (optional — JWKS cache TTL, default 10 min)
 *
 *     # azure-entra-id — JWT signed by Azure Entra ID v2, validated via JWKS
 *     tenantId:    xxxx-xxxx-xxxx-xxxx
 *     audience:    api://my-app-id            (optional — validate aud claim)
 *     cacheTtlMs:  600000                      (optional — JWKS cache TTL, default 10 min)
 *
 *     # oidc — JWT of any OpenID Connect provider, JWKS found by discovery
 *     issuer:      https://login.acme.com/      (required — iss of the tokens)
 *     audience:    api://ai-gateway             (optional — validate aud)
 *     rolesClaim:  realm_access.roles           (optional — dot path, default roles)
 *     discoveryUrl / algorithms / cacheTtlMs    (optional)
 *
 *     # mock — always valid, hardcoded principal (tests only)
 *     sub:   test-user
 *     roles: [admin, reader]
 *     # any additional claims are forwarded as-is in the principal
 *
 *     # account-apikey — per-Account-user personal API key (see tenants:
 *     # bootstrap below and AuthenticationAccountApiKeyAdapter). Requires
 *     # persistence.usecases.account to be configured. Resolves the caller
 *     # to a specific username (principal.sub) — unlike local's apikey type,
 *     # every user has their own key instead of one shared secret. Does not
 *     # replace JWT auth; meant for the transports/endpoints that don't
 *     # propagate a JWT identity today (e.g. transports.http.authentication
 *     # scoped just to /llm/call and friends).
 *     header: X-Api-Key                        (optional, default: X-Api-Key)
 *
 *   events:
 *     enabled: false | true
 *
 *   persistence:
 *
 *     usecases:
 *       document:      { adapter: mongodb|memory,  collection: GatewayConnections }
 *       approval:      { adapter: redis|memory,    prefix:     "gw:approvals:" }
 *       conversation:  { adapter: mongodb|memory,  prefix:     Gateway }
 *       exchange:      { adapter: mongodb|memory,  prefix:     Gateway }
 *       exchangeTrace: { adapter: mongodb|memory,  prefix:     Gateway }
 *       session:       { adapter: redis|memory,    prefix:     "gw:sessions:mcp:" }
 *       trace:         { adapter: redis|memory,    prefix:     "gw:traces:" }
 *       secureDataVault: { adapter: redis|memory,  prefix:     "gw:securedata:" }  (optional — memory when unset)
 *       secureDataPolicy: { adapter: mongodb|memory, collection: GatewaySecureDataPolicy, refreshSeconds: 30 }
 *                        (optional — defaults to the `document` adapter with collection GatewaySecureDataPolicy)
 *       toolTransformation: { adapter: mongodb|memory, collection: GatewayToolTransformation }
 *                        (optional — defaults to the `document` adapter; MCP tool transformation
 *                        configurations and versions)
 *       llmModel:      { adapter: redis|memory,    prefix:     "gw:llm:", refreshSeconds: 30 }
 *                        (optional — memory when unset; LLM models added at runtime, on top of each
 *                        adapter's card; redis also notifies the other replicas of every change)
 *       mcp:           { adapter: mongodb,         collection: GatewayMcp,    prefix?: … }
 *       authorization: { adapter: mongodb,         collection: GatewayAuthz,  prefix?: … }
 *       tenant:        { adapter: mongodb|memory,  prefix:     Gateway }
 *       account:       { adapter: mongodb|memory,  prefix:     Gateway }
 *       apiKey:        { adapter: flat|tenant }    (default: flat)
 *         # flat   — legacy behaviour: one API key per adapter, seeded from
 *         #          top-level `aiCredentials` (unchanged, no Tenant/Account involved).
 *         # tenant — Orchestrator.llmCall resolves the API key by looking up
 *         #          the Account the calling user belongs to (via `tenant`/
 *         #          `account` usecases above); falls back to the user's
 *         #          Tenant's key when the Account has none for that adapter.
 *         #          Requires `security.apiKeyEncryptionSecret` (below).
 *
 *     connections:
 *       mongodb: { url, db, ssl?, maxPoolSize?, minPoolSize? }  # pool size defaults to the
 *                                                                 driver's own default (100) when omitted
 *       redis:   { host, port, password?, tls?, poolMin?, poolMax?, poolKeepAlive?,
 *                   poolAcquireTimeout?, poolRetryDelay? }       # already supported by blz-redis,
 *                                                                 undocumented here until now
 *
 *   security:
 *     apiKeyEncryptionSecret: $BLZ_AI_APIKEY_ENCRYPTION_SECRET
 *       # AES secret used to encrypt/decrypt Tenant/Account API keys at rest
 *       # (via blz-cryptography). Required only when persistence.usecases.apiKey.adapter = 'tenant'.
 *       # Also encrypts the Secure Data vault and seeds REPLACE surrogates —
 *       # required when dataProtection has ANONYMIZE/REPLACE rules.
 *     dataProtectionDebug: false   # optional — true allows POST /llm/call?debug=true to return the
 *       # raw provider request/response (exposes what output rules hide; dev/test only).
 *     dataProtectionAdminRoles: [gateway-admin]   # optional — roles allowed to change the
 *       # Secure Data policy through the API (PUT/DELETE /security/data-protection).
 *       # Unset = any caller that passes the transport's authentication.
 *     llmModelAdminRoles: [gateway-admin]   # optional — roles allowed to add, change or remove
 *       # LLM models through the API (PUT/DELETE /llm/providers/{id}/models/{model}).
 *       # Unset = any caller that passes the transport's authentication.
 *     dataProtectionEndpoints:     # optional — where this gateway reaches each Secure Data service.
 *       presidio-pt: http://bee-ai-presidio-pt.ai.svc.cluster.local/analyze
 *       # A presidio filter's analyzerUrl may name one of these (analyzerUrl: presidio-pt)
 *       # instead of a URL, so one stored version works in every environment that
 *       # shares it (local Suite, dev…): each gateway resolves the name with its own map.
 *     dataProtection:
 *       # Secure Data — PII/secrets protection on every LLM call
 *       # (SecurityPolicy.js has the full shape). INITIAL value
 *       # only: a policy saved through the API (persisted, shared by every
 *       # replica) takes precedence, and can enable/disable/change it at
 *       # runtime without redeploying. Absent or enabled: false → off until
 *       # enabled through the API.
 *       mode: enforce | monitor          failMode: closed | open
 *       languages: { supported: [es, pt, en], default: es, strategy: all | detect }
 *       filters:                         # independent filters, run in parallel
 *         - { name: regex, type: regex, required: true, customPatterns: [...] }
 *         - { name: presidio-es, type: presidio, languages: [es],
 *             analyzerUrl: http://localhost:5002/analyze, entities: [PERSON, LOCATION, NRP] }
 *       rules:
 *         input:  [{ entity: EMAIL_ADDRESS, action: REPLACE, threshold: 0.7 }, ...]   # MASK|ANONYMIZE|REPLACE|BLOCK|ALLOW
 *         output: [{ entity: API_KEY, action: MASK, threshold: 0.8 }, ...]           # MASK|BLOCK|ALLOW
 *
 *   tenants:
 *     # Optional declarative bootstrap (see infraestructure/build/TenantSeeder.js),
 *     # applied by AiGatewayBuilder right after tenantService/accountService are
 *     # built — has no effect unless persistence.usecases.tenant/account are both
 *     # configured. Idempotent/additive: re-run on every restart, matched by
 *     # `name`, never deletes a Tenant/Account/user created outside this list.
 *     - name: acme
 *       llms:                       # Tenant-level API keys, one per adapter id
 *         - name: Claude            # label — how accounts below reference this llm
 *           agent: Claude           # LLM adapter id (must match an LlmProvider adapter's .id)
 *           apiKey: $BLZ_AI_CLAUDE_API_KEY
 *       accounts:
 *         - name: account1
 *           llms: [Claude]          # subset of the tenant's llm names this account
 *                                    # may consume — copied onto the Account itself
 *           users:
 *             - username: rarredondo
 *               apikey: bz_us_...    # per-user API key, hashed (one-way) before
 *                                    # persisting — see AuthenticationAccountApiKeyAdapter
 *
 * ─── Usage ────────────────────────────────────────────────────────────────────
 *
 *   const factory = new GatewayFactory(config);
 *
 *   const telemetry   = await factory.buildTelemetry();
 *   const authAdapter          = factory.buildAuthorization({ authorizationService });
 *   const authenticationService = factory.buildAuthentication();
 *   const eventBus    = factory.buildEventBus();
 *
 *   const docRepo      = factory.buildDocument();  // reads persistence.usecases.document
 *   const agentConnRepo = factory.buildDocument('agentConnection', 'document'); // its own
 *                                    // usecase key, falling back to 'document' when unset
 *   const approvalRepo = factory.buildApproval();
 *   const convRepo     = factory.buildConversation();
 *   const exchRepo     = factory.buildExchange();
 *   const exchTraceRepo = factory.buildExchangeTrace();
 *   const sessionRepo  = factory.buildSession();
 *   const traceRepo    = factory.buildTrace();
 *
 *   const tenantService  = factory.buildTenantService();   // singleton
 *   const accountService = factory.buildAccountService();  // singleton
 *   const apiKeyRepo      = factory.buildApiKeyRepository(); // 'flat' or 'tenant', see above
 *
 * ─── Custom adapters ──────────────────────────────────────────────────────────
 *
 *   factory.register('telemetry',    'datadog',  cfg        => new DatadogAdapter(cfg));
 *   factory.register('auth',         'saml',     (cfg, deps) => new SamlAdapter(cfg, deps));
 *   factory.register('document',     'dynamo',   collection  => new DynamoDocumentRepository(collection));
 *   factory.register('approval',     'dynamo',   opts        => new DynamoApprovalRepository(opts));
 *   factory.register('conversation', 'postgres', ()          => new PostgresConversationRepository());
 *   factory.register('exchange',     'postgres', ()          => new PostgresExchangeRepository());
 *   factory.register('exchangeTrace','postgres', ()          => new PostgresExchangeTraceRepository());
 *   factory.register('session',      'memory',   ()          => new MemorySessionRepository());
 *   factory.register('trace',        'dynamo',   ()          => new DynamoTraceRepository());
 *   factory.register('piiFilter',    'my-dlp',   cfg         => new MyDlpFilter(cfg));   // type: my-dlp in dataProtection.filters
 *   factory.register('surrogateGenerator', 'faker', (policy, secret) => new FakerGenerator(...)); // replace.generator: faker
 */
class GatewayFactory {

    /**
     * @param {object} [config={}]
     * @param {object} [helpers]  - Utility helpers. Must expose resolveEnvDeep(obj).
     */
    constructor({ config = {}, helpers, mcpConnectionsConfigParser } = {}) {

        const resolvedConfig = helpers.resolveEnvDeep(config);
        // Tool transformation versions hold JSONata, whose functions ($sum, $count, $string…) look
        // like $VARs: they are kept verbatim, never env-interpolated.
        if (config?.toolTransformations?.configurations && resolvedConfig.toolTransformations) {
            resolvedConfig.toolTransformations.configurations = structuredClone(config.toolTransformations.configurations);
        }
        if (resolvedConfig?.persistence?.connections?.mongodb && typeof resolvedConfig.persistence.connections.mongodb === 'string') {
            resolvedConfig.persistence.connections.mongodb = JSON.parse(resolvedConfig.persistence.connections.mongodb);
        }
        if (resolvedConfig?.persistence?.connections?.redis && typeof resolvedConfig.persistence.connections.redis === 'string') {
            resolvedConfig.persistence.connections.redis = JSON.parse(resolvedConfig.persistence.connections.redis);
        }
        // Same "$VAR holding a JSON object" convention for the connections added later.
        for (const driver of ['clickhouse', 'kafka', 'qdrant', 'openbao']) {
            const value = resolvedConfig?.persistence?.connections?.[driver];
            if (typeof value === 'string') {
                // An unset $VAR (optional connection) is left out instead of failing the build.
                if (value.trim().startsWith('{')) resolvedConfig.persistence.connections[driver] = JSON.parse(value);
                else delete resolvedConfig.persistence.connections[driver];
            }
        }
        if(resolvedConfig.aiCredentials && typeof resolvedConfig.aiCredentials === 'string'){
            resolvedConfig.aiCredentials = JSON.parse(resolvedConfig.aiCredentials);
        }
        this._cfg = resolvedConfig;
        this._helpers = helpers;
        // exposed for callers that need the fully $VAR-resolved config
        // outside a build*() method (e.g. AiGatewayBuilder's tenants: seed)
        this.config = resolvedConfig;
        this._mcpConnectionsConfigParser = mcpConnectionsConfigParser;

        this._singletons = {};   // cache for shared instances
        this._registries = {

            telemetry: new Map([
                ['noop', (_c) => new NoopTelemetryAdapter()],
                ['otel', (c) => new OtelTelemetryAdapter({ serviceName: c.serviceName, serviceVersion: c.serviceVersion, prometheus: c.prometheus ?? null })],
            ]),

            auth: new Map([
                ['yaml-rbac', (c, d) => this._authYamlRbac(c, d)],
                ['jwt-oidc', (c, d) => this._authJwtOidc(c, d)],
                ['opa', (c, d) => this._authOpa(c, d)],
                ['jwt-oidc+yaml-rbac', (c, d) => new CompositeAuthorizationAdapter({
                    authnAdapter: this._authJwtOidc(c),
                    authzAdapter: this._authYamlRbac(c, d),
                })],
                ['jwt-oidc+opa', (c, d) => {
                    const authn = this._authJwtOidc(c);
                    return new CompositeAuthorizationAdapter({
                        authnAdapter: authn,
                        authzAdapter: new OpaAuthorizationAdapter({
                            opaEndpoint: c.opaEndpoint,
                            authnAdapter: authn,
                            timeoutMs: c.opaTimeoutMs ?? 3000,
                        }),
                    });
                }],
            ]),

            document: new Map([
                ['mongodb', (col, connection) => new MongoDbDocumentRepository(col, connection)],
                ['memory', (_c) => new MemoryDocumentRepository()],
            ]),

            approval: new Map([
                ['redis', (prefix) => new RedisApprovalRepository(this._connectionCfg('redis'), prefix)],
                ['memory', () => new MemoryApprovalRepository()],
            ]),

            conversation: new Map([
                ['mongodb', (prefix) => new MongoDbConversationRepository(this._connectionCfg('mongodb'), prefix)],
                ['memory', () => new MemoryConversationRepository()],
            ]),

            tenant: new Map([
                ['mongodb', (prefix) => new MongoDbTenantRepository(this._connectionCfg('mongodb'), prefix)],
                ['memory', () => new MemoryTenantRepository()],
            ]),

            account: new Map([
                ['mongodb', (prefix) => new MongoDbAccountRepository(this._connectionCfg('mongodb'), prefix)],
                ['memory', () => new MemoryAccountRepository()],
            ]),

            exchange: new Map([
                ['mongodb', (prefix) => new MongoDbExchangeRepository(this._connectionCfg('mongodb'), prefix)],
                ['memory', () => new MemoryExchangeRepository()],
            ]),

            exchangeTrace: new Map([
                ['mongodb', (prefix) => new MongoDbExchangeTraceRepository(this._connectionCfg('mongodb'), prefix)],
                ['memory', () => new MemoryExchangeTraceRepository()],
            ]),

            session: new Map([
                ['redis', (prefix) => new RedisSessionRepository(this._connectionCfg('redis'), prefix)],
                ['memory', () => new MemorySessionRepository()],
            ]),

            trace: new Map([
                ['redis', (prefix) => new RedisTraceRepository(this._connectionCfg('redis'), prefix)],
                ['memory', () => new MemoryTraceRepository()],
            ]),

            // Secure Data — one entry per filter `type`; each filter is built from
            // its own config block in security.dataProtection.filters[].
            piiFilter: new Map([
                ['regex', (c) => new RegexPiiDetector({ name: c.name, customPatterns: c.customPatterns })],
                ['presidio', (c) => new PresidioPiiDetector({ name: c.name, analyzerUrl: this._dataProtectionEndpoint(c.name, c.analyzerUrl), languages: c.languages, timeoutMs: c.timeoutMs, allowList: c.allowList })],
            ]),

            // Document text extraction (documents.extractor) — DocumentExtractionStage.
            documentExtractor: new Map([
                ['builtin', () => new BuiltinDocumentExtractor()],
            ]),

            // Guardrails — one entry per detector `type` in guardrails.policies.<p>.detectors[].
            contentDetector: new Map([
                ['builtin', (c) => new BuiltinContentDetector({ name: c.name, patterns: c.patterns })],
                ['hf-classifier', (c) => new HfClassifierDetector({ ...c, url: this._contentDetectionEndpoint(c.name, c.url) })],
            ]),

            surrogateGenerator: new Map([
                ['builtin', (policy, secret) => new BuiltinSurrogateGenerator({ secret, defaultLocale: policy.localeFor(policy.languages.default) })],
            ]),

            secureDataVault: new Map([
                ['redis', (prefix) => new RedisSecureDataVaultRepository(this._connectionCfg('redis'), prefix)],
                ['memory', () => new MemorySecureDataVaultRepository()],
            ]),

            // Custom logging adapters only — console/pino are built into LoggingResolver.
            logging: new Map(),

            // Usage records (one per LLM call) — persistence.usecases.usage.
            usage: new Map([
                ['memory', (u) => new MemoryUsageRepository({ maxRecords: u.maxRecords })],
                ['mongodb', (u) => new MongoDbUsageRepository(this._connectionCfg('mongodb'), u.collection, { retentionDays: u.retentionDays })],
                ['clickhouse', (u) => new ClickHouseUsageRepository(this._connectionCfg('clickhouse'), u.collection, { retentionDays: u.retentionDays })],
                ['messaging', (u) => new MessagingUsageRepository({ messageProvider: this._usageMessageProvider(u), topic: u.topic ?? 'usage' })],
            ]),

            // Model prices added at runtime — persistence.usecases.llmPrice.
            llmPrice: new Map([
                ['redis', (u) => new RedisPriceRepository(this._connectionCfg('redis'), u.prefix)],
                ['mongodb', (u) => new MongoDbPriceRepository(this._connectionCfg('mongodb'), u.collection)],
                ['memory', () => new MemoryPriceRepository()],
            ]),

            // FinOps limits (budgets/quotas) — persistence.usecases.finopsLimit.
            finopsLimit: new Map([
                ['mongodb', (u) => new MongoDbLimitRepository(this._connectionCfg('mongodb'), u.collection)],
                ['memory', () => new MemoryLimitRepository()],
            ]),

            // FinOps counters — persistence.usecases.finopsCounter.
            finopsCounter: new Map([
                ['redis', () => new RedisCounterStore({ connection: this._connectionCfg('redis') })],
                ['memory', () => new MemoryCounterStore()],
            ]),

            // Per-consumer rate limits (token buckets) — persistence.usecases.rateLimit.
            rateLimit: new Map([
                ['redis', () => new RedisTokenBucketStore({ connection: this._connectionCfg('redis') })],
                ['memory', () => new MemoryTokenBucketStore()],
            ]),

            // Exact response cache — persistence.usecases.responseCache.
            responseCache: new Map([
                ['redis', (usecase) => new RedisResponseCache({ connection: this._connectionCfg('redis'), prefix: usecase.prefix })],
                ['memory', (usecase) => new MemoryResponseCache({ maxEntries: usecase?.maxEntries ?? 10000 })],
            ]),

            // Semantic response cache (vectors) — persistence.usecases.semanticCache.
            semanticCache: new Map([
                ['qdrant', (usecase) => new QdrantVectorStore(this._connectionCfg('qdrant'), usecase.collection)],
                ['memory', () => new MemoryVectorStore()],
            ]),

            // Knowledge / RAG vectors — persistence.usecases.knowledge, its own collection.
            knowledge: new Map([
                ['qdrant', (usecase) => new QdrantVectorStore(this._connectionCfg('qdrant'), usecase.collection, { timeoutMs: 10000 })],
                ['memory', (usecase) => new MemoryVectorStore({ maxPerNamespace: usecase?.maxEntries ?? 100000 })],
            ]),

            llmModel: new Map([
                ['redis', (prefix) => new RedisLlmModelRepository(this._connectionCfg('redis'), prefix)],
                ['memory', () => new MemoryLlmModelRepository()],
            ]),

            authentication: new Map([
                ['none', () => null],
                ['local', (c) => this._authenticationLocal(c)],
                ['keycloak', (c) => this._authenticationKeycloak(c)],
                ['keycloak-basic', (c) => this._authenticationKeycloakBasic(c)],
                ['azure-entra-id', (c) => this._authenticationAzureAd(c)],
                ['oidc', (c) => this._authenticationOidc(c)],
                ['mock', (c) => this._authenticationMock(c)],
                ['account-apikey', (c) => this._authenticationAccountApiKey(c)],
            ]),
        };
    }

    /**
     * Whether a persistence.usecases.<name> block is configured.
     * Used by AiGatewayBuilder to decide whether to build optional
     * services (e.g. tenant/account) without forcing every deployment
     * to configure them.
     *
     * @param {string} name - e.g. 'tenant', 'account'
     * @returns {boolean}
     */
    hasUsecase(name) {
        return Boolean(this._cfg.persistence?.usecases?.[name]?.adapter);
    }

    // ─── Extension API ────────────────────────────────────────────────────────

    /**
     * Registers a custom adapter factory for any axis.
     * @param {'documentExtractor'|'contentDetector'|'semanticCache'|'knowledge'|'responseCache'|'rateLimit'|'finopsLimit'|'finopsCounter'|'llmPrice'|'usage'|'logging'|'telemetry'|'auth'|'document'|'approval'|'conversation'|'exchange'|'exchangeTrace'|'session'|'trace'|'tenant'|'account'|'piiFilter'|'surrogateGenerator'|'secureDataVault'|'llmModel'} axis
     * @param {string}   name
     * @param {Function} factory
     */
    register(axis, name, factory) {
        if (!this._registries[axis]) throw new Error(`[GatewayFactory] Unknown axis "${axis}"`);
        this._registries[axis].set(name.toLowerCase(), factory);
        return this;
    }

    // ─── Logging ──────────────────────────────────────────────────────────────

    /**
     * Installs the `logging` config block as the process-wide adapter of the
     * Log facade (see LoggingResolver). No block → nothing changes (console).
     * @returns {object|null} The installed ILogger, or null when not configured.
     */
    buildLogging() {
        const cfg = this._cfg.logging;
        // Same `service` in logs as in traces/metrics unless logging sets its own.
        const withService = cfg && !cfg.service && this._cfg.telemetry?.serviceName ? { ...cfg, service: this._cfg.telemetry.serviceName } : cfg;
        return LoggingResolver.configure(withService, this._registries.logging);
    }

    // ─── Telemetry ────────────────────────────────────────────────────────────

    async buildTelemetry() {
        const cfg = this._cfg.telemetry ?? {};
        const adapter = this._resolve('telemetry', cfg.adapter ?? 'noop', cfg);
        if (typeof adapter.init === 'function') await adapter.init();
        return adapter;
    }

    // ─── Auth (Authorization) ─────────────────────────────────────────────────

    /** @param {{ authorizationService?: object }} [deps] */
    buildAuthorization(deps = {}) {
        const cfg = this._cfg.auth ?? {};
        return this._resolve('auth', cfg.adapter ?? 'yaml-rbac', cfg, deps);
    }

    /**
     * Authorization seed — `authorization: { permissions: [...], roles: [...] }`
     * in the gateway config, same shape as POST /a2a/authorization/load.
     * Loaded on every start with AuthorizationService.load, which merges into
     * what the repository already has (tools/skills/permissions are unioned,
     * nothing is removed), so it is idempotent and never drops grants made at
     * runtime from the management UI. Without it the repository may be empty
     * and every tool/skill call is denied (deny by default).
     *
     * @returns {{ permissions: object[], roles: object[] }|null}
     */
    buildAuthorizationSeed() {
        const seed = this._cfg.authorization;
        if (!seed) return null;
        const permissions = seed.permissions ?? [];
        const roles       = seed.roles ?? [];
        if (!Array.isArray(permissions) || !Array.isArray(roles)) {
            throw new Error('[GatewayFactory] authorization.permissions and authorization.roles must be arrays');
        }
        for (const entry of [...permissions, ...roles]) {
            if (!entry || typeof entry.name !== 'string' || !entry.name.trim()) {
                throw new Error('[GatewayFactory] every authorization permission/role requires a name');
            }
        }
        return permissions.length || roles.length ? { permissions, roles } : null;
    }

    // ─── Events ───────────────────────────────────────────────────────────────

    /** @returns {GatewayEventBus|null} */
    buildEventBus() {
        return this._cfg.events?.enabled === true ? new GatewayEventBus() : null;
    }

    // ─── Persistence ──────────────────────────────────────────────────────────

    // ─── Persistence helpers ──────────────────────────────────────────────────

    /**
     * Reads a usecase config from persistence.usecases.
     * Required format: { adapter, collection? , prefix? }
     *
     * @param {string} usecase - e.g. 'document', 'approval', 'session'
     * @returns {{ adapter: string, collection?: string, prefix?: string }}
     */
    _usecase(usecase) {
        const cfg = this._cfg.persistence?.usecases?.[usecase];
        if (!cfg || !cfg.adapter) throw new Error(`[GatewayFactory] persistence.usecases.${usecase} requires { adapter, collection|prefix }`);
        return cfg;
    }

    /**
     * @param {string} [usecase='document']  - persistence.usecases key to read.
     * @param {string} [fallback]             - Falls back to this usecase key (typically
     *                                          'document') when `usecase` isn't configured,
     *                                          so callers that need their own dedicated
     *                                          collection (e.g. 'agentConnection', 'agentCard')
     *                                          don't force every existing config to be updated —
     *                                          they keep sharing the 'document' collection until
     *                                          a deployment opts in by adding the new key.
     */
    buildDocument(usecase = 'document', fallback) {
        const key = this._cfg.persistence?.usecases?.[usecase] ? usecase : (fallback ?? usecase);
        const { adapter, collection } = this._usecase(key);
        if (adapter !== 'memory' && !collection) throw new Error(`[GatewayFactory] persistence.usecases.${key} requires collection`);
        return this._resolve('document', adapter, collection, this._connectionCfg('mongodb'));
    }

    buildApproval() {
        const { adapter, prefix } = this._usecase('approval');
        if (!prefix) throw new Error('[GatewayFactory] persistence.usecases.approval requires prefix');
        return this._resolve('approval', adapter, prefix);
    }

    buildConversation() {
        const { adapter, prefix } = this._usecase('conversation');
        if (!prefix) throw new Error('[GatewayFactory] persistence.usecases.conversation requires prefix');
        return this._resolve('conversation', adapter, prefix);
    }

    buildTenant() {
        const { adapter, prefix } = this._usecase('tenant');
        if (adapter !== 'memory' && !prefix) throw new Error('[GatewayFactory] persistence.usecases.tenant requires prefix');
        return this._resolve('tenant', adapter, prefix);
    }

    buildAccount() {
        const { adapter, prefix } = this._usecase('account');
        if (adapter !== 'memory' && !prefix) throw new Error('[GatewayFactory] persistence.usecases.account requires prefix');
        return this._resolve('account', adapter, prefix);
    }

    buildExchange() {
        const { adapter, prefix } = this._usecase('exchange');
        if (!prefix) throw new Error('[GatewayFactory] persistence.usecases.exchange requires prefix');
        return this._resolve('exchange', adapter, prefix);
    }

    buildExchangeTrace() {
        const { adapter, prefix } = this._usecase('exchangeTrace');
        if (!prefix) throw new Error('[GatewayFactory] persistence.usecases.exchangeTrace requires prefix');
        return this._resolve('exchangeTrace', adapter, prefix);
    }

    buildSession() {
        const { adapter, prefix } = this._usecase('session');
        if (!prefix) throw new Error('[GatewayFactory] persistence.usecases.session requires prefix');
        return this._resolve('session', adapter, prefix);
    }

    buildTrace() {
        const { adapter, prefix } = this._usecase('trace');
        if (!prefix) throw new Error('[GatewayFactory] persistence.usecases.trace requires prefix');
        return this._resolve('trace', adapter, prefix);
    }

    // ─── Persistence — composite ─────────────────────────────────────────────

    buildMcpRepository() {
        const { adapter, collection, prefix } = this._usecase('mcp');
        const p = prefix ?? collection;
        if (adapter !== 'memory' && !p) throw new Error('[GatewayFactory] persistence.usecases.mcp requires collection or prefix');
        return this._cachedReads(
            adapter === 'memory' ? new MemoryMcpRepository() : new MongoDbMcpRepository({ prefix: p, connection: this._connectionCfg('mongodb') }),
            ['getTool', 'getTools', 'listToolNames', 'getResource', 'getPrompt', 'searchResources', 'searchPrompts']);
    }

    buildAuthorizationRepository() {
        const { collection, prefix, adapter = 'mongodb' } = this._usecase('authorization');
        if (!collection && !prefix) throw new Error('[GatewayFactory] persistence.usecases.authorization requires collection or prefix');
        const kind = String(adapter).toLowerCase();
        if (kind === 'memory') log.warn('persistence.usecases.authorization is memory — permissions and roles are in-process (not shared across replicas, lost on restart)');
        return new AuthorizationRepository({ prefix: prefix ?? collection, adapter: kind, connection: kind === 'mongodb' ? this._connectionCfg('mongodb') : {} });
    }

    /**
     * Builds the API key resolver used by Orchestrator.llmCall.
     *
     * persistence.usecases.apiKey.adapter:
     *   'flat'   (default) — ApiKeyRepository pre-loaded from config.aiCredentials,
     *            one key per adapter, unchanged legacy behaviour.
     *   'tenant' — TenantAwareApiKeyRepository, resolving the key via the
     *            calling user's Account (falling back to its Tenant).
     *
     * @returns {ApiKeyRepository|TenantAwareApiKeyRepository}
     */
    buildApiKeyRepository() {
        const { adapter = 'flat' } = this._cfg.persistence?.usecases?.apiKey ?? {};
        if (adapter === 'tenant') {
            return new TenantAwareApiKeyRepository({
                accountService: this.buildAccountService(),
                tenantService: this.buildTenantService(),
            });
        }
        const credentials = this._cfg.aiCredentials ?? [];
        const repo = new ApiKeyRepository();
        for (const { account, agent, apiKey, weight, region, baseUrl } of credentials) {
            // The same agent listed several times = several keys (load balancing, optional weight;
            // optional region for data residency).
            if (account && agent && apiKey) repo.addApiKey(agent, apiKey, { weight: Number.isFinite(weight) && weight > 0 ? weight : 1, region: validateRegion(region), baseUrl: validateBaseUrl(baseUrl, { allowedHosts: normalizeAllowedHosts(this._cfg.security?.llmBaseUrlAllowedHosts) }) });
        }
        return repo;
    }

    /**
     * Format of new values encrypted/hashed with security.apiKeyEncryptionSecret:
     * `v2` (default — AES-256-GCM and HMAC with HKDF-derived keys) or `legacy`
     * (CryptoJS AES / HMAC keyed by the secret itself), only while replicas of a
     * previous version still have to read what new ones write. Both are always read.
     */
    _encryptionOpts() {
        const format = this._cfg.security?.encryptionFormat ?? 'v2';
        if (!['v2', 'legacy'].includes(format)) throw new Error(`[GatewayFactory] security.encryptionFormat must be v2 or legacy (got "${format}")`);
        return { format };
    }

    /**
     * Builds the shared ApiKeyCipher (singleton) used to encrypt/decrypt
     * Tenant/Account API keys. Requires security.apiKeyEncryptionSecret.
     *
     * @returns {ApiKeyCipher}
     */
    buildApiKeyCipher() {
        if (!this._singletons.apiKeyCipher) {
            const secret = this._cfg.security?.apiKeyEncryptionSecret;
            const external = this._externalCipher();
            if (!secret && !external) throw new Error('[GatewayFactory] security.apiKeyEncryptionSecret is required for Tenant/Account API keys');
            this._singletons.apiKeyCipher = external
                ? new LayeredCipher(external, OpenBaoTransitCipher.isCiphertext, secret ? new ApiKeyCipher(secret, this._encryptionOpts()) : null)
                : new ApiKeyCipher(secret, this._encryptionOpts());
        }
        return this._singletons.apiKeyCipher;
    }

    /**
     * External secrets provider — encryption of LLM provider keys, account keys and
     * the Secure Data vault without the master key in the process:
     *
     *   security:
     *     secrets: { provider: openbao, transitKey: bee-ai-gateway, mount: transit }
     *   persistence:
     *     connections:
     *       openbao: $BEE_AI_OPENBAO_CONNECTION   # {"url":"https://openbao:8200","token":"…"}
     *                                             # or {"url":…,"auth":{"method":"kubernetes","role":"bee-ai-gateway"}}
     * Values encrypted before keep decrypting with security.apiKeyEncryptionSecret (LayeredCipher)
     * until scripts/reencrypt-secrets.js rewrites them.
     * @returns {OpenBaoTransitCipher|null}
     */
    _externalCipher() {
        const cfg = this._cfg.security?.secrets;
        if (!cfg?.provider || cfg.provider === 'config') return null;
        if (cfg.provider !== 'openbao') throw new Error(`[GatewayFactory] security.secrets.provider "${cfg.provider}" is not supported (config, openbao)`);
        if (!this._singletons.externalCipher) {
            const conn = this._connectionCfg('openbao');
            if (!conn?.url) throw new Error('[GatewayFactory] security.secrets.provider openbao needs persistence.connections.openbao ({"url", "token" | "auth"})');
            this._singletons.externalCipher = new OpenBaoTransitCipher({ ...conn, mount: cfg.mount ?? 'transit', key: cfg.transitKey });
        }
        return this._singletons.externalCipher;
    }

    /**
     * Builds the shared ApiKeyHasher (singleton) used to one-way hash each
     * Account user's personal API key. Same secret as buildApiKeyCipher() —
     * only the algorithm differs (HMAC-SHA256, not reversible).
     *
     * @returns {ApiKeyHasher}
     */
    buildApiKeyHasher() {
        if (!this._singletons.apiKeyHasher) {
            const secret = this._cfg.security?.apiKeyEncryptionSecret;
            if (!secret) throw new Error('[GatewayFactory] security.apiKeyEncryptionSecret is required for Account user API keys');
            this._singletons.apiKeyHasher = new ApiKeyHasher(secret, this._encryptionOpts());
        }
        return this._singletons.apiKeyHasher;
    }

    /**
     * Injects the built AccountService so authentication.adapter =
     * 'account-apikey' can resolve inbound API keys to a user. Called by
     * AiGatewayBuilder right after buildAccountService(), before transports
     * (and their authenticationService) are built.
     *
     * @param {object} accountService
     */
    setAccountService(accountService) {
        this._accountService = accountService;
    }

    /**
     * Builds a shared TenantService instance (singleton).
     * @returns {TenantService}
     */
    buildTenantService() {
        if (!this._singletons.tenantService) {
            this._singletons.tenantService = new TenantService(this._cachedReads(this.buildTenant(), ['get', 'getLlm']), this.buildApiKeyCipher(), {
                baseUrlAllowedHosts: normalizeAllowedHosts(this._cfg.security?.llmBaseUrlAllowedHosts),
            });
        }
        return this._singletons.tenantService;
    }

    /**
     * Builds a shared AccountService instance (singleton).
     * @returns {AccountService}
     */
    buildAccountService() {
        if (!this._singletons.accountService) {
            this._singletons.accountService = new AccountService(this._cachedReads(this.buildAccount(), ['getByApiKeyHash', 'getByUsername']), this.buildApiKeyHasher(), this.buildApiKeyCipher());
        }
        return this._singletons.accountService;
    }

    buildActiveSessionRepository() {
        if (!this._singletons.activeSessionRepository) {
            const ActiveSessionRepository = require('../output/repository/session/ActiveSessionRepository.js');
            this._singletons.activeSessionRepository = new ActiveSessionRepository(
                this._connectionCfg('redis'),
                this._cfg.sessions?.ttlSeconds ?? 300,
                this._cfg.sessions?.keyPrefix ?? 'gw:sessions:'
            );
        }
        return this._singletons.activeSessionRepository;
    }

    /**
     * Builds a shared SessionService instance (singleton).
     * The same instance is reused across all components that need session access
     * (McpGatewayBuilder, AiGatewayBuilder, etc.).
     *
     * @returns {SessionService}
     */
    buildSessionService() {
        if (!this._singletons.sessionService) {
            this._singletons.sessionService = new SessionService(
                this.buildActiveSessionRepository()
            );
        }
        return this._singletons.sessionService;
    }

    // ─── Secure Data ──────────────────────────────────────────────────────────

    /**
     * Builds (once) and initializes the SecureDataPolicyService: the policy in
     * effect, editable at runtime through the API and shared by every replica
     * via persistence.usecases.secureDataPolicy. security.dataProtection from
     * config is only the initial value / fallback.
     *
     * init() throws on an invalid policy, so the gateway refuses to start
     * rather than run believing it's protected.
     *
     * @returns {Promise<SecureDataPolicyService>}
     */
    async buildSecureDataPolicyService() {
        if (!this._singletons.secureDataPolicyService) {
            const usecase = this._cfg.persistence?.usecases?.secureDataPolicy ?? {};
            const tenantService = this.hasUsecase('tenant') ? this.buildTenantService() : null;
            const accountService = this.hasUsecase('account') ? this.buildAccountService() : null;
            const runtimeBuilder = (cfg) => this.buildSecureDataRuntime(cfg);
            const selfTestRunner = (runtime, tests) => SecureDataSelfTest.run(runtime, tests);
            const adminRoles = this._cfg.security?.dataProtectionAdminRoles ?? null;
            this._singletons.secureDataPolicyService = await new SecureDataPolicyService({
                repository: this.buildSecureDataPolicyRepository(),
                configurations: this.buildSecureDataConfigurationService({ runtimeBuilder, selfTestRunner, adminRoles }),
                runtimeBuilder,
                selfTestRunner,
                tenantResolver: new TenantResolver({ accountService, tenantService }),
                tenantService,
                configPolicy: this._cfg.security?.dataProtection ?? null,
                refreshMs: (usecase.refreshSeconds ?? 30) * 1000,
                adminRoles,
                debugEnabled: this._cfg.security?.dataProtectionDebug === true,
            }).init();
        }
        return this._singletons.secureDataPolicyService;
    }

    /**
     * Configurations, versions and test cases of Secure Data — in collections
     * named after persistence.usecases.secureDataPolicy.collection
     * (`<collection>Configuration`, `<collection>Version`, `<collection>Test`).
     * @returns {SecureDataConfigurationService}
     */
    buildSecureDataConfigurationService({ runtimeBuilder, selfTestRunner, adminRoles = null }) {
        if (!this._singletons.secureDataConfigurationService) {
            const { adapter, collection } = this._secureDataStore();
            const documents = (suffix) => this._resolve('document', adapter, `${collection}${suffix}`, this._connectionCfg('mongodb'));
            this._singletons.secureDataConfigurationService = new SecureDataConfigurationService({
                configurations: new DocumentSecureDataConfigurationRepository(documents('Configuration')),
                versions: new DocumentSecureDataPolicyVersionRepository(documents('Version')),
                tests: new DocumentSecureDataTestRepository(documents('Test')),
                runtimeBuilder,
                selfTestRunner,
                adminRoles,
            });
        }
        return this._singletons.secureDataConfigurationService;
    }

    /**
     * persistence.usecases.secureDataPolicy — optional. Defaults to the same
     * adapter as `document`, in its own collection (never mixed with connections).
     * Holds the default assignment (and, read once, the former single policy).
     *
     * @returns {DocumentSecureDataPolicyRepository}
     */
    buildSecureDataPolicyRepository() {
        const { adapter, collection } = this._secureDataStore();
        return new DocumentSecureDataPolicyRepository(this._resolve('document', adapter, collection, this._connectionCfg('mongodb')));
    }

    // ─── MCP tool transformations ──────────────

    /**
     * Builds (once) and initializes the ToolTransformationService: configurations of MCP tool
     * transformations, their versions and the version each Tenant uses (no default: a Tenant
     * without one gets no transformation). Stored like Secure Data, in collections named after
     * persistence.usecases.toolTransformation.collection (`<collection>Configuration`,
     * `<collection>Version`, `<collection>Test`). `toolTransformations.configurations` in config
     * are published at startup if missing; init() throws on an invalid one.
     *
     * @param {object} [deps]
     * @param {() => Promise<object[]>} [deps.toolsProvider] - The registered MCP tools (original
     *   definitions), to check drafts against them.
     * @returns {Promise<ToolTransformationService>}
     */
    async buildToolTransformationService({ toolsProvider = null } = {}) {
        if (!this._singletons.toolTransformationService) {
            const cfg = this._cfg.toolTransformations ?? {};
            const tenantService = this.hasUsecase('tenant') ? this.buildTenantService() : null;
            const accountService = this.hasUsecase('account') ? this.buildAccountService() : null;
            const adminRoles = this._cfg.security?.toolTransformationAdminRoles ?? null;
            const runtimeOptions = {
                ...(cfg.evaluationTimeoutMs !== undefined ? { evaluationTimeoutMs: cfg.evaluationTimeoutMs } : {}),
                ...(cfg.stackLimit !== undefined ? { stackLimit: cfg.stackLimit } : {}),
            };
            const own = this._cfg.persistence?.usecases?.toolTransformation;
            const adapter = own?.adapter ?? this._cfg.persistence?.usecases?.document?.adapter ?? 'memory';
            const collection = own?.collection ?? 'GatewayToolTransformation';
            const documents = (suffix) => this._resolve('document', adapter, `${collection}${suffix}`, this._connectionCfg('mongodb'));
            const configurations = new ToolTransformationConfigurationService({
                configurations: new DocumentSecureDataConfigurationRepository(documents('Configuration'), { field: 'document' }),
                versions: new DocumentSecureDataPolicyVersionRepository(documents('Version'), { field: 'document', codePrefix: 'TOOL_TRANSFORMATION' }),
                tests: new DocumentSecureDataTestRepository(documents('Test')),
                toolsProvider,
                runtimeOptions,
                adminRoles,
            });
            this._singletons.toolTransformationService = await new ToolTransformationService({
                configurations,
                tenantResolver: new TenantResolver({ accountService, tenantService }),
                tenantService,
                configSeed: cfg,
                runtimeOptions,
                refreshMs: (cfg.refreshSeconds ?? 30) * 1000,
                adminRoles,
            }).init();
        }
        return this._singletons.toolTransformationService;
    }

    _secureDataStore() {
        const own = this._cfg.persistence?.usecases?.secureDataPolicy;
        return {
            adapter: own?.adapter ?? this._cfg.persistence?.usecases?.document?.adapter ?? 'memory',
            collection: own?.collection ?? 'GatewaySecureDataPolicy',
        };
    }

    /**
     * Builds the SecureDataGuard, always — whether protection is on is decided
     * per call by the policy service, so it can be switched on without a
     * redeploy. With protection off it is a pass-through.
     *
     * @param {object} deps
     * @param {SecureDataPolicyService} deps.policyService
     * @param {object} [deps.traceRepository] - Audit trail.
     * @param {object} [deps.telemetry]
     * @returns {SecureDataGuard}
     */
    buildSecureDataGuard({ policyService, traceRepository = null, telemetry = null }) {
        const secret = this._cfg.security?.apiKeyEncryptionSecret;
        return new SecureDataGuard({
            policyService,
            vaultRepository: this.buildSecureDataVault(),
            cipher: this._externalCipher()
                ? new LayeredCipher(this._externalCipher(), OpenBaoTransitCipher.isCiphertext, secret ? new AesCipher(secret, this._encryptionOpts()) : null)
                : (secret ? new AesCipher(secret, this._encryptionOpts()) : null),
            traceRepository,
            telemetry,
        });
    }

    /**
     * Validates a security.dataProtection block and builds what the guard
     * needs to apply it. Used by SecureDataPolicyService for the config value
     * at startup and for every policy saved through the API.
     *
     * Checks the cross-cutting requirements the policy alone can't: the
     * encryption secret for ANONYMIZE/REPLACE, and a surrogate generator
     * supporting every REPLACE entity.
     *
     * @param {object} cfg
     * @returns {{ policy, filterChain, surrogateGenerator }|null} null when `enabled: false`.
     * @throws {Error} If the policy is invalid.
     */
    buildSecureDataRuntime(cfg) {
        if (!cfg || cfg.enabled === false) {
            if (cfg) SecurityPolicy.from(cfg); // still validated, so a disabled policy can be enabled safely later
            return null;
        }
        const policy = SecurityPolicy.from(cfg);
        const secret = this._cfg.security?.apiKeyEncryptionSecret;
        if (policy.usesReversibleActions() && !secret) {
            throw new Error('[GatewayFactory] security.apiKeyEncryptionSecret is required when security.dataProtection has ANONYMIZE or REPLACE rules');
        }
        if (policy.usesReversibleActions() && !this.hasUsecase('secureDataVault')) {
            log.warn('persistence.usecases.secureDataVault not configured — the Secure Data vault is in-process (not shared across gateway replicas)');
        }
        return {
            policy,
            filterChain: this.buildPiiFilterChain(policy),
            surrogateGenerator: policy.replaceEntities().length ? this.buildSurrogateGenerator(policy, secret) : null,
        };
    }

    /**
     * A presidio filter's analyzerUrl: a URL is used as-is; anything else is the
     * name of an endpoint of THIS gateway (security.dataProtectionEndpoints).
     * Versions are immutable and may be shared by gateways of different
     * environments, so the stored policy names the service and each gateway
     * says where it is.
     *
     * @param {string} filterName
     * @param {string} analyzerUrl - URL, or endpoint name.
     * @returns {string} URL
     * @throws {Error} An endpoint name this gateway doesn't define.
     */
    /** A detector's `url`: a URL, or the name of an endpoint in security.contentDetectionEndpoints (one policy for every environment). */
    _contentDetectionEndpoint(detectorName, url) {
        if (typeof url !== 'string' || url.includes('://')) return url;
        const resolved = this._cfg.security?.contentDetectionEndpoints?.[url];
        if (!resolved) throw new Error(`[GatewayFactory] detector "${detectorName}": url "${url}" is neither a URL nor an endpoint in security.contentDetectionEndpoints`);
        return resolved;
    }

    _dataProtectionEndpoint(filterName, analyzerUrl) {
        if (typeof analyzerUrl !== 'string' || analyzerUrl.includes('://')) return analyzerUrl;
        const url = this._cfg.security?.dataProtectionEndpoints?.[analyzerUrl];
        if (!url) {
            throw new Error(`[GatewayFactory] filter "${filterName}": analyzerUrl "${analyzerUrl}" is neither a URL nor an endpoint in security.dataProtectionEndpoints`);
        }
        return url;
    }

    /**
     * One filter per enabled entry of policy.filters, resolved by its `type`
     * from the piiFilter registry, each with its own config block.
     *
     * @param {import('../../application/helper/secureData/SecurityPolicy')} policy
     * @returns {PiiFilterChain}
     */
    buildPiiFilterChain(policy) {
        return new PiiFilterChain(policy.enabledFilters.map(f => ({
            filter: this._resolve('piiFilter', f.type, f),
            languages: f.type === 'regex' ? null : (f.languages ?? null),
            entities: f.entities ?? null,
            required: f.required !== false,
        })));
    }

    /**
     * @param {import('../../application/helper/secureData/SecurityPolicy')} policy
     * @param {string} secret
     * @returns {object} ISurrogateGenerator
     */
    buildSurrogateGenerator(policy, secret) {
        const generator = this._resolve('surrogateGenerator', policy.replace.generator, policy, secret);
        const unsupported = policy.replaceEntities().filter(e => !generator.supports(e));
        if (unsupported.length) {
            throw new Error(`[GatewayFactory] security.dataProtection: REPLACE is not supported for ${unsupported.join(', ')} by surrogate generator "${policy.replace.generator}"`);
        }
        return generator;
    }

    /**
     * persistence.usecases.secureDataVault — optional. Falls back to an
     * in-process store when not configured (warned about by
     * buildSecureDataRuntime() once a policy actually needs the vault).
     *
     * @returns {object} ISecureDataVaultRepository
     */
    buildSecureDataVault() {
        if (!this.hasUsecase('secureDataVault')) return this._resolve('secureDataVault', 'memory');
        const { adapter, prefix } = this._usecase('secureDataVault');
        if (adapter !== 'memory' && !prefix) throw new Error('[GatewayFactory] persistence.usecases.secureDataVault requires prefix');
        return this._resolve('secureDataVault', adapter, prefix);
    }

    // ─── LLM models ───────────────────────────────────────────────────────────

    /**
     * Builds (once) and initializes the LlmModelService: models added at runtime
     * through the API, on top of each adapter's card, loaded into llmProvider's
     * index. persistence.usecases.llmModel is optional — in-process when unset
     * (warned: not shared across replicas). With redis, every change is also
     * published (Redis pub/sub) so the other replicas reload right away; the
     * refreshSeconds reload covers a lost notification (and cluster mode, where
     * pub/sub isn't wired).
     *
     * init() throws if the stored models can't be read, so the gateway never
     * starts with an incomplete model catalog.
     *
     * @param {{ llmProvider: LlmProvider }} deps
     * @returns {Promise<LlmModelService>}
     */
    async buildLlmModelService({ llmProvider }) {
        if (!this._singletons.llmModelService) {
            const configured = this.hasUsecase('llmModel');
            const usecase = configured ? this._usecase('llmModel') : { adapter: 'memory' };
            if (!configured) log.warn('persistence.usecases.llmModel not configured — LLM models added through the API are in-process (not shared across gateway replicas)');
            if (usecase.adapter !== 'memory' && !usecase.prefix) throw new Error('[GatewayFactory] persistence.usecases.llmModel requires prefix');
            const prefix = usecase.prefix ?? 'gw:llm:';
            const redis = this._connectionCfg('redis');
            const messageProvider = usecase.adapter === 'redis' && !redis.clusterMode
                ? new RedisPubSubMessageProvider(this._ioredisOptions(redis))
                : null;
            this._singletons.llmModelService = await new LlmModelService({
                repository: this._resolve('llmModel', usecase.adapter, prefix),
                llmProvider,
                messageProvider,
                channel: `${prefix}models:changed`,
                refreshMs: (usecase.refreshSeconds ?? 30) * 1000,
                adminRoles: this._cfg.security?.llmModelAdminRoles ?? null,
            }).init();
        }
        return this._singletons.llmModelService;
    }

    /**
     * Usage records (persistence.usecases.usage) — one per LLM call, recorded
     * by the `usage` stage of LlmCallPipeline. Optional: without the usecase
     * nothing is recorded and the usage API answers 404 USAGE_NOT_CONFIGURED.
     *
     *   usage:
     *     adapter:       mongodb             # mongodb | clickhouse | messaging | memory
     *     collection:    GatewayUsage # mongodb: collection — clickhouse: table
     *     retentionDays: 90                   # mongodb/clickhouse TTL
     *     batchSize:     500                  # records per write
     *     flushSeconds:  2                    # max wait before a write
     *     captureContent: false               # store the (protected) prompt/response
     *     # messaging only:
     *     provider:      kafka                # kafka (connections.kafka) | redis (Redis Streams, connections.redis)
     *     topic:         usage                # with provider redis, the stream key is prefix + topic
     *     prefix:        "gw:"
     *
     * Reading: security.usageAdminRoles see every record, anyone else only their own.
     *
     * @param {{ accountService?: object, telemetry?: object }} [deps]
     * @returns {Promise<UsageService|null>}
     */
    async buildUsageService({ accountService = null, telemetry = null } = {}) {
        if (!this.hasUsecase('usage')) return null;
        if (!this._singletons.usageService) {
            const usecase = this._usecase('usage');
            if (['mongodb', 'clickhouse'].includes(String(usecase.adapter).toLowerCase()) && !usecase.collection) {
                throw new Error(`[GatewayFactory] persistence.usecases.usage (${usecase.adapter}) requires collection`);
            }
            if (String(usecase.adapter).toLowerCase() === 'memory') {
                log.warn('persistence.usecases.usage is memory — usage records are in-process (not shared across replicas, lost on restart)');
            }
            const repository = this._resolve('usage', usecase.adapter, usecase);
            if (typeof repository.init === 'function') await repository.init();
            this._singletons.usageService = new UsageService({
                repository,
                accountService,
                telemetry,
                adminRoles: this._cfg.security?.usageAdminRoles ?? null,
                tenantAdminRoles: this._cfg.security?.usageTenantAdminRoles ?? null,
                captureContent: usecase.captureContent === true,
                batchSize: usecase.batchSize ?? 500,
                flushMs: (usecase.flushSeconds ?? 2) * 1000,
            }).start();
        }
        return this._singletons.usageService;
    }

    /**
     * Model prices (FinOps). Card prices
     * (`models[].price`) always apply; prices added at runtime need the usecase:
     *
     *   llmPrice:
     *     adapter:        redis        # redis (prefix) | mongodb (collection) | memory
     *     prefix:         "gw:prices:"
     *     refreshSeconds: 30
     *
     * security.finopsAdminRoles restricts who can set prices.
     * @param {{ llmProvider: object }} deps
     * @returns {Promise<PriceCatalog>}
     */
    async buildPriceCatalog({ llmProvider }) {
        if (!this._singletons.priceCatalog) {
            let repository = null;
            if (this.hasUsecase('llmPrice')) {
                const usecase = this._usecase('llmPrice');
                const adapter = String(usecase.adapter).toLowerCase();
                if (adapter === 'redis' && !usecase.prefix) throw new Error('[GatewayFactory] persistence.usecases.llmPrice (redis) requires prefix');
                if (adapter === 'mongodb' && !usecase.collection) throw new Error('[GatewayFactory] persistence.usecases.llmPrice (mongodb) requires collection');
                if (adapter === 'memory') log.warn('persistence.usecases.llmPrice is memory — prices set through the API are in-process (not shared across replicas)');
                repository = this._resolve('llmPrice', usecase.adapter, usecase);
            }
            this._singletons.priceCatalog = await new PriceCatalog({
                llmProvider,
                repository,
                adminRoles: this._cfg.security?.finopsAdminRoles ?? null,
                refreshMs: (this._cfg.persistence?.usecases?.llmPrice?.refreshSeconds ?? 30) * 1000,
            }).init();
        }
        return this._singletons.priceCatalog;
    }

    /**
     * FinOps limits — budgets (cost) and quotas (tokens/requests). Off (null) unless limits are
     * configured (`finops.limits`) or stored (`persistence.usecases.finopsLimit`):
     *
     *   persistence:
     *     usecases:
     *       finopsLimit:   { adapter: mongodb, collection: GatewayLimits, refreshSeconds: 30 }  # or memory
     *       finopsCounter: { adapter: redis, prefix: "gw:finops:" }                           # or memory
     *   finops:
     *     failMode: open          # open (default): counter store down → calls go through | closed → 503
     *     limits: [ … ]           # created on start when missing (API edits are kept)
     *   security:
     *     finopsAdminRoles: [ai-admin]
     *
     * @returns {Promise<LimitService|null>}
     */
    async buildLimitService() {
        const seed = this._cfg.finops?.limits ?? [];
        if (!Array.isArray(seed)) throw new Error('[GatewayFactory] finops.limits must be a list');
        if (!this.hasUsecase('finopsLimit') && !seed.length) return null;
        if (!this._singletons.limitService) {
            let repository;
            if (this.hasUsecase('finopsLimit')) {
                const usecase = this._usecase('finopsLimit');
                if (String(usecase.adapter).toLowerCase() === 'mongodb' && !usecase.collection) throw new Error('[GatewayFactory] persistence.usecases.finopsLimit (mongodb) requires collection');
                repository = this._resolve('finopsLimit', usecase.adapter, usecase);
            } else {
                repository = new MemoryLimitRepository(); // config-only limits
            }
            const { counterStore, counterPrefix } = this._counters();
            this._singletons.limitService = await new LimitService({
                repository,
                counterStore,
                counterPrefix,
                adminRoles: this._cfg.security?.finopsAdminRoles ?? null,
                seed,
                refreshMs: (this._cfg.persistence?.usecases?.finopsLimit?.refreshSeconds ?? 30) * 1000,
            }).init();
        }
        return this._singletons.limitService;
    }

    /**
     * Per-consumer rate limits. Off (null) without rules:
     *
     *   rateLimits:
     *     failMode: open                        # open (default) | closed → 503 when the store is down
     *     rules:
     *       - { scope: tenant, rpm: 600, tpm: 2000000 }
     *       - { scope: tenant, id: acme, rpm: 1200 }   # per-id override
     *       - { scope: user, rpm: 60 }
     *   persistence:
     *     usecases:
     *       rateLimit: { adapter: redis, prefix: "gw:ratelimit:" }   # or memory (warning)
     *
     * @returns {{ rules: object[], bucketStore: object, prefix: string, failMode: string }|null}
     */
    buildRateLimits({ force = false } = {}) {
        const rules = RateLimitRule.normalize(this._cfg.rateLimits?.rules ?? []);
        if (!rules.length && !force) return null;
        if (!this._singletons.rateLimits) {
            const { bucketStore, bucketPrefix: prefix } = this._buckets();
            this._singletons.rateLimits = { rules, bucketStore, prefix, failMode: this._cfg.rateLimits?.failMode ?? 'open' };
        }
        return this._singletons.rateLimits;
    }

    /**
     * Provider-side RPM/TPM per LLM / model / API key (providerLimits.rules), on the shared token
     * bucket store (persistence.usecases.rateLimit). `force`: built empty (runtime config).
     * @returns {ProviderLimiter|null}
     */
    buildProviderLimiter({ telemetry = null, force = false } = {}) {
        const cfg = ProviderLimiter.normalize(this._cfg.providerLimits ?? {});
        if (!cfg.rules.length && !force) return null;
        if (!this._singletons.providerLimiter) {
            const { bucketStore, bucketPrefix } = this._buckets();
            this._singletons.providerLimiter = new ProviderLimiter({ config: this._cfg.providerLimits ?? {}, bucketStore, prefix: bucketPrefix, telemetry });
        }
        return this._singletons.providerLimiter;
    }

    /**
     * How much each Tenant may use of each LLM (the `limits` of its LLM entries), on the shared token
     * bucket store; `rateLimits.failMode` applies when the store is down.
     * @returns {TenantLlmLimiter}
     */
    buildTenantLlmLimiter({ tenantLookup, accountLookup = null, callerDirectory, telemetry = null }) {
        if (!this._singletons.tenantLlmLimiter) {
            const { bucketStore, bucketPrefix } = this._buckets();
            this._singletons.tenantLlmLimiter = new TenantLlmLimiter({
                tenantLookup, accountLookup, callerDirectory, bucketStore, prefix: bucketPrefix, telemetry,
                failMode: this._cfg.rateLimits?.failMode ?? 'open',
            });
        }
        return this._singletons.tenantLlmLimiter;
    }

    /** Token bucket store (persistence.usecases.rateLimit), shared by LLM and tool rate limits. @private */
    _buckets() {
        if (!this._singletons.buckets) {
            let bucketStore;
            let bucketPrefix = 'gw:ratelimit:';
            if (this.hasUsecase('rateLimit')) {
                const usecase = this._usecase('rateLimit');
                if (String(usecase.adapter).toLowerCase() === 'redis' && !usecase.prefix) throw new Error('[GatewayFactory] persistence.usecases.rateLimit (redis) requires prefix');
                bucketPrefix = usecase.prefix ?? bucketPrefix;
                bucketStore = this._resolve('rateLimit', usecase.adapter, usecase);
            } else {
                log.warn('persistence.usecases.rateLimit not configured — rate limit buckets are in-process (each replica limits on its own)');
                bucketStore = new MemoryTokenBucketStore();
            }
            this._singletons.buckets = { bucketStore, bucketPrefix };
        }
        return this._singletons.buckets;
    }

    /** Counter store (persistence.usecases.finopsCounter), shared by FinOps limits and tool quotas. @private */
    _counters() {
        if (!this._singletons.counters) {
            let counterStore;
            let counterPrefix = 'gw:finops:';
            if (this.hasUsecase('finopsCounter')) {
                const usecase = this._usecase('finopsCounter');
                if (String(usecase.adapter).toLowerCase() === 'redis' && !usecase.prefix) throw new Error('[GatewayFactory] persistence.usecases.finopsCounter (redis) requires prefix');
                counterPrefix = usecase.prefix ?? counterPrefix;
                counterStore = this._resolve('finopsCounter', usecase.adapter, usecase);
            } else {
                log.warn('persistence.usecases.finopsCounter not configured — limit counters are in-process (each replica counts on its own)');
                counterStore = new MemoryCounterStore();
            }
            this._singletons.counters = { counterStore, counterPrefix };
        }
        return this._singletons.counters;
    }

    /**
     * Rate limits and quotas on MCP tool calls (ToolLimitGuard). Off (null) without rules:
     *
     *   toolLimits:
     *     failMode: open                                   # open (default) | closed → 503 when a store is down
     *     rules:
     *       - { tools: ['crm__*'], scope: user, rpm: 30 }                    # rate → persistence.usecases.rateLimit
     *       - { tools: ['sms__send'], scope: tenant, limit: 1000, window: day } # quota → persistence.usecases.finopsCounter
     *
     * @returns {{ rules: object[], bucketStore, bucketPrefix, counterStore, counterPrefix, failMode }|null}
     */
    buildToolLimits() {
        const rules = ToolLimitGuard.normalize(this._cfg.toolLimits?.rules ?? []);
        if (!rules.length) return null;
        const buckets = rules.some(r => r.kind === 'rate') ? this._buckets() : {};
        const counters = rules.some(r => r.kind === 'quota') ? this._counters() : {};
        return { rules, ...buckets, ...counters, failMode: this._cfg.toolLimits?.failMode ?? 'open' };
    }

    /**
     * Exact response cache. Off (null) without a
     * `cache` block with at least one enabled rule:
     *
     *   cache:
     *     defaultTtlSeconds: 3600
     *     maxEntryBytes: 262144
     *     allowNonDeterministic: false
     *     rules:                                  # the last matching rule decides
     *       - { models: ['*'], enabled: false }
     *       - { tenants: [acme], models: [claude-haiku-4-5], enabled: true, ttlSeconds: 86400 }
     *     semantic:                               # optional, also needs `semantic: true` on a rule
     *       enabled: true
     *       embeddingModel: text-embedding-3-small
     *       threshold: 0.95
     *       maxMessages: 1
     *   persistence:
     *     usecases:
     *       responseCache: { adapter: redis, prefix: "gw:cache:" }   # or memory (warning)
     *       semanticCache: { adapter: qdrant, collection: GatewaySemanticCache }   # or memory (warning)
     *     connections:
     *       qdrant: $BEE_AI_QDRANT_CONNECTION     # {"url":"http://qdrant:6333","apiKey":"…"}
     *
     * @returns {ResponseCacheService|null}
     */
    buildResponseCache({ callerDirectory = null, telemetry = null, force = false } = {}) {
        const cfg = this._cfg.cache ?? (force ? {} : null);
        if (!cfg) return null;
        const rules = ResponseCacheService.normalizeRules(cfg.rules ?? []); // throws on an invalid block
        if (!rules.some(r => r.enabled) && !force) return null;
        if (!this._singletons.responseCache) {
            let store;
            if (this.hasUsecase('responseCache')) {
                const usecase = this._usecase('responseCache');
                if (String(usecase.adapter).toLowerCase() === 'redis' && !usecase.prefix) throw new Error('[GatewayFactory] persistence.usecases.responseCache (redis) requires prefix');
                store = this._resolve('responseCache', usecase.adapter, usecase);
            } else {
                log.warn('persistence.usecases.responseCache not configured — the response cache is in-process (each replica caches on its own)');
                store = new MemoryResponseCache();
            }
            this._singletons.responseCache = new ResponseCacheService({
                store, callerDirectory, telemetry, rules,
                semantic: this._semanticCacheConfig(cfg.semantic),
                defaultTtlSeconds: cfg.defaultTtlSeconds ?? 3600,
                maxEntryBytes: cfg.maxEntryBytes ?? 262144,
                allowNonDeterministic: cfg.allowNonDeterministic === true,
            });
        }
        return this._singletons.responseCache;
    }

    /**
     * Cache of read-only MCP tool results (`toolCache.rules`). Off (null) without rules unless
     * `force` (runtime config on: built empty so it can be enabled later). Same store as the LLM
     * response cache (persistence.usecases.responseCache), else in-process.
     * @returns {ToolResultCache|null}
     */
    buildToolResultCache({ callerDirectory = null, toolPolicies = null, telemetry = null, force = false } = {}) {
        const cfg = this._cfg.toolCache ?? null;
        ToolResultCache.normalize(cfg ?? {}); // throws on an invalid block
        if (!cfg?.rules?.length && !force) return null;
        let store;
        if (this.hasUsecase('responseCache')) {
            const usecase = this._usecase('responseCache');
            store = this._singletons.toolCacheStore ??= this._resolve('responseCache', usecase.adapter, usecase);
        } else {
            if (cfg?.rules?.length) log.warn('persistence.usecases.responseCache not configured — the tool result cache is in-process (each replica caches on its own)');
            store = new MemoryResponseCache();
        }
        return new ToolResultCache({ store, config: cfg ?? {}, callerDirectory, toolPolicies, telemetry });
    }

    /**
     * Content guardrails. Off (null) without
     * `guardrails.policies` — see GuardrailPolicy for the shape. Custom detectors:
     * factory.register('contentDetector', 'my-type', cfg => new MyDetector(cfg)).
     * @returns {ContentGuard|null}
     */
    buildContentGuard({ tenantLookup = null, toolMode = null, traceRepository = null, telemetry = null, force = false } = {}) {
        const cfg = this._cfg.guardrails ?? {};
        if ((!cfg.policies || !Object.keys(cfg.policies).length) && !force) return null;
        if (!this._singletons.contentGuard) {
            this._singletons.contentGuard = new ContentGuard({
                policies: cfg.policies,
                defaultPolicy: cfg.default ?? null,
                detectorFactory: (d) => this._resolve('contentDetector', String(d.type), d),
                tenantLookup, toolMode, traceRepository, telemetry,
            });
        }
        return this._singletons.contentGuard;
    }

    /**
     * IP allow-lists: security.allowedCidrs (global), Tenant.network.allowedCidrs,
     * security.trustProxy (X-Forwarded-For honoured only then; true = 1 proxy, or a hop count).
     * Always built (cheap): without lists it only fixes the client address for audit.
     */
    buildNetworkGuard({ tenantLookup = null } = {}) {
        const sec = this._cfg.security ?? {};
        return new NetworkGuard({ allowedCidrs: sec.allowedCidrs ?? [], trustProxy: sec.trustProxy ?? false, tenantLookup });
    }

    /**
     * Audit trail — off without persistence.usecases.audit:
     *
     *   audit:
     *     adapter: clickhouse        # clickhouse (collection = table; persistence.connections.clickhouse) |
     *     collection: GatewayAudit   # mongodb (collection) | messaging (provider kafka|redis, topic) | memory
     *     failMode: open             # closed = refuse admin changes while the audit store fails (D11)
     *   security.auditReaderRoles: [auditor]
     * @returns {Promise<AuditService|null>}
     */
    async buildAuditService({ telemetry = null } = {}) {
        if (!this.hasUsecase('audit')) return null;
        if (!this._singletons.auditService) {
            const u = this._usecase('audit');
            const adapter = String(u.adapter ?? 'memory').toLowerCase();
            let repository;
            if (adapter === 'clickhouse') {
                if (!u.collection) throw new Error('[GatewayFactory] persistence.usecases.audit (clickhouse) requires collection');
                repository = await new ClickHouseAuditRepository(this._connectionCfg('clickhouse'), u.collection).init();
            } else if (adapter === 'mongodb') {
                if (!u.collection) throw new Error('[GatewayFactory] persistence.usecases.audit (mongodb) requires collection');
                repository = new MongoDbAuditRepository(this._connectionCfg('mongodb'), u.collection);
            } else if (adapter === 'messaging') {
                repository = new MessagingAuditRepository({ messageProvider: this._usageMessageProvider(u), topic: u.topic ?? 'audit' });
            } else if (adapter === 'memory') {
                log.warn('persistence.usecases.audit is memory — the audit trail is lost on restart');
                repository = new MemoryAuditRepository();
            } else {
                throw new Error(`[GatewayFactory] Unknown audit adapter "${adapter}". Available: clickhouse, mongodb, messaging, memory`);
            }
            this._singletons.auditService = new AuditService({
                repository, telemetry,
                readerRoles: this._cfg.security?.auditReaderRoles ?? null,
                failMode: u.failMode ?? 'open',
                batchSize: u.batchSize ?? 200,
                flushMs: (u.flushSeconds ?? 2) * 1000,
            }).start();
        }
        return this._singletons.auditService;
    }

    /**
     * Prompt management — off without persistence.usecases.prompts:
     *   prompts: { adapter: mongodb, collection: GatewayPrompts }   # or memory
     *   security.promptAdminRoles: [prompt-admin]
     * @returns {PromptService|null}
     */
    buildPromptService() {
        if (!this.hasUsecase('prompts')) return null;
        if (!this._singletons.promptService) {
            const u = this._usecase('prompts');
            const adapter = String(u.adapter ?? 'memory').toLowerCase();
            let repository;
            if (adapter === 'mongodb') {
                if (!u.collection) throw new Error('[GatewayFactory] persistence.usecases.prompts (mongodb) requires collection');
                repository = new MongoDbPromptRepository(this._connectionCfg('mongodb'), u.collection);
            } else if (adapter === 'memory') {
                log.warn('persistence.usecases.prompts is memory — prompts are lost on restart and not shared across replicas');
                repository = new MemoryPromptRepository();
            } else {
                throw new Error(`[GatewayFactory] Unknown prompts adapter "${adapter}". Available: mongodb, memory`);
            }
            this._singletons.promptService = new PromptService({ repository, adminRoles: this._cfg.security?.promptAdminRoles ?? null });
        }
        return this._singletons.promptService;
    }

    /**
     * Document text extraction (`documents: { extract: auto|always|off, maxBytes, maxChars, extractor }`):
     * on by default in `auto` mode (only for models without the `file` capability).
     * @returns {DocumentExtractionStage|null} null with extract: off
     */
    buildDocumentExtractionStage({ llmProvider = null, telemetry = null } = {}) {
        const cfg = this._cfg.documents ?? {};
        const norm = DocumentExtractionStage.normalize(cfg);
        if (norm.extract === 'off') return null;
        const extractor = this._resolve('documentExtractor', cfg.extractor ?? 'builtin', cfg);
        return new DocumentExtractionStage({ extractor, llmProvider, config: cfg, telemetry });
    }

    /**
     * Server-side conversation memory for the stateless chat routes (request extension
     * `memory: { sessionId, parentSessionId, topK }` / X-Session-Id headers):
     *   persistence.usecases.conversationMemory: { adapter: mongodb, collection: GatewayConversationMemory, retentionDays: 30 }  # or memory
     *   memory: { defaultTopK: 20, maxTopK: 200, failMode: open }
     * Messages are encrypted at rest when security.apiKeyEncryptionSecret (or a secrets provider) exists.
     * @returns {ConversationMemoryStage|null}
     */
    buildConversationMemoryStage({ telemetry = null } = {}) {
        if (!this.hasUsecase('conversationMemory')) return null;
        if (!this._singletons.conversationMemoryStage) {
            const u = this._usecase('conversationMemory');
            const adapter = String(u.adapter ?? 'memory').toLowerCase();
            let repository;
            if (adapter === 'mongodb') {
                if (!u.collection) throw new Error('[GatewayFactory] persistence.usecases.conversationMemory (mongodb) requires collection');
                repository = new MongoDbConversationMemoryRepository(this._connectionCfg('mongodb'), u.collection, { retentionDays: u.retentionDays ?? null });
            } else if (adapter === 'memory') {
                log.warn('persistence.usecases.conversationMemory is memory — conversations are in-process (not shared across replicas, lost on restart)');
                repository = new MemoryConversationMemoryRepository();
            } else {
                throw new Error(`[GatewayFactory] Unknown conversationMemory adapter "${adapter}". Available: mongodb, memory`);
            }
            const secret = this._cfg.security?.apiKeyEncryptionSecret;
            const cipher = this._externalCipher()
                ? new LayeredCipher(this._externalCipher(), OpenBaoTransitCipher.isCiphertext, secret ? new AesCipher(secret, this._encryptionOpts()) : null)
                : (secret ? new AesCipher(secret, this._encryptionOpts()) : null);
            if (!cipher) log.warn('conversation memory without security.apiKeyEncryptionSecret — messages are stored unencrypted');
            const m = this._cfg.memory ?? {};
            this._singletons.conversationMemoryStage = new ConversationMemoryStage({
                repository, cipher, telemetry,
                defaultTopK: m.defaultTopK ?? 20, maxTopK: m.maxTopK ?? 200, failMode: m.failMode ?? 'open',
            });
        }
        return this._singletons.conversationMemoryStage;
    }

    /**
     * User feedback — needs usage records (feedback is attached to one):
     *   persistence.usecases.feedback: { adapter: mongodb, collection: GatewayFeedback }   # or memory
     * @returns {FeedbackService|null}
     */
    buildFeedbackService({ usageRepository = null } = {}) {
        if (!this.hasUsecase('feedback')) return null;
        if (!usageRepository || usageRepository.readable === false) throw new Error('[GatewayFactory] persistence.usecases.feedback needs queryable usage records (persistence.usecases.usage: mongodb | clickhouse | memory)');
        if (!this._singletons.feedbackService) {
            const u = this._usecase('feedback');
            const adapter = String(u.adapter ?? 'memory').toLowerCase();
            let repository;
            if (adapter === 'mongodb') {
                if (!u.collection) throw new Error('[GatewayFactory] persistence.usecases.feedback (mongodb) requires collection');
                repository = new MongoDbFeedbackRepository(this._connectionCfg('mongodb'), u.collection);
            } else if (adapter === 'memory') {
                log.warn('persistence.usecases.feedback is memory — feedback is lost on restart');
                repository = new MemoryFeedbackRepository();
            } else {
                throw new Error(`[GatewayFactory] Unknown feedback adapter "${adapter}". Available: mongodb, memory`);
            }
            this._singletons.feedbackService = new FeedbackService({ repository, usageRepository, adminRoles: this._cfg.security?.usageAdminRoles ?? null });
        }
        return this._singletons.feedbackService;
    }

    /**
     * Batch API: persistence.usecases.batch { adapter: mongodb + collection | memory } —
     * files, batches and the leased work queue on the same store (D15: no new dependencies);
     * `batch` block: concurrency, pollSeconds, leaseSeconds, maxAttempts, maxFileBytes, maxLines,
     * workers (false: this replica serves the API only); security.batchAdminRoles see every batch.
     * @param {{ executor: Function }} deps - runs one line through the gateway (OpenAiBatch)
     * @returns {Promise<BatchService|null>}
     */
    async buildBatchService({ executor }) {
        if (!this.hasUsecase('batch')) return null;
        if (!this._singletons.batchService) {
            const u = this._usecase('batch');
            const adapter = String(u.adapter ?? 'memory').toLowerCase();
            let repository;
            if (adapter === 'mongodb') {
                if (!u.collection) throw new Error('[GatewayFactory] persistence.usecases.batch (mongodb) requires collection');
                repository = new MongoDbBatchRepository(this._connectionCfg('mongodb'), u.collection);
                await repository.init();
            } else if (adapter === 'memory') {
                log.warn('persistence.usecases.batch is memory — batches are lost on restart and not shared across replicas');
                repository = new MemoryBatchRepository();
            } else {
                throw new Error(`[GatewayFactory] Unknown batch adapter "${adapter}". Available: mongodb, memory`);
            }
            const b = this._cfg.batch ?? {};
            const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
            this._singletons.batchService = new BatchService({
                repository, executor,
                adminRoles: this._cfg.security?.batchAdminRoles ?? [],
                concurrency: num(b.concurrency, 4),
                pollMs: num(b.pollSeconds, 1) * 1000,
                leaseMs: num(b.leaseSeconds, 300) * 1000,
                maxAttempts: num(b.maxAttempts, 3),
                maxFileBytes: num(b.maxFileBytes, 50 * 1024 * 1024),
                maxLines: num(b.maxLines, 50000),
            });
        }
        return this._singletons.batchService;
    }

    /**
     * Knowledge / RAG: persistence.usecases.knowledge { adapter: qdrant + collection | memory }
     * + knowledge { embeddingModel (required), chunkChars, chunkOverlap, maxResults, minScore }.
     * @param {{ embed: Function, tenantOf: Function }} deps
     * @returns {KnowledgeService|null}
     */
    buildKnowledgeService({ embed, tenantOf }) {
        if (!this.hasUsecase('knowledge')) return null;
        const k = this._cfg.knowledge ?? {};
        if (!k.embeddingModel) throw new Error('[GatewayFactory] persistence.usecases.knowledge requires knowledge.embeddingModel (a model with type: embedding)');
        const u = this._usecase('knowledge');
        const adapter = String(u.adapter ?? 'memory').toLowerCase();
        if (adapter === 'qdrant' && !u.collection) throw new Error('[GatewayFactory] persistence.usecases.knowledge (qdrant) requires collection');
        if (adapter === 'memory') log.warn('persistence.usecases.knowledge is memory — knowledge is lost on restart and not shared across replicas');
        const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
        return new KnowledgeService({
            vectorStore: this._resolve('knowledge', adapter, u), embed, tenantOf,
            chunkChars: num(k.chunkChars, 1200), chunkOverlap: Number.isFinite(Number(k.chunkOverlap)) ? Number(k.chunkOverlap) : 150,
            maxResults: num(k.maxResults, 10), minScore: Number.isFinite(Number(k.minScore)) ? Number(k.minScore) : 0.2,
        });
    }

    /** Whether config sections can be edited at runtime (persistence.usecases.runtimeConfig). */
    get runtimeConfigEnabled() {
        return this.hasUsecase('runtimeConfig');
    }

    /**
     * Runtime config — routing.models, rateLimits, cache and guardrails editable
     * without a redeploy (GET/PUT/DELETE /admin/config/{section}):
     *
     *   persistence.usecases.runtimeConfig:
     *     adapter: redis                 # redis (prefix; + pub/sub change notification) | mongodb (collection) | memory
     *     prefix:  "gw:"
     *     refreshSeconds: 30
     *   security.runtimeConfigAdminRoles: [gateway-admin]
     * @returns {Promise<RuntimeConfigStore|null>}
     */
    async buildRuntimeConfigStore({ sections }) {
        if (!this.runtimeConfigEnabled) return null;
        if (!this._singletons.runtimeConfig) {
            const usecase = this._usecase('runtimeConfig');
            const adapter = String(usecase.adapter ?? 'memory').toLowerCase();
            let repository;
            let messageProvider = null;
            if (adapter === 'redis') {
                if (!usecase.prefix) throw new Error('[GatewayFactory] persistence.usecases.runtimeConfig (redis) requires prefix');
                repository = new RedisRuntimeConfigRepository({ connection: this._connectionCfg('redis'), prefix: usecase.prefix });
                const redis = this._connectionCfg('redis');
                if (!redis.clusterMode) messageProvider = new RedisPubSubMessageProvider(this._ioredisOptions(redis));
            } else if (adapter === 'mongodb') {
                if (!usecase.collection) throw new Error('[GatewayFactory] persistence.usecases.runtimeConfig (mongodb) requires collection');
                repository = new MongoDbRuntimeConfigRepository({ connection: this._connectionCfg('mongodb'), collection: usecase.collection });
            } else if (adapter === 'memory') {
                log.warn('persistence.usecases.runtimeConfig is memory — runtime changes are in-process (not shared across replicas)');
                repository = new MemoryRuntimeConfigRepository();
            } else {
                throw new Error(`[GatewayFactory] Unknown runtimeConfig adapter "${adapter}". Available: redis, mongodb, memory`);
            }
            const channel = `${usecase.prefix ?? 'gw:'}runtime-config:changed`;
            this._singletons.runtimeConfig = await new RuntimeConfigStore({
                repository, sections, messageProvider, channel,
                refreshMs: (usecase.refreshSeconds ?? 30) * 1000,
                adminRoles: this._cfg.security?.runtimeConfigAdminRoles ?? null,
            }).init();
        }
        return this._singletons.runtimeConfig;
    }

    /** cache.semantic → { vectorStore, embeddingModel, threshold, maxMessages }, or null when off. */
    _semanticCacheConfig(semantic) {
        if (!semantic?.enabled) return null;
        if (typeof semantic.embeddingModel !== 'string' || !semantic.embeddingModel) throw new Error('[GatewayFactory] cache.semantic.embeddingModel is required when cache.semantic.enabled');
        const threshold = semantic.threshold ?? 0.95;
        if (!(typeof threshold === 'number' && threshold > 0 && threshold <= 1)) throw new Error('[GatewayFactory] cache.semantic.threshold must be in (0, 1]');
        const maxMessages = semantic.maxMessages ?? 1;
        if (!(Number.isInteger(maxMessages) && maxMessages >= 1)) throw new Error('[GatewayFactory] cache.semantic.maxMessages must be a positive integer');
        let vectorStore;
        if (this.hasUsecase('semanticCache')) {
            const usecase = this._usecase('semanticCache');
            if (String(usecase.adapter).toLowerCase() === 'qdrant' && !usecase.collection) throw new Error('[GatewayFactory] persistence.usecases.semanticCache (qdrant) requires collection');
            vectorStore = this._resolve('semanticCache', usecase.adapter, usecase);
        } else {
            log.warn('persistence.usecases.semanticCache not configured — the semantic cache is in-process (each replica caches on its own)');
            vectorStore = new MemoryVectorStore();
        }
        return { vectorStore, embeddingModel: semantic.embeddingModel, threshold, maxMessages };
    }

    /** IMessageProvider for usage.adapter = messaging. */
    _usageMessageProvider(usecase) {
        const provider = String(usecase.provider ?? 'kafka').toLowerCase();
        if (provider === 'kafka') {
            const KafkaMessageProvider = require('./../output/messaging/KafkaMessageProvider.js');
            const kafka = this._connectionCfg('kafka');
            if (!kafka.brokers) throw new Error('[GatewayFactory] persistence.usecases.usage (messaging/kafka) requires persistence.connections.kafka.brokers');
            return new KafkaMessageProvider({ brokers: kafka.brokers, clientId: kafka.clientId ?? 'blz-ai-gateway', ssl: kafka.ssl, sasl: kafka.sasl });
        }
        if (provider === 'redis') {
            return new RedisStreamsMessageProvider({ redisConfig: this._ioredisOptions(this._connectionCfg('redis')), keyPrefix: usecase.prefix ?? 'gw:', maxLen: usecase.maxLen ?? 100000 });
        }
        throw new Error(`[GatewayFactory] persistence.usecases.usage.provider "${provider}" unknown. Available: kafka, redis`);
    }

    /** persistence.connections.redis (blz-redis shape) → ioredis options, for the pub/sub connections. */
    _ioredisOptions(redis) {
        const options = { host: redis.host, port: redis.port, db: redis.db, username: redis.user, password: redis.password };
        if (redis.tls) options.tls = { servername: redis.servername, rejectUnauthorized: redis.rejectUnauthorized === true };
        return Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
    }

    // ─── Gateway connections ──────────────────────────────────────────────────

    buildMcpConnections() {
        return this._mcpConnectionsConfigParser.parseMcp(this._cfg);
    }

    buildAgentConnections() {
        return this._mcpConnectionsConfigParser.parseAgent(this._cfg);
    }

    // ─── Authentication (Auth A) ─────────────────────────────────────────────

    /**
     * Builds the AuthenticationService for Auth A (protecting this gateway's endpoints).
     * Transport adapters (Http, HttpSse, WebSocket) call gateway.authenticate(headers)
     * which delegates here.
     *
     * Returns null when adapter is 'none' or not configured — open access.
     *
     * @returns {AuthenticationService|null}
     */
    buildAuthentication() {
        const cfg = this._cfg.authentication ?? {};
        return this._resolveAuthenticationAdapter(cfg.adapter ?? 'none', cfg);
    }

    /**
     * Builds the AuthenticationService for a specific transport.
     * If the transport defines its own `authentication` block, that takes precedence.
     * Falls back to the global `authentication` config.
     * Returns null when resolved adapter is 'none' or nothing is configured.
     *
     * @param {string} transportName - e.g. 'webSocket', 'http', 'httpSse'
     * @returns {AuthenticationService|null}
     */
    buildAuthenticationForTransport(transportName) {
        const transportCfg = this._cfg.transports?.[transportName];
        const override = transportCfg?.authentication;

        if (override) {
            // adapter: none → open access for this transport
            if ((override.adapter ?? 'none') === 'none') return null;
            // merge: transport fields take precedence, global fills the rest
            const global = this._cfg.authentication ?? {};
            const merged = { ...global, ...override };
            return this._resolveAuthenticationAdapter(merged.adapter, merged);
        }

        // no override → use global
        return this.buildAuthentication();
    }

    /**
     * buildAuthenticationForTransport() for an AiGateway transport, refusing an open one: a transport
     * left without authentication (adapter none) is logged as a warning at startup, and with
     * `security.requireAuthentication: true` it fails the start — LLM, tool and voice traffic open to
     * anyone who reaches the port is never what a deployment wants.
     */
    _transportAuthentication(transportName) {
        const service = this.buildAuthenticationForTransport(transportName);
        if (!service) {
            const msg = `transports.${transportName} has no authentication (authentication.adapter: none)`;
            if (this._cfg.security?.requireAuthentication === true) throw new Error(`[GatewayFactory] ${msg} and security.requireAuthentication is true`);
            log.warn(`${msg} — every caller is anonymous; set an adapter, or security.requireAuthentication: true to make this a startup error`);
        }
        return service;
    }

    /**
     * Resolves `authentication.adapter` into an AuthenticationService. Accepts two shapes:
     *
     * 1. A string, optionally joined with '+' (e.g. "keycloak+account-apikey") — builds
     *    each named adapter from the SAME cfg object and wraps them in an
     *    AuthenticationAnyOfAdapter. Works well when the named adapters don't compete
     *    for the same cfg field (e.g. keycloak's host/realm/clientId vs account-apikey's
     *    header). It CANNOT express "two `local` adapters with different `type`" —
     *    every name resolves against the one shared cfg, so repeating "local+local"
     *    would just build the same adapter twice.
     *
     * 2. An array of per-adapter config blocks, each requiring its own `name`
     *    (e.g. [{name: 'local', type: 'apikey', ...}, {name: 'local', type: 'bearer', ...},
     *    {name: 'local', type: 'basic', ...}]) — each entry is resolved against its OWN
     *    object, so this is how a transport accepts apikey OR bearer OR user/password as
     *    interchangeable alternatives. Use this shape whenever adapters of the same name
     *    need different config.
     *
     * Either shape composes through AuthenticationAnyOfAdapter — a request is accepted as
     * soon as any one adapter in the list validates it; it never requires more than one.
     *
     * @param {string|Array<object>} adapterSpec
     * @param {object} cfg - shared cfg used only when adapterSpec is a string
     * @returns {AuthenticationService|null}
     */
    _resolveAuthenticationAdapter(adapterSpec, cfg) {
        let adapters;
        if (Array.isArray(adapterSpec)) {
            adapters = adapterSpec.map(entry => {
                if (!entry?.name) {
                    throw new Error('[GatewayFactory] Each authentication.adapter list entry requires a "name"');
                }
                return this._resolve('authentication', entry.name, entry);
            }).filter(Boolean);
        } else {
            const names = adapterSpec.split('+').map(n => n.trim()).filter(Boolean);
            adapters = names.map(name => this._resolve('authentication', name, cfg)).filter(Boolean);
        }
        if (!adapters.length) return null;
        if (adapters.length === 1) return adapters[0];
        return new AuthenticationAnyOfAdapter(adapters);
    }

    // ─── Private ──────────────────────────────────────────────────────────────

    _resolve(axis, adapterName, ...args) {
        const key = adapterName.toLowerCase();
        const factory = this._registries[axis].get(key);
        if (!factory) {
            const available = [...this._registries[axis].keys()].join(', ');
            throw new Error(`[GatewayFactory] Unknown ${axis} adapter "${key}". Available: ${available}`);
        }
        return factory(...args);
    }

    _authYamlRbac(cfg, { authorizationService } = {}) {
        return new YamlRbacAuthorizationAdapter({
            authorizationService,
            roleHeader: cfg.roleHeader ?? 'x-gateway-role',
        });
    }

    _authJwtOidc(cfg, { authorizationService } = {}) {
        this._require(cfg, ['issuer', 'audience'], 'jwt-oidc');
        return new JwtOidcAuthorizationAdapter({
            issuer: cfg.issuer,
            audience: cfg.audience,
            roleClaim: cfg.roleClaim ?? 'gateway_roles',
            authorizationService: authorizationService ?? null,
        });
    }

    _authOpa(cfg, deps) {
        this._require(cfg, ['opaEndpoint'], 'opa');
        return new OpaAuthorizationAdapter({
            opaEndpoint: cfg.opaEndpoint,
            authnAdapter: this._authYamlRbac(cfg, deps),
            timeoutMs: cfg.opaTimeoutMs ?? 3000,
        });
    }

    _require(cfg, fields, name) {
        const missing = fields.filter(f => !cfg[f]);
        if (missing.length) throw new Error(`[GatewayFactory] "${name}" requires: ${missing.join(', ')}`);
    }

    _authenticationLocal(cfg) {
        this._require(cfg, ['type'], 'authentication.local');
        return new AuthenticationLocalAdapter({
            type: cfg.type,
            token: cfg.token,
            username: cfg.username,
            password: cfg.password,
            header: cfg.header,
            value: cfg.value,
            principal: cfg.principal ?? {}
        });
    }

    _authenticationKeycloak(cfg) {
        this._require(cfg, ['host', 'realm'], 'authentication.keycloak');
        return new AuthenticationKeycloakAdapter({
            host: cfg.host,
            realm: cfg.realm,
            clientId: cfg.clientId,
            clientSecret: cfg.clientSecret,
            clientRoles: cfg.clientRoles,
            issuer: cfg.issuer,
            cacheTtlMs: cfg.cacheTtlMs
        });
    }

    _authenticationKeycloakBasic(cfg) {
        this._require(cfg, ['host', 'realm', 'clientId', 'clientSecret'], 'authentication.keycloak-basic');
        return new AuthenticationKeycloakBasicAdapter({
            host: cfg.host,
            realm: cfg.realm,
            clientId: cfg.clientId,
            clientSecret: cfg.clientSecret,
            clientRoles: cfg.clientRoles,
            issuer: cfg.issuer,
            cacheTtlMs: cfg.cacheTtlMs
        });
    }

    _authenticationAzureAd(cfg) {
        this._require(cfg, ['tenantId'], 'authentication.azure-entra-id');
        return new AuthenticationAzureAdAdapter({
            tenantId: cfg.tenantId,
            audience: cfg.audience,
            cacheTtlMs: cfg.cacheTtlMs
        });
    }

    _authenticationOidc(cfg) {
        this._require(cfg, ['issuer'], 'authentication.oidc');
        return new AuthenticationOidcAdapter({
            issuer: cfg.issuer, audience: cfg.audience, rolesClaim: cfg.rolesClaim, discoveryUrl: cfg.discoveryUrl,
            algorithms: cfg.algorithms, cacheTtlMs: cfg.cacheTtlMs,
        });
    }

    _authenticationMock(cfg) {
        const { sub = 'mock-user', roles = [], ...extraClaims } = cfg;
        return new AuthenticationMockAdapter({ sub, roles, ...extraClaims });
    }

    _authenticationAccountApiKey(cfg) {
        if (!this._accountService) {
            throw new Error('[GatewayFactory] "account-apikey" authentication requires persistence.usecases.account to be configured');
        }
        return new AuthenticationAccountApiKeyAdapter({
            header: cfg.header ?? 'x-api-key',
            accountService: this._accountService,
        });
    }
    /**
     * How long what is read on every request (API keys, accounts, roles, tools, connections) is kept in memory:
     * `security.accessCacheMs`, 5 s by default, 0 = always read. A change made through this replica applies at
     * once; one made through another replica or straight in the store (a revoked key too), up to that much later.
     */
    get accessCacheMs() {
        const ms = Number(this._cfg.security?.accessCacheMs ?? 5000);
        if (!Number.isFinite(ms) || ms < 0) throw new Error('[GatewayFactory] security.accessCacheMs must be a number of milliseconds (0 = no cache)');
        return ms;
    }

    /** @private */
    _cachedReads(repository, reads) { return ShortCache.reads(repository, reads, { ttlMs: this.accessCacheMs }); }

    _connectionCfg(driver) {
        const cfg = this._cfg.persistence?.connections?.[driver] ?? {};
        if (driver !== 'redis') return cfg;
        // Without these, blz-redis shares ONE connection among all the requests, and its keep-alive and its
        // reconnection run without a pause.
        this._redisCfg ??= { poolMin: 1, poolMax: 20, poolKeepAlive: 30000, poolAcquireTimeout: 2000, poolRetryDelay: 500, ...cfg };
        return this._redisCfg;
    }

    // ─── Transports ───────────────────────────────────────────────────────────

    /**
     * Starts all configured transports for an AiGateway instance.
     * Reads transport config from this._cfg.transports.
     *
     * Supported sections:
     *   http        — AiGatewayHttpAdapter
     *   httpSse     — AiGatewayHttpSseAdapter
     *   webSocket   — AiGatewayWebSocketAdapter
     *   mcpSse      — McpServerHttpSseAdapter (via AiGatewayMcpWrapper)
     *   mcpWebSocket— McpServerWebSocketAdapter (via AiGatewayMcpWrapper)
     *
     * @param {object} aiGateway
     * @returns {Promise<void>}
     */
    async startTransports(aiGateway, { sessionService } = {}) {
        if (!this._cfg.transports || Object.keys(this._cfg.transports).length === 0) {
            log.warn('No transports configured for AiGateway.');
            return;
        }
        const t = this._helpers?.resolveEnvDeep(this._cfg.transports ?? {}) ?? this._cfg.transports ?? {};
        const adapters = [];
        const host = (s) => s.host ?? '0.0.0.0';
        const port = (s) => parseInt(s.port, 10);
        const ss = sessionService ?? this.buildSessionService();
        // Registered agentServer connections are trusted to declare a roles
        // override on authorization queries/tool calls, so they can relay a
        // task using the originating user's roles instead of their own
        // service identity.
        const trustedServiceUsernames = Object.keys(this._cfg.agentServers ?? {});

        if (t.http)
            adapters.push(new AiGatewayHttpAdapter({
                aiGateway,
                port: port(t.http),
                host: host(t.http),
                authenticationService: this._transportAuthentication('http'),
                sessionService: ss,
                trustedServiceUsernames,
                networkGuard: aiGateway.networkGuard ?? null,
                tls: TransportSecurity.tlsOptions(t.http.tls),
                ...this._swaggerOpts(t.http),
            }));
        if (t.httpSse)
            adapters.push(new AiGatewayHttpSseAdapter({
                aiGateway,
                port: port(t.httpSse),
                host: host(t.httpSse),
                authenticationService: this._transportAuthentication('httpSse'),
                sessionService: ss,
                trustedServiceUsernames,
                networkGuard: aiGateway.networkGuard ?? null,
                tls: TransportSecurity.tlsOptions(t.httpSse.tls),
                ...this._swaggerOpts(t.httpSse),
            }));
        if (t.webSocket)
            adapters.push(new AiGatewayWebSocketAdapter({
                aiGateway,
                port: port(t.webSocket),
                host: host(t.webSocket),
                authenticationService: this._transportAuthentication('webSocket'),
                sessionService: ss,
                trustedServiceUsernames,
                networkGuard: aiGateway.networkGuard ?? null,
                tls: TransportSecurity.tlsOptions(t.webSocket.tls),
                ...this._asyncapiOpts(t.webSocket),
            }));

        if (t.realtime)
            adapters.push(new AiGatewayRealtimeAdapter({
                realtime: aiGateway.realtime,
                port: port(t.realtime),
                host: host(t.realtime),
                path: t.realtime.path ?? '/ws/realtime-voice',
                authenticationService: this._transportAuthentication('realtime'),
                networkGuard: aiGateway.networkGuard ?? null,
                tls: TransportSecurity.tlsOptions(t.realtime.tls),
                maxPayload: t.realtime.maxPayload, pingIntervalMs: t.realtime.pingIntervalMs, idleTimeoutMs: t.realtime.idleTimeoutMs,
                maxBufferedBytes: t.realtime.maxBufferedBytes, drainTimeoutMs: t.realtime.drainTimeoutMs,
                telemetry: aiGateway.telemetry ?? null,
            }));

        if (t.mcpSse || t.mcpWebSocket) {
            // One wrapper instance shared by both transports below, so (like
            // AgentServer/McpRestServer) they share a single auth policy —
            // resolved from mcpSse's config, falling back to the global block.
            const mcpWrapper = new AiGatewayMcpWrapper(aiGateway, {
                authenticationService: this.buildAuthenticationForTransport('mcpSse'),
            });
            if (t.mcpSse)
                adapters.push(new McpServerHttpSseAdapter({ mcpServer: mcpWrapper, port: port(t.mcpSse), host: host(t.mcpSse), name: 'ai-gateway', ...this._swaggerOpts(t.mcpSse) }));
            if (t.mcpWebSocket)
                adapters.push(new McpServerWebSocketAdapter({ mcpServer: mcpWrapper, port: port(t.mcpWebSocket), host: host(t.mcpWebSocket), name: 'ai-gateway', ...this._asyncapiOpts(t.mcpWebSocket) }));
        }

        if (adapters.length) await Promise.all(adapters.map(a => a.start()));
        // aiGateway.close() (SIGTERM) stops the transports — the realtime one drains its calls first.
        aiGateway._transportAdapters = adapters;
    }

    /**
     * Builds { swaggerEnabled, swaggerSpecPath? } from a transport's optional
     * `swagger: { enabled, specPath }` config block. Defaults to enabled.
     */
    _swaggerOpts(t) {
        const sw = t.swagger ?? {};
        return { swaggerEnabled: sw.enabled ?? true, ...(sw.specPath ? { swaggerSpecPath: sw.specPath } : {}) };
    }

    /**
     * Builds { asyncapiEnabled, asyncapiSpecPath? } from a transport's optional
     * `asyncapi: { enabled, specPath }` config block. Defaults to enabled.
     */
    _asyncapiOpts(t) {
        const aa = t.asyncapi ?? {};
        return { asyncapiEnabled: aa.enabled ?? true, ...(aa.specPath ? { asyncapiSpecPath: aa.specPath } : {}) };
    }

    /**
     * Starts all configured transports for a McpRestServer instance.
     * Reads transport config from this._cfg.transports.
     *
     * Supported sections:
     *   http      — McpServerHttpAdapter
     *   httpSse   — McpServerHttpSseAdapter
     *   webSocket — McpServerWebSocketAdapter
     *
     * @param {object} mcpRestServer
     * @returns {Promise<void>}
     */
    async startMcpRestServerTransports(mcpRestServer) {
        const t = this._helpers?.resolveEnvDeep(this._cfg.transports ?? {}) ?? this._cfg.transports ?? {};
        const adapters = [];
        const host = (s) => s.host ?? '0.0.0.0';
        const name = 'mcp-restserver';

        if (t.http)
            adapters.push(new McpServerHttpAdapter({ mcpServer: mcpRestServer, port: t.http.port, host: host(t.http), name }));
        if (t.httpSse)
            adapters.push(new McpServerHttpSseAdapter({ mcpServer: mcpRestServer, port: t.httpSse.port, host: host(t.httpSse), name }));
        if (t.webSocket)
            adapters.push(new McpServerWebSocketAdapter({ mcpServer: mcpRestServer, port: t.webSocket.port, host: host(t.webSocket), name }));

        if (adapters.length) await Promise.all(adapters.map(a => a.start()));
    }

    /**
     * Starts all configured transports for an AgentServer instance.
     * Reads transport config from this._cfg.transports.
     *
     * Supported sections:
     *   http      — AgentServerHttpAdapter
     *   httpSse   — AgentServerHttpSseAdapter
     *   webSocket — AgentServerWebSocketAdapter
     *
     * @param {object} agentServer
     * @returns {Promise<void>}
     */
    async startAgentServerTransports(agentServer) {
        const t = this._helpers?.resolveEnvDeep(this._cfg.transports ?? {}) ?? this._cfg.transports ?? {};
        const adapters = [];
        const host = (s) => s.host ?? '0.0.0.0';

        if (t.http)
            adapters.push(new AgentServerHttpAdapter({ agentServer, port: t.http.port, host: host(t.http) }));
        if (t.httpSse)
            adapters.push(new AgentServerHttpSseAdapter({ agentServer, port: t.httpSse.port, host: host(t.httpSse) }));
        if (t.webSocket)
            adapters.push(new AgentServerWebSocketAdapter({ agentServer, port: t.webSocket.port, host: host(t.webSocket) }));

        if (adapters.length) await Promise.all(adapters.map(a => a.start()));
    }
}

module.exports = GatewayFactory;