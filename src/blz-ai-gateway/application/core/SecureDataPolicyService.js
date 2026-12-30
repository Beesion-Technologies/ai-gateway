// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../helper/Log.js').get('SecureDataPolicyService');

const ConfigurationRef = require('../helper/secureData/ConfigurationRef.js');
const VersionRange = require('../helper/secureData/VersionRange.js');

function httpError(message, httpStatus, code, extra = {}) {
    return Object.assign(new Error(message), { httpStatus, code, ...extra });
}

// The former single-policy formats become configurations of their own, so each keeps
// exactly the test cases it had: the config's policy → `default` (its tests apply
// to ^1.0.0); a policy saved through the former API → `default-api`, with only its
// own tests — the config's cases never start applying to it on upgrade.
const LEGACY_CONFIGURATION = 'default';
const LEGACY_API_CONFIGURATION = 'default-api';

/** JSON with sorted keys — to compare policies regardless of key order. */
function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
    return JSON.stringify(value ?? null);
}

/**
 * SecureDataPolicyService — decides which Secure Data policy applies to each
 * LLM call, and keeps it editable at
 * runtime without redeploying.
 *
 * Policies are versions of configurations (SecureDataConfigurationService).
 * The one applied to a call is, in order:
 *   1. the version the call's task started with (pinned in its vault, passed as context.ref);
 *   2. the version assigned to the caller's Tenant (username → Account → Tenant.dataProtection);
 *   3. the gateway's default assignment — set through the API ('api'), else
 *      from security.dataProtection.default in config ('config');
 *   4. none — protection off.
 *
 * A "runtime" is what SecureDataGuard needs for one version: { policy,
 * filterChain, surrogateGenerator, ref, selfTest }. It is built once per
 * version per replica (versions are immutable) and its tests are run on this
 * replica too: if they fail here (e.g. its Presidio isn't up yet),
 * runtime.selfTest is 'failed' and the guard refuses the calls using it (503)
 * until a refresh sees them pass.
 *
 * Every replica re-reads the default assignment and the Tenants' assignments
 * at most every `refreshMs`; a failed refresh keeps what it knew.
 */
module.exports = class SecureDataPolicyService {

    /**
     * @param {object} opts
     * @param {object} opts.repository     - ISecureDataPolicyRepository (default assignment).
     * @param {object} opts.configurations - SecureDataConfigurationService.
     * @param {(cfg: object) => object|null} opts.runtimeBuilder - Validates + builds a runtime; throws on an invalid policy.
     * @param {(runtime: object|null, tests: object[]) => Promise<object>} [opts.selfTestRunner=null] - SecureDataSelfTest.run.
     * @param {object|null} [opts.tenantResolver=null] - TenantResolver (null: no multi-tenancy, every call uses the default).
     * @param {object|null} [opts.tenantService=null]  - TenantService, to assign versions to Tenants.
     * @param {object|null} [opts.configPolicy=null]   - security.dataProtection from config: `{ default, configurations }`,
     *   or the former single policy (becomes configuration `default`, version 1.0.0).
     * @param {number} [opts.refreshMs=30000]
     * @param {string[]|null} [opts.adminRoles=null] - Roles allowed to change assignments. null = any authenticated caller.
     * @param {boolean} [opts.debugEnabled=false] - Allows the per-call debug view (it exposes what output rules hide).
     * @param {() => number} [opts.now=Date.now]
     */
    constructor({ repository, configurations, runtimeBuilder, selfTestRunner = null, tenantResolver = null, tenantService = null,
        configPolicy = null, refreshMs = 30000, adminRoles = null, debugEnabled = false, now = Date.now }) {
        if (!repository) throw new Error('[SecureDataPolicyService] repository is required');
        if (!configurations) throw new Error('[SecureDataPolicyService] configurations is required');
        if (typeof runtimeBuilder !== 'function') throw new Error('[SecureDataPolicyService] runtimeBuilder is required');
        this._repository = repository;
        this._configurations = configurations;
        this._runtimeBuilder = runtimeBuilder;
        this._selfTestRunner = selfTestRunner;
        this._tenantResolver = tenantResolver;
        this._tenantService = tenantService;
        this._configPolicy = configPolicy;
        this._refreshMs = refreshMs;
        this._adminRoles = adminRoles?.length ? adminRoles : null;
        this._debugEnabled = debugEnabled === true;
        this._now = now;
        this._configDefault = null;                 // { configuration, version, enabled } from config
        this._default = { source: 'none', record: null };
        this._entries = new Map();                  // 'cfg@ver' → Promise<{ ref, runtime }>
        this._tenantRefs = new Map();               // username → { ref, at }
        this._checkedAt = 0;
        this._refreshing = null;
        configurations.setAssignmentsProvider(() => this.assignments());
    }

    /**
     * Seeds the versions declared in config, migrates the former single
     * policy, and loads the default assignment. Throws on an invalid policy so
     * the gateway refuses to start rather than run believing it's protected.
     */
    async init() {
        await this._repository.init?.();
        await this._configurations.init?.();
        await this._seedConfig();
        await this._migrateStored();
        const stored = await this._repository.get();
        this._default = stored ? { source: 'api', record: stored } : this._configDefaultState();
        const ref = this._defaultRef();
        if (ref) await this._entry(ref);
        this._checkedAt = this._now();
        return this;
    }

    /**
     * @param {object} [metadata={}] - Trusted caller metadata (origin.username → Tenant).
     * @param {{ ref?: { configuration, version }|null }} [context={}] - ref: the version a task is pinned to.
     * @returns {Promise<{ policy, filterChain, surrogateGenerator, ref, selfTest }|null>} null = protection off.
     */
    async resolve(metadata = {}, context = {}) {
        if (this._now() - this._checkedAt >= this._refreshMs) {
            const refreshing = this.refresh();
            // A store that doesn't answer holds the calls 2 s at most, once; then they go on with the policy
            // this replica knew, which stays in force.
            const wait = 2000 - (Date.now() - this._refreshStartedAt);
            if (wait > 0) {
                let timer;
                await Promise.race([refreshing, new Promise(resolve => { timer = setTimeout(resolve, wait); })]);
                clearTimeout(timer);
            }
        }
        const ref = context.ref ?? await this._tenantRef(metadata) ?? this._defaultRef();
        if (!ref) return null;
        return (await this._entry(ref)).runtime;
    }

    /** Re-reads the default assignment, forgets cached Tenant assignments, re-runs local tests that failed or whose cases changed. */
    async refresh() {
        if (!this._refreshing) {
            this._refreshStartedAt = Date.now();
            this._refreshing = (async () => {
                try {
                    const stored = await this._repository.get();
                    this._default = stored ? { source: 'api', record: stored } : this._configDefaultState();
                    this._tenantRefs.clear();
                    for (const pending of this._entries.values()) {
                        const entry = await pending.catch(() => null);
                        if (entry?.runtime) await this._localSelfTest(entry, { onlyIfStale: true });
                    }
                } catch (err) {
                    log.error(`refresh failed, keeping what this replica knew: ${err.message}`);
                } finally {
                    this._checkedAt = this._now();
                    this._refreshing = null;
                }
            })();
        }
        return this._refreshing;
    }

    /**
     * The default assignment, for the management UI.
     * @returns {Promise<{ source, enabled, configuration, version, policy, updatedAt, updatedBy, selfTest }>}
     */
    async get() {
        const { source, record } = this._default;
        const ref = this._defaultRef();
        const entry = ref ? await this._entry(ref).catch(() => null) : null;
        const versionRecord = record?.configuration ? await this._configurations.getVersionRecord(record).catch(() => null) : null;
        return {
            source,
            enabled: Boolean(entry?.runtime),
            configuration: record?.configuration ?? null,
            version: record?.version ?? null,
            policy: versionRecord?.policy ?? null,
            updatedAt: record?.updatedAt ?? null,
            updatedBy: record?.updatedBy ?? null,
            selfTest: entry?.runtime?.selfTest ?? null,
        };
    }

    /**
     * Changes the default assignment.
     *
     * @param {object} input - `{ configuration, version, enabled? }` (or `"name@1.2.0"`); `{ enabled: false }`
     *   to switch it off; or — former API — a whole policy, which is published as the next version of
     *   configuration `default` and assigned.
     * @throws 403; 400 invalid reference/policy; 404 unknown version; 409 retired / failing tests (the current one stays).
     */
    async set(input, metadata = {}) {
        this._authorize(metadata);
        let ref, enabled = true;
        if (typeof input === 'string' || input?.configuration) {
            ref = ConfigurationRef.parseVersion(input);
            enabled = input?.enabled !== false;
        } else if (input && Object.keys(input).length === 1 && input.enabled === false) {
            const current = this._default.record;
            if (!current?.configuration) return this.get();
            ref = { configuration: current.configuration, version: current.version };
            enabled = false;
        } else if (input?.filters || input?.rules || input?.enabled !== undefined) {
            // Former API: a whole policy — published as the next version of `default-api`, then assigned.
            const published = await this._configurations.publishPolicy(LEGACY_API_CONFIGURATION, input, {}, metadata, { authorize: false });
            ref = { configuration: published.configuration, version: published.version };
        } else {
            throw httpError('Expected { configuration, version } (or a whole policy)', 400, 'INVALID_SECURE_DATA_POLICY');
        }
        if (enabled) await this._configurations.assertAssignable(ref);
        const record = { ...ref, enabled, updatedAt: this._iso(), updatedBy: metadata?.origin?.username ?? null };
        await this._repository.save(record);
        this._default = { source: 'api', record };
        this._checkedAt = this._now();
        if (enabled) await this._entry(ref);
        log.info(`default set to ${ConfigurationRef.format(ref)} by ${record.updatedBy ?? 'unknown'} (enabled: ${enabled})`);
        return this.get();
    }

    /** Drops the default assignment saved through the API — back to the one in config. */
    async reset(metadata = {}) {
        this._authorize(metadata);
        await this._repository.remove();
        this._default = this._configDefaultState();
        this._checkedAt = this._now();
        log.info(`default assignment removed by ${metadata?.origin?.username ?? 'unknown'} — back to config`);
        return this.get();
    }

    /** @returns {import('./SecureDataConfigurationService')} Configurations, versions and test cases. */
    get configurations() {
        return this._configurations;
    }

    // ─── Tenants ──────────────────────────────────────────────────────────────

    /** @returns {Promise<{ configuration, version }|null>} The Tenant's assignment (null: it uses the default). */
    async getTenant(tenantId) {
        const tenant = await this._requireTenants().get(tenantId);
        return tenant.dataProtection ?? null;
    }

    /**
     * Assigns a version to a Tenant (its users' calls use it from now on;
     * running tasks keep theirs).
     * @throws 403; 400; 404; 409 retired / failing tests.
     */
    async assignTenant(tenantId, input, metadata = {}, { authorize = true } = {}) {
        if (authorize) this._authorize(metadata);
        const tenants = this._requireTenants();
        await tenants.get(tenantId);
        const ref = ConfigurationRef.parseVersion(input);
        await this._configurations.assertAssignable(ref);
        await tenants.setDataProtection(tenantId, ref, metadata);
        this._tenantRefs.clear();
        await this._entry(ref);
        return ref;
    }

    /** The Tenant goes back to the default assignment. */
    async clearTenant(tenantId, metadata = {}) {
        this._authorize(metadata);
        await this._requireTenants().setDataProtection(tenantId, null, metadata);
        this._tenantRefs.clear();
        return null;
    }

    /**
     * Every version in use: the default and each Tenant's.
     * @returns {Promise<Array<{ configuration, version, assignedTo: 'default'|{ tenantId, name } }>>}
     */
    async assignments() {
        const out = [];
        const d = this._default.record;
        if (d?.configuration) out.push({ configuration: d.configuration, version: d.version, assignedTo: 'default' });
        if (this._tenantService) {
            for (const t of await this._tenantService.list()) {
                if (t.dataProtection?.configuration) out.push({ ...t.dataProtection, assignedTo: { tenantId: t.id, name: t.name } });
            }
        }
        return out;
    }

    // ─── Tests / preview / debug ──────────────────────────────────────────────

    /**
     * Re-runs the tests of the default assignment on this replica (a pass
     * re-enables its LLM calls), or tests an unsaved `policy` against the
     * cases of `target` (default: the default assignment's).
     */
    async runSelfTests(policy = null, target = null) {
        const ref = target?.configuration && target?.version ? target : this._defaultRef();
        if (policy) return this._configurations.runSelfTestsOfPolicy(policy, ref ?? {});
        if (!ref) return { status: 'none', ranAt: this._iso(), total: 0, passed: 0, failed: 0, results: [] };
        const entry = await this._entry(ref);
        if (!entry.runtime) return { status: 'none', ranAt: this._iso(), total: 0, passed: 0, failed: 0, results: [] };
        await this._localSelfTest(entry);
        return entry.runtime.selfTest;
    }

    /** Validates a policy and builds its runtime without saving it (preview). @throws 400 */
    buildRuntime(policy) {
        return this._build(policy);
    }

    /** Runtime of a published version (preview / tests of a specific version). */
    async runtimeFor(ref) {
        return (await this._entry(ConfigurationRef.parseVersion(ref))).runtime;
    }

    debugAllowed(metadata = {}) {
        if (!this._debugEnabled) return false;
        if (!this._adminRoles) return true;
        const roles = metadata?.origin?.roles ?? [];
        return roles.some(r => this._adminRoles.includes(r));
    }

    // ─── Internals ────────────────────────────────────────────────────────────

    _defaultRef() {
        const r = this._default.record;
        return r?.configuration && r.enabled !== false ? { configuration: r.configuration, version: r.version } : null;
    }

    _configDefaultState() {
        return this._configDefault ? { source: 'config', record: { ...this._configDefault, updatedAt: null, updatedBy: null } } : { source: 'none', record: null };
    }

    async _tenantRef(metadata) {
        const username = metadata?.origin?.username;
        if (!this._tenantResolver?.enabled || !username) return null;
        const cached = this._tenantRefs.get(username);
        if (cached && this._now() - cached.at < this._refreshMs) return cached.ref;
        const tenant = await this._tenantResolver.resolveTenant(username);
        const ref = tenant?.dataProtection?.configuration ? { configuration: tenant.dataProtection.configuration, version: tenant.dataProtection.version } : null;
        this._tenantRefs.set(username, { ref, at: this._now() });
        return ref;
    }

    /** Runtime of a version on this replica — built once, its tests run here. */
    _entry(ref) {
        const key = ConfigurationRef.format(ref);
        if (!this._entries.has(key)) {
            const pending = (async () => {
                const record = await this._configurations.getVersionRecord(ref);
                if (!record) throw httpError(`Secure Data version ${key} not found`, 503, 'SECURE_DATA_VERSION_NOT_FOUND');
                const runtime = this._build(record.policy);
                if (runtime) runtime.ref = { configuration: ref.configuration, version: ref.version };
                const entry = { ref, runtime, testsHash: null };
                if (runtime) await this._localSelfTest(entry);
                return entry;
            })();
            pending.catch(() => this._entries.delete(key)); // let a later call retry
            this._entries.set(key, pending);
        }
        return this._entries.get(key);
    }

    async _localSelfTest(entry, { onlyIfStale = false } = {}) {
        if (!this._selfTestRunner) return;
        const tests = await this._configurations.testsFor(entry.ref.configuration, entry.ref.version);
        const hash = tests.map(t => `${t.id}:${t.updatedAt ?? ''}`).sort().join('|');
        if (onlyIfStale && entry.testsHash === hash && entry.runtime.selfTest?.status !== 'failed') return;
        try {
            entry.runtime.selfTest = await this._selfTestRunner(entry.runtime, tests);
        } catch (err) {
            entry.runtime.selfTest = { status: 'failed', ranAt: this._iso(), total: 0, passed: 0, failed: 0,
                results: [{ name: '(runner)', passed: false, failures: [err.message], durationMs: 0 }] };
        }
        entry.testsHash = hash;
        if (entry.runtime.selfTest?.status === 'failed') {
            const names = entry.runtime.selfTest.results.filter(r => !r.passed).map(r => r.name).join(', ');
            log.warn(`${ConfigurationRef.format(entry.ref)} self-tests FAILED on this replica (${names}) — its LLM calls are refused until they pass`);
        }
    }

    /**
     * security.dataProtection from config → seeded versions + the config default.
     *
     * Former single-policy format: configuration `default`. Its policy is
     * published as `1.0.0` the first time and, when the config's policy changes
     * later, as the next minor version — so editing the YAML keeps working; the
     * config default points to the version matching the config. Its tests are
     * synced by name (they apply to ^1.0.0 unless they say otherwise).
     *
     * New format: `{ default: 'name@1.2.0', configurations: { name: { versions: { '1.2.0': policy }, tests } } }`.
     * Versions are immutable: a key that already exists with a different policy keeps the stored one (warned).
     */
    async _seedConfig() {
        const cfg = this._configPolicy;
        if (!cfg) return;
        if (cfg.filters || cfg.rules) {
            const { tests = [], ...policy } = cfg;
            // Cases first, so a version published now is tested with them.
            await this._configurations.ensureConfiguration(LEGACY_CONFIGURATION);
            await this._configurations.seedTests(LEGACY_CONFIGURATION, tests.map(t => ({ ...t, versions: t.versions ?? '^1.0.0' })), { sync: true });
            const version = await this._seedFollowingConfig(LEGACY_CONFIGURATION, policy);
            await this._configurations.refreshSelfTests(LEGACY_CONFIGURATION);
            this._configDefault = { configuration: LEGACY_CONFIGURATION, version, enabled: true };
            return;
        }
        for (const [name, c] of Object.entries(cfg.configurations ?? {})) {
            await this._configurations.ensureConfiguration(name, c.description ?? null);
            // Cases first, so the versions published now are tested with them.
            await this._configurations.seedTests(name, c.tests ?? [], { sync: true });
            const versions = Object.keys(c.versions ?? {}).sort(VersionRange.compare);
            for (const version of versions) await this._seedVersion(name, version, c.versions[version]);
            await this._configurations.refreshSelfTests(name);
        }
        if (cfg.default) {
            this._configDefault = { ...ConfigurationRef.parseVersion(cfg.default), enabled: cfg.enabled !== false };
        }
    }

    async _seedFollowingConfig(name, policy) {
        const records = await this._configurations.listVersionRecords(name);
        const fromConfig = records.filter(r => r.notes === 'from config').sort((a, b) => VersionRange.compare(a.version, b.version)).at(-1);
        if (fromConfig && stableJson(fromConfig.policy) === stableJson(policy)) {
            this._build(policy);
            return fromConfig.version;
        }
        const latest = records.map(r => r.version).sort(VersionRange.compare).at(-1);
        const version = latest ? VersionRange.bump(latest, 'minor') : '1.0.0';
        await this._publishSeed(name, version, policy);
        return version;
    }

    async _seedVersion(name, version, policy) {
        VersionRange.assertVersion(version, `security.dataProtection.configurations.${name}.versions key`);
        const stored = await this._configurations.getVersionRecord({ configuration: name, version });
        if (stored) {
            this._build(policy); // still validated: an invalid config keeps the gateway from starting
            if (stableJson(stored.policy) !== stableJson(policy)) {
                log.warn(`${name}@${version} in config differs from the stored version — versions are immutable, the stored one is kept (publish a new version instead)`);
            }
            return;
        }
        await this._publishSeed(name, version, policy);
    }

    async _publishSeed(name, version, policy) {
        try {
            await this._configurations.publishPolicy(name, policy, { version, notes: 'from config' }, {}, { authorize: false });
        } catch (err) {
            if (err.code !== 'SECURE_DATA_VERSION_CONFLICT') throw err; // another replica seeded it first
        }
    }

    /** One-time migration of the policy saved through the API before versions existed. */
    async _migrateStored() {
        if (await this._repository.get()) return;
        const legacy = await this._repository.getLegacy?.();
        if (!legacy) return;
        // Its own tests stay pinned to the version (policy.tests), exactly as before the migration.
        const latest = (await this._configurations.listVersionRecords(LEGACY_API_CONFIGURATION)).map(r => r.version).sort(VersionRange.compare).at(-1);
        const version = latest ? VersionRange.bump(latest, 'minor') : '1.0.0';
        try {
            await this._configurations.publishPolicy(LEGACY_API_CONFIGURATION, legacy.policy, { version, notes: `migrated from the single policy saved through the API (v${legacy.version})` }, { origin: { username: legacy.updatedBy } }, { authorize: false });
        } catch (err) {
            if (err.code !== 'SECURE_DATA_VERSION_CONFLICT') throw err; // another replica migrated it first
        }
        await this._repository.save({ configuration: LEGACY_API_CONFIGURATION, version, enabled: legacy.policy.enabled !== false, updatedAt: this._iso(), updatedBy: legacy.updatedBy ?? null });
        log.info(`migrated the stored single policy (v${legacy.version}) to ${LEGACY_API_CONFIGURATION}@${version}, now the default assignment`);
    }

    _requireTenants() {
        if (!this._tenantService) throw httpError('Tenants are not configured (persistence.usecases.tenant)', 400, 'TENANTS_NOT_CONFIGURED');
        return this._tenantService;
    }

    _build(policy) {
        try {
            return this._runtimeBuilder(policy);
        } catch (err) {
            throw httpError(err.message, 400, 'INVALID_SECURE_DATA_POLICY');
        }
    }

    _authorize(metadata) {
        if (!this._adminRoles) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => this._adminRoles.includes(r))) {
            throw httpError(`Roles "${roles}" are not allowed to change the Secure Data policy`, 403, 'SECURE_DATA_POLICY_FORBIDDEN');
        }
    }

    _iso() {
        return new Date(this._now()).toISOString();
    }
};
