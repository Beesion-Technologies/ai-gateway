// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../helper/Log.js').get('ToolTransformationService');

const ConfigurationRef = require('../../helper/secureData/ConfigurationRef.js');
const VersionRange = require('../../helper/secureData/VersionRange.js');
const ToolTransformationRuntime = require('./ToolTransformationRuntime.js');

function httpError(message, httpStatus, code, extra = {}) {
    return Object.assign(new Error(message), { httpStatus, code, ...extra });
}

/** JSON with sorted keys — to compare documents regardless of key order. */
function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
    return JSON.stringify(value ?? null);
}

/** VersionRange / ConfigurationRef errors carry Secure Data's code: give them this feature's. */
function recode(fn) {
    try {
        return fn();
    } catch (err) {
        if (err.code === 'INVALID_SECURE_DATA_POLICY') err.code = 'INVALID_TOOL_TRANSFORMATION';
        throw err;
    }
}

/**
 * ToolTransformationService — which version of a tool transformation configuration applies to
 * each MCP call, and the assignments of versions to Tenants.
 *
 * The version a call uses is, in order:
 *   1. the one its task started with (context.ref, pinned by the caller — phase 3);
 *   2. the one assigned to the caller's Tenant (username → Account → Tenant.toolTransformation);
 *   3. none — the tools are seen and called as their MCP servers publish them.
 * There is deliberately NO gateway-wide default: a Tenant without an assignment (or a caller
 * without a Tenant) gets no transformation at all.
 *
 * A runtime (ToolTransformationRuntime) is compiled once per version per replica — versions are
 * immutable. Tenant assignments are cached per username for at most `refreshMs`.
 */
module.exports = class ToolTransformationService {

    /**
     * @param {object} opts
     * @param {import('./ToolTransformationConfigurationService')} opts.configurations
     * @param {object|null} [opts.tenantResolver=null] - TenantResolver (null: no multi-tenancy, nothing is transformed).
     * @param {object|null} [opts.tenantService=null]  - TenantService, to assign versions to Tenants.
     * @param {object|null} [opts.configSeed=null]     - `toolTransformations` from config: `{ configurations: { name: { description?, versions: { '1.0.0': document }, tests?: [case] } } }`.
     * @param {{ evaluationTimeoutMs?: number, stackLimit?: number }} [opts.runtimeOptions]
     * @param {number} [opts.refreshMs=30000]
     * @param {string[]|null} [opts.adminRoles=null] - Roles allowed to change assignments. null = any authenticated caller.
     * @param {() => number} [opts.now=Date.now]
     */
    constructor({ configurations, tenantResolver = null, tenantService = null, configSeed = null, runtimeOptions = {}, refreshMs = 30000, adminRoles = null, now = Date.now }) {
        if (!configurations) throw new Error('[ToolTransformationService] configurations is required');
        this._configurations = configurations;
        this._tenantResolver = tenantResolver;
        this._tenantService = tenantService;
        this._configSeed = configSeed;
        this._runtimeOptions = runtimeOptions;
        this._refreshMs = refreshMs;
        this._adminRoles = adminRoles?.length ? adminRoles : null;
        this._now = now;
        this._runtimes = new Map();   // 'cfg@ver' → Promise<ToolTransformationRuntime>
        this._tenantRefs = new Map(); // username → { ref, at }
        configurations.setAssignmentsProvider(() => this.assignments());
    }

    /** Prepares the stores and publishes the versions declared in config. Throws on an invalid one. */
    async init() {
        await this._configurations.init();
        await this._seedConfig();
        return this;
    }

    /** @returns {import('./ToolTransformationConfigurationService')} Configurations, drafts and versions. */
    get configurations() {
        return this._configurations;
    }

    /**
     * @param {object} [metadata={}] - Trusted caller metadata (origin.username → Tenant).
     * @param {{ ref?: { configuration, version }|null }} [context={}] - ref: the version a task is pinned to.
     * @returns {Promise<ToolTransformationRuntime|null>} null = no transformation.
     */
    async resolve(metadata = {}, context = {}) {
        const ref = context.ref ?? await this._tenantRef(metadata);
        if (!ref) return null;
        return this._runtime(ref);
    }

    /** The version a caller's calls use right now (what a task pins when it starts), or null. */
    async refFor(metadata = {}) {
        return this._tenantRef(metadata);
    }

    /** Forgets the cached Tenant assignments (each replica also does it every refreshMs). */
    refresh() {
        this._tenantRefs.clear();
    }

    // ─── Tenants ──────────────────────────────────────────────────────────────

    /** @returns {Promise<{ configuration, version }|null>} The Tenant's assignment (null: no transformation). */
    async getTenant(tenantId) {
        const tenant = await this._requireTenants().get(tenantId);
        return tenant.toolTransformation ?? null;
    }

    /**
     * Assigns a version to a Tenant: its users see and call the tools through it from now on.
     * @throws 403; 400; 404; 409 retired.
     */
    async assignTenant(tenantId, input, metadata = {}, { authorize = true } = {}) {
        if (authorize) this._authorize(metadata);
        const tenants = this._requireTenants();
        await tenants.get(tenantId);
        const ref = recode(() => ConfigurationRef.parseVersion(input));
        await this._configurations.assertAssignable(ref);
        await tenants.setToolTransformation(tenantId, ref, metadata);
        this._tenantRefs.clear();
        await this._runtime(ref);
        log.info(`tenant ${tenantId} → ${ConfigurationRef.format(ref)} by ${metadata?.origin?.username ?? 'unknown'}`);
        return ref;
    }

    /** The Tenant goes back to no transformation. */
    async clearTenant(tenantId, metadata = {}) {
        this._authorize(metadata);
        await this._requireTenants().setToolTransformation(tenantId, null, metadata);
        this._tenantRefs.clear();
        return null;
    }

    /**
     * Every version in use (one per Tenant that has one).
     * @returns {Promise<Array<{ configuration, version, assignedTo: { tenantId, name } }>>}
     */
    async assignments() {
        if (!this._tenantService) return [];
        const out = [];
        for (const t of await this._tenantService.list()) {
            if (t.toolTransformation?.configuration) out.push({ ...t.toolTransformation, assignedTo: { tenantId: t.id, name: t.name } });
        }
        return out;
    }

    // ─── Preview (no MCP call) ────────────────────────────────────────────────

    /** Runtime of a published version. */
    async runtimeFor(ref) {
        return this._runtime(recode(() => ConfigurationRef.parseVersion(ref)));
    }

    /** Validates a document and compiles it without saving it. @throws 400 */
    buildRuntime(document) {
        try {
            return new ToolTransformationRuntime(document, this._runtimeOptions);
        } catch (err) {
            throw httpError(err.message, 400, 'INVALID_TOOL_TRANSFORMATION', err.details ? { details: err.details } : {});
        }
    }

    // ─── Internals ────────────────────────────────────────────────────────────

    async _tenantRef(metadata) {
        const username = metadata?.origin?.username;
        if (!this._tenantResolver?.enabled || !username) return null;
        const cached = this._tenantRefs.get(username);
        if (cached && this._now() - cached.at < this._refreshMs) return cached.ref;
        const tenant = await this._tenantResolver.resolveTenant(username);
        const ref = tenant?.toolTransformation?.configuration ? { configuration: tenant.toolTransformation.configuration, version: tenant.toolTransformation.version } : null;
        this._tenantRefs.set(username, { ref, at: this._now() });
        return ref;
    }

    /** Compiled runtime of a version on this replica — built once (versions are immutable). */
    _runtime(ref) {
        const key = ConfigurationRef.format(ref);
        if (!this._runtimes.has(key)) {
            const pending = (async () => {
                const record = await this._configurations.getVersionRecord(ref);
                if (!record) throw httpError(`Tool transformation version ${key} not found`, 503, 'TOOL_TRANSFORMATION_VERSION_NOT_FOUND');
                return new ToolTransformationRuntime(record.document, { ...this._runtimeOptions, ref: { configuration: ref.configuration, version: ref.version } });
            })();
            pending.catch(() => this._runtimes.delete(key)); // let a later call retry
            this._runtimes.set(key, pending);
        }
        return this._runtimes.get(key);
    }

    /**
     * `toolTransformations.configurations` from config: each version is published if it doesn't
     * exist. Versions are immutable: a key that already exists with a different document keeps
     * the stored one (warned).
     */
    async _seedConfig() {
        for (const [name, c] of Object.entries(this._configSeed?.configurations ?? {})) {
            await this._configurations.ensureConfiguration(name, c?.description ?? null);
            const versions = Object.keys(c?.versions ?? {});
            for (const v of versions) recode(() => VersionRange.assertVersion(v, `toolTransformations.configurations.${name}.versions key`));
            // Cases first, so the versions published now are tested with them. Cases from config are
            // kept in sync with it (matched by name); the ones made in the console stay.
            await this._configurations.seedTests(name, c?.tests ?? [], { sync: true });
            for (const version of versions.sort(VersionRange.compare)) await this._seedVersion(name, version, c.versions[version]);
            await this._configurations.refreshSelfTests(name);
        }
    }

    async _seedVersion(name, version, document) {
        const stored = await this._configurations.getVersionRecord({ configuration: name, version });
        if (stored) {
            this.buildRuntime(document); // still validated: an invalid config keeps the gateway from starting
            if (stableJson(stored.document) !== stableJson(document)) {
                log.warn(`${name}@${version} in config differs from the stored version — versions are immutable, the stored one is kept (publish a new version instead)`);
            }
            return;
        }
        try {
            await this._configurations.publishContent(name, document, { version, notes: 'from config' }, {}, { authorize: false });
        } catch (err) {
            if (err.code !== 'TOOL_TRANSFORMATION_VERSION_CONFLICT') throw err; // another replica seeded it first
        }
    }

    _requireTenants() {
        if (!this._tenantService) throw httpError('Tenants are not configured (persistence.usecases.tenant)', 400, 'TENANTS_NOT_CONFIGURED');
        return this._tenantService;
    }

    /** security.toolTransformationAdminRoles (none configured: anyone authenticated). @throws 403 */
    assertAdmin(metadata, what = 'change tool transformation assignments') {
        if (!this._adminRoles) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => this._adminRoles.includes(r))) {
            throw httpError(`Roles "${roles}" are not allowed to ${what}`, 403, 'TOOL_TRANSFORMATION_FORBIDDEN');
        }
    }

    _authorize(metadata) {
        this.assertAdmin(metadata);
    }
};
