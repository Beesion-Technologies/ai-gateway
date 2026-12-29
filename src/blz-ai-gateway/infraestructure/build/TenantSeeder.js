// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../application/helper/Log.js').get('TenantSeeder');

/**
 * TenantSeeder — bootstraps Tenants/Accounts/API keys/users from
 * `config.tenants` on gateway startup, so a fresh deployment comes up
 * pre-configured instead of empty (persistence.usecases.apiKey.adapter must
 * be 'tenant' for this to have any runtime effect).
 *
 * Idempotent and additive-only across restarts:
 *   - a Tenant/Account already present (matched by `name`) is reused, never
 *     duplicated — `create()` on the underlying repositories has no unique
 *     constraint, so matching by name here is what keeps re-running safe;
 *   - Tenant API keys are re-applied every run, so editing a key's value in
 *     config and redeploying takes effect — but an LLM disabled by hand (from
 *     the management UI) stays disabled;
 *   - users are added but never removed;
 *   - Tenants/Accounts created afterwards through the API (outside this
 *     config) are left untouched — the seeder only ever touches the exact
 *     names listed in `config.tenants`.
 *
 * A single LLM entry (bad/missing config, `setLlm` failure, etc.) never
 * aborts the whole build — it's logged via `console.error` and persisted via
 * `markLlmDisabled()` instead of `setLlm()`: no API key (so
 * `TenantAwareApiKeyRepository` still refuses calls for that adapter), but
 * still visible in `listLlms()` with `status: 'disabled'` and an
 * `errorMessage` explaining why — while every other tenant/account/LLM in
 * the config still seeds normally.
 *
 * LLM keys live only on the Tenant: every Account uses its Tenant's keys. A
 * leftover `accounts[].llms` in config is ignored, with a warning.
 *
 * Expected shape:
 *   tenants:
 *     - name: acme
 *       dataProtection: empresa-x-brasil@1.5.2   # optional: Secure Data configuration version
 *                                  # this Tenant's calls use (see seedTenantDataProtection)
 *       toolTransformation: demo-brasil@1.0.0   # optional: MCP tool transformation version
 *                                  # (see seedTenantToolTransformation)
 *       llms:
 *         - name: Claude          # label (defaults to agent)
 *           agent: Claude         # LLM adapter id (TenantService.setLlm key)
 *           apiKey: sk-...
 *           plan: paid             # optional, purely informational (e.g. 'free'/'paid') —
 *                                  # each Tenant holds its own key per adapter, so one
 *                                  # Tenant can be on a free plan and another on a paid
 *                                  # plan for the same adapter; shows up in listLlms()
 *       accounts:
 *         - name: account1
 *           users:
 *             - username: jdoe   # apikey is optional — a user without one still
 *                                # works everywhere JWT auth applies, they just
 *                                # can't authenticate on the few endpoints that
 *                                # sit outside JWT today (see below)
 *             - username: rarredondo
 *               apikey: bz_us_...  # per-user API key — hashed (one-way) before
 *                                  # persisting; only needed to authenticate this
 *                                  # user on endpoints that don't propagate a JWT
 *                                  # identity (see AuthenticationAccountApiKeyAdapter)
 *             - username: agent-server        # a service identity works the same way —
 *               apikey: $BLZ_AI_AGENT_SERVER_GATEWAY_API_KEY  # env var, resolved
 *                                  # by GatewayFactory's resolveEnvDeep pass same as
 *                                  # llms[].apiKey above, just like any other field
 */
async function seedTenants(tenantsConfig, tenantService, accountService) {
    if (!Array.isArray(tenantsConfig) || !tenantsConfig.length) return;

    for (const tenantDef of tenantsConfig) {
        if (!tenantDef?.name) throw new Error('[TenantSeeder] every tenant entry requires a name');

        const tenant = await findOrCreateTenant(tenantService, tenantDef.name);

        // disabled by hand = disabled with no error (markLlmDisabled always leaves one)
        const disabledByHand = new Set((await tenantService.listLlms(tenant.id))
            .filter(l => l.status === 'disabled' && !l.errorMessage).map(l => l.adapterId));
        for (const llm of tenantDef.llms ?? []) {
            const label = llm.name ?? llm.agent;
            const adapterId = llm.agent ?? llm.name;
            try {
                if (!llm.agent || !llm.apiKey) {
                    throw new Error(`requires agent and apiKey`);
                }
                await tenantService.setLlm(tenant.id, llm.agent, llm.apiKey, llm.plan ?? null);
                if (disabledByHand.has(llm.agent)) await tenantService.setLlmEnabled(tenant.id, llm.agent, false);
            } catch (err) {
                log.error(`tenant "${tenantDef.name}" llm "${label ?? '?'}" disabled: ${err.message}`);
                if (adapterId) await tenantService.markLlmDisabled(tenant.id, adapterId, err.message, llm.plan ?? null);
            }
        }

        for (const accountDef of tenantDef.accounts ?? []) {
            if (!accountDef?.name) throw new Error(`[TenantSeeder] tenant "${tenantDef.name}" has an account entry with no name`);

            const account = await findOrCreateAccount(accountService, tenant.id, accountDef.name);

            for (const userDef of accountDef.users ?? []) {
                if (!userDef.username) {
                    throw new Error(`[TenantSeeder] tenant "${tenantDef.name}" account "${accountDef.name}" user entry requires username`);
                }
                await accountService.addUser(account.id, userDef.username, userDef.apikey);
            }

            if (accountDef.llms?.length) {
                log.warn(`tenant "${tenantDef.name}" account "${accountDef.name}": llms ignored — accounts use their tenant's LLM keys`);
            }
        }
    }
}

async function findOrCreateTenant(tenantService, name) {
    const existing = (await tenantService.list()).find(t => t.name === name);
    return existing ?? tenantService.create(name);
}

async function findOrCreateAccount(accountService, tenantId, name) {
    const existing = (await accountService.listByTenant(tenantId)).find(a => a.name === name);
    return existing ?? accountService.create(tenantId, name);
}

/**
 * Assigns `tenants[].dataProtection` (`name@version`, a Secure Data
 * configuration version) to each seeded Tenant. Runs after the Secure Data
 * policy service is built (it validates the version: published, tests
 * passing). Re-applied every run, like the LLM keys; a failing entry is
 * logged and skipped, never aborting startup — that Tenant keeps what it had.
 */
async function seedTenantDataProtection(tenantsConfig, tenantService, secureDataPolicyService) {
    if (!Array.isArray(tenantsConfig) || !secureDataPolicyService) return;
    const tenants = await tenantService.list();
    for (const def of tenantsConfig) {
        if (!def?.dataProtection) continue;
        const tenant = tenants.find(t => t.name === def.name);
        if (!tenant) continue;
        try {
            await secureDataPolicyService.assignTenant(tenant.id, def.dataProtection, {}, { authorize: false });
        } catch (err) {
            log.error(`tenant "${def.name}" dataProtection "${typeof def.dataProtection === 'string' ? def.dataProtection : JSON.stringify(def.dataProtection)}" not applied: ${err.message}`);
        }
    }
}

/**
 * Assigns `tenants[].toolTransformation` (`name@version`, an MCP tool transformation
 * configuration version) to each seeded Tenant. Runs after
 * the ToolTransformationService is built (it validates the version). Re-applied every
 * run; a failing entry is logged and skipped, never aborting startup.
 */
async function seedTenantToolTransformation(tenantsConfig, tenantService, toolTransformationService) {
    if (!Array.isArray(tenantsConfig) || !toolTransformationService) return;
    const tenants = await tenantService.list();
    for (const def of tenantsConfig) {
        if (!def?.toolTransformation) continue;
        const tenant = tenants.find(t => t.name === def.name);
        if (!tenant) continue;
        try {
            await toolTransformationService.assignTenant(tenant.id, def.toolTransformation, {}, { authorize: false });
        } catch (err) {
            log.error(`tenant "${def.name}" toolTransformation "${typeof def.toolTransformation === 'string' ? def.toolTransformation : JSON.stringify(def.toolTransformation)}" not applied: ${err.message}`);
        }
    }
}

module.exports = { seedTenants, seedTenantDataProtection, seedTenantToolTransformation };
