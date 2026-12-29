// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
/**
 * ITenantRepository — persistence port for Tenant entities.
 *
 * A Tenant is the top-level organization unit. It owns one or more Accounts
 * and may hold its own set of LLM API keys (one per adapter id, e.g.
 * "Claude"/"OpenAI"), used as a fallback when an Account has no key of its
 * own for that adapter.
 *
 * llms values are opaque to this port — TenantService is the only caller and
 * decides their shape: either a legacy bare ciphertext string, or an
 * `{apiKey, status, errorMessage}` object (apiKey itself still ciphertext,
 * or null for a disabled entry with no usable key — see
 * TenantService.markLlmDisabled). Encryption/decryption and interpreting
 * status are entirely the caller's responsibility, keeping this port a pure
 * persistence adapter that just stores/returns whatever value it's given.
 *
 * domains is a plain (non-secret) allow-list of domain strings, used by
 * TenantDomainResolver to filter MCP/Agent/Skill/LLM listings down to what
 * this Tenant is allowed to see. Empty/absent means unfiltered — see
 * TenantDomainResolver for the exact fallback semantics.
 *
 * description is a free, informational text shown under the name in the
 * management UI.
 *
 * dataProtection is the Secure Data configuration version this Tenant's calls
 * use — `{ configuration, version }` (exact version) or null (the gateway's
 * default assignment). Validated by SecureDataPolicyService before it's set.
 */
module.exports = class ITenantRepository {
    set Connection(_) {}
    async create(name, description)                     { throw new Error('not implemented'); }
    async get(id)                                       { throw new Error('not implemented'); }
    async list()                                        { throw new Error('not implemented'); }
    /** @param {{ name: string, description?: string }} fields */
    async update(id, fields)                            { throw new Error('not implemented'); }
    async remove(id)                                    { throw new Error('not implemented'); }
    async setLlm(tenantId, adapterId, encryptedApiKey)  { throw new Error('not implemented'); }
    async getLlm(tenantId, adapterId)                   { throw new Error('not implemented'); }
    async removeLlm(tenantId, adapterId)                { throw new Error('not implemented'); }
    async setDomains(tenantId, domains)                 { throw new Error('not implemented'); }
    /** @param {{ configuration: string, version: string }|null} ref */
    async setDataProtection(tenantId, ref)              { throw new Error('not implemented'); }
    /** @param {{ configuration: string, version: string }|null} ref - MCP tool transformation version */
    async setToolTransformation(tenantId, ref)          { throw new Error('not implemented'); }
    /** @param {string|null} policy - guardrails policy name (null = the default) */
    async setGuardrails(tenantId, policy)               { throw new Error('not implemented'); }
    /** @param {{ allowedCidrs: string[] }|null} network */
    async setNetwork(tenantId, network)                 { throw new Error('not implemented'); }
}
