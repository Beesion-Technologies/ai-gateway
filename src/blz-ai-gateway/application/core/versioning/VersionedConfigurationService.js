// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const VersionRange = require('../../helper/secureData/VersionRange.js');
const ConfigurationRef = require('../../helper/secureData/ConfigurationRef.js');

function httpError(message, httpStatus, code, extra = {}) {
    return Object.assign(new Error(message), { httpStatus, code, ...extra });
}

/** Errors of the shared helpers (VersionRange / ConfigurationRef) carry Secure Data's code. */
const HELPER_INVALID_CODE = 'INVALID_SECURE_DATA_POLICY';

/**
 * VersionedConfigurationService — named configurations whose content is published as immutable
 * semantic versions, the model shared by Secure Data
 * and MCP tool transformations:
 *
 * - A configuration is just a name grouping versions; each may have one draft.
 * - A version is immutable content with a semantic version number, chosen by whoever publishes
 *   (`suggestBump` only suggests one). It must not exist yet and must be greater than the latest
 *   one of its major line, so an older line can still get fixes (1.4.2 after 2.0.0).
 * - Test cases live apart from the versions: each belongs to a configuration and applies to the
 *   versions matching its `versions` range. A version's self-test runs the applicable cases (plus
 *   whatever the runner takes from the content itself) and is stored with the version together
 *   with a hash of the cases it ran.
 *
 * Which versions are in use (assigned to a Tenant or as a default) comes from `assignments()`,
 * wired by the service that resolves them: an assigned version can't be retired, and a test that
 * fails on one can't be saved.
 *
 * What differs per feature is given to the constructor: the content field (`policy`, `document`),
 * the error-code prefix, how to validate and build the content, how to suggest a bump and run the
 * tests. Records keep the content under `field`.
 */
module.exports = class VersionedConfigurationService {

    /**
     * @param {object} opts
     * @param {object} opts.configurations - Configurations and drafts (ISecureDataConfigurationRepository shape).
     * @param {object} opts.versions       - Versions (ISecureDataPolicyVersionRepository shape).
     * @param {object} opts.tests          - Test cases (ISecureDataTestRepository shape).
     * @param {(content: object) => object|null} opts.runtimeBuilder - Validates + builds a runtime (throws on invalid content).
     * @param {(runtime: object|null, tests: object[]) => Promise<object>} opts.selfTestRunner
     * @param {object} opts.kind
     * @param {string} opts.kind.field        - Content field of drafts and versions (`policy`, `document`).
     * @param {string} opts.kind.codePrefix   - Error-code prefix (`SECURE_DATA` → SECURE_DATA_VERSION_CONFLICT…).
     * @param {string} opts.kind.invalidCode  - Code of a 400 for invalid content / references.
     * @param {string} opts.kind.forbiddenCode
     * @param {string} opts.kind.label        - Human name in messages (`Secure Data`).
     * @param {(previous: object|null, next: object) => { bump, reasons }} opts.kind.suggestBump
     * @param {(test: object) => void} [opts.kind.validateTest] - Throws on an invalid case.
     * @param {(content: object) => object} [opts.kind.copyContent] - Content of a draft copied from a version.
     * @param {string[]|null} [opts.adminRoles=null] - Roles allowed to write. null = any authenticated caller.
     * @param {() => number} [opts.now=Date.now]
     * @param {() => string} [opts.newId]
     * @param {object} [opts.log] - Logger (Log.get(...)).
     */
    constructor({ configurations, versions, tests, runtimeBuilder, selfTestRunner, kind, adminRoles = null, now = Date.now, newId = () => crypto.randomUUID(), log = null }) {
        if (!configurations || !versions || !tests) throw new Error(`[${new.target.name}] repositories are required`);
        if (!kind?.field || !kind?.codePrefix) throw new Error(`[${new.target.name}] kind is required`);
        this._configurations = configurations;
        this._versions = versions;
        this._tests = tests;
        this._runtimeBuilder = runtimeBuilder;
        this._selfTestRunner = selfTestRunner;
        this._kind = { validateTest: () => {}, copyContent: (c) => c, ...kind };
        this._field = kind.field;
        this._adminRoles = adminRoles?.length ? adminRoles : null;
        this._now = now;
        this._newId = newId;
        this._log = log;
        this._assignments = async () => [];
    }

    /** Prepares the stores (e.g. unique indexes) — called once at startup. */
    async init() {
        for (const repo of [this._configurations, this._versions, this._tests]) await repo.init?.();
        return this;
    }

    /** @param {() => Promise<Array<{ configuration, version, assignedTo: string|{ tenantId, name } }>>} provider */
    setAssignmentsProvider(provider) {
        this._assignments = provider;
    }

    // ─── Configurations ───────────────────────────────────────────────────────

    async listConfigurations() {
        const [configurations, assignments] = await Promise.all([this._configurations.list(), this._assignments()]);
        return Promise.all(configurations.map(async (c) => {
            const versions = (await this._versions.list(c.name)).sort((a, b) => VersionRange.compare(a.version, b.version));
            const summaries = versions.map(v => this._summary(v, assignments));
            return {
                ...c,
                latestVersion: versions.at(-1)?.version ?? null,
                usedBy: summaries.reduce((n, v) => n + v.assignedTo.length, 0),
                versions: summaries,
                hasDraft: Boolean(await this._configurations.getDraft(c.name)),
            };
        }));
    }

    async getConfiguration(name) {
        const configuration = await this._requireConfiguration(name);
        const assignments = await this._assignments();
        const versions = (await this._versions.list(name)).sort((a, b) => VersionRange.compare(a.version, b.version));
        return { ...configuration, versions: versions.map(v => this._summary(v, assignments)), draft: await this.getDraft(name) };
    }

    async createConfiguration({ name, description = null } = {}, metadata = {}) {
        this._authorize(metadata);
        this._check(() => ConfigurationRef.assertName(name));
        if (await this._configurations.get(name)) throw this._error(`Configuration "${name}" already exists`, 409, 'CONFIGURATION_EXISTS');
        const configuration = { name, description, createdAt: this._iso(), createdBy: this._user(metadata) };
        await this._configurations.save(configuration);
        return configuration;
    }

    /**
     * Config seed: creates the configuration if missing, with `description`; an existing one only
     * gets it when it has none (a description edited through the UI is never overwritten).
     */
    async ensureConfiguration(name, description = null) {
        this._check(() => ConfigurationRef.assertName(name));
        const current = await this._configurations.get(name);
        if (!current) await this._configurations.save({ name, description, createdAt: this._iso(), createdBy: null });
        else if (description && !current.description) await this._configurations.save({ ...current, description });
    }

    /** Only the description can change — the name identifies it. */
    async updateConfiguration(name, { description = null } = {}, metadata = {}) {
        this._authorize(metadata);
        const configuration = await this._requireConfiguration(name);
        const updated = { ...configuration, description };
        await this._configurations.save(updated);
        return updated;
    }

    async removeConfiguration(name, metadata = {}) {
        this._authorize(metadata);
        await this._requireConfiguration(name);
        const versions = await this._versions.list(name);
        if (versions.length) {
            // Versions are never deleted (traceability), so neither is a configuration that had any.
            const live = versions.filter(v => v.status !== 'retired').length;
            throw this._error(live
                ? `Configuration "${name}" has published versions — retire them instead`
                : `Configuration "${name}" can't be deleted: its versions are retired but kept for traceability`, 409, 'IN_USE');
        }
        for (const t of await this._tests.list(name)) await this._tests.remove(name, t.id);
        await this._configurations.remove(name);
    }

    // ─── Draft ────────────────────────────────────────────────────────────────

    /** @returns {Promise<object|null>} The draft plus the suggested next number. */
    async getDraft(name) {
        const draft = await this._configurations.getDraft(name);
        if (!draft) return null;
        return { ...draft, suggested: await this._suggest(name, draft) };
    }

    /**
     * @param {object} input - `{ [field]: content, baseVersion?, fromVersion? }`. baseVersion: the version
     *   the draft starts from (base of the suggested number), default the latest; fromVersion: copy that
     *   version's content as the new draft ("new version from this one").
     * @throws 400 if the content is invalid.
     */
    async saveDraft(name, input = {}, metadata = {}) {
        this._authorize(metadata);
        await this._requireConfiguration(name);
        let content = input[this._field];
        let baseVersion = input.baseVersion;
        if (input.fromVersion) {
            const source = await this._requireVersion(name, input.fromVersion);
            content = this._kind.copyContent(source[this._field]);
            baseVersion = baseVersion ?? input.fromVersion;
        }
        this._build(content);
        const base = baseVersion ?? await this._latest(name);
        if (base) await this._requireVersion(name, base);
        await this._configurations.saveDraft({ configuration: name, [this._field]: content, baseVersion: base ?? null, updatedAt: this._iso(), updatedBy: this._user(metadata) });
        return this.getDraft(name);
    }

    async removeDraft(name, metadata = {}) {
        this._authorize(metadata);
        await this._configurations.removeDraft(name);
    }

    // ─── Versions ─────────────────────────────────────────────────────────────

    /**
     * Publishes the draft as an immutable version and runs its tests (the
     * result is stored; publishing never assigns it to anyone).
     *
     * @param {{ version?: string, bump?: 'major'|'minor'|'patch', notes?: string }} input
     * @throws 409 <PREFIX>_VERSION_CONFLICT — the number exists or isn't greater than its major line's latest.
     */
    async publish(name, input = {}, metadata = {}) {
        this._authorize(metadata);
        const draft = await this._configurations.getDraft(name);
        if (!draft) throw this._error(`Configuration "${name}" has no draft to publish`, 404, 'DRAFT_NOT_FOUND');
        const record = await this.publishContent(name, draft[this._field], { ...input, baseVersion: draft.baseVersion }, metadata, { authorize: false });
        await this._configurations.removeDraft(name);
        return record;
    }

    /**
     * Publishes content directly (no draft): the config seed, migrations, legacy APIs.
     * Creates the configuration if needed.
     */
    async publishContent(name, content, { version, bump, notes = null, baseVersion = null } = {}, metadata = {}, { authorize = true } = {}) {
        if (authorize) this._authorize(metadata);
        this._check(() => ConfigurationRef.assertName(name));
        const runtime = this._build(content);
        if (!await this._configurations.get(name)) {
            await this._configurations.save({ name, description: null, createdAt: this._iso(), createdBy: this._user(metadata) });
        }
        const existing = (await this._versions.list(name)).map(v => v.version);
        const base = baseVersion ?? (existing.length ? existing.sort(VersionRange.compare).at(-1) : null);
        const number = version ?? VersionRange.bump(base, bump ?? (await this._suggest(name, { [this._field]: content, baseVersion: base })).bump);
        this._check(() => VersionRange.assertVersion(number));
        if (existing.includes(number)) throw this._error(`Version ${name}@${number} already exists`, 409, 'VERSION_CONFLICT');
        const latest = VersionRange.latestInMajor(existing, number);
        if (latest && VersionRange.compare(number, latest) <= 0) {
            throw this._error(`Version ${number} must be greater than ${latest}, the latest of its major line`, 409, 'VERSION_CONFLICT');
        }
        const record = { configuration: name, version: number, [this._field]: content, notes, status: 'published', publishedAt: this._iso(), publishedBy: this._user(metadata), selfTest: null };
        record.selfTest = await this._runFor(runtime, record, await this.testsFor(name, number));
        await this._versions.insert(record);
        this._log?.info(`published ${name}@${number} by ${record.publishedBy ?? 'unknown'} (self-tests: ${record.selfTest.status})`);
        return record;
    }

    /** A version with its test result up to date (re-run and stored if its applicable cases changed). */
    async getVersion(name, version) {
        const record = await this._requireVersion(name, version);
        const selfTest = await this._fresh(record);
        return { ...record, selfTest, assignedTo: this._assignedTo(record, await this._assignments()) };
    }

    /**
     * Brings the stored test result of every published version of `name` up to date — after its
     * cases change, so listings and the version screen never show a result of other cases.
     * Versions whose applicable cases didn't change are skipped (same hash).
     */
    async refreshSelfTests(name) {
        for (const v of await this._versions.list(name)) {
            if (v.status === 'published') await this._fresh(v);
        }
    }

    /** @param {{ range?: string }} [opts] - Only the versions matching a semver range. */
    async listVersions(name, { range } = {}) {
        await this._requireConfiguration(name);
        if (range) this._check(() => VersionRange.assertRange(range));
        const assignments = await this._assignments();
        return (await this._versions.list(name))
            .filter(v => !range || VersionRange.satisfies(v.version, range))
            .sort((a, b) => VersionRange.compare(a.version, b.version))
            .map(v => this._summary(v, assignments));
    }

    /** @throws 409 <PREFIX>_IN_USE if the version is assigned to a Tenant or as a default. */
    async retire(name, version, metadata = {}) {
        this._authorize(metadata);
        const record = await this._requireVersion(name, version);
        const assignedTo = this._assignedTo(record, await this._assignments());
        if (assignedTo.length) {
            throw this._error(`Version ${name}@${version} is assigned (${assignedTo.map(a => a.name ?? a).join(', ')}) — assign another one first`, 409, 'IN_USE', { assignedTo });
        }
        await this._versions.update(name, version, { status: 'retired' });
        return { ...record, status: 'retired' };
    }

    /** @returns {Promise<object[]>} Full records (with content) of every version of a configuration. */
    async listVersionRecords(name) {
        return this._versions.list(name);
    }

    /** @returns {Promise<object|null>} A version (any status — a running task may still use a retired one). */
    async getVersionRecord({ configuration, version }) {
        return this._versions.get(configuration, version);
    }

    /**
     * Whether a version may be assigned (to a Tenant or as a default):
     * published and with every test passing (re-run if the cases changed since).
     * @throws 404 / 409 <PREFIX>_VERSION_RETIRED / 409 <PREFIX>_TESTS_FAILING
     */
    async assertAssignable(ref) {
        const { configuration, version } = this._check(() => ConfigurationRef.parseVersion(ref));
        const record = await this._requireVersion(configuration, version);
        if (record.status === 'retired') throw this._error(`Version ${configuration}@${version} is retired`, 409, 'VERSION_RETIRED');
        const selfTest = await this._fresh(record);
        if (selfTest.status === 'failed') {
            const failedTests = selfTest.results.filter(r => !r.passed).map(r => r.name);
            throw this._error(`Version ${configuration}@${version} fails its tests (${failedTests.join(', ')})`, 409, 'TESTS_FAILING', { failedTests });
        }
        return { configuration, version };
    }

    /**
     * Runs the tests of a version (`'draft'` for the draft, against the number
     * it would be published with); for a published one, the result is stored.
     */
    async runSelfTests(name, version) {
        if (version === 'draft') {
            const draft = await this._configurations.getDraft(name);
            if (!draft) throw this._error(`Configuration "${name}" has no draft`, 404, 'DRAFT_NOT_FOUND');
            const { version: next } = await this._suggest(name, draft);
            return this._selfTestRunner(this._build(draft[this._field]), await this.testsFor(name, next));
        }
        const record = await this._requireVersion(name, version);
        return this._fresh(record, { force: true });
    }

    /** Self-test of unsaved content against the cases of `configuration@version`. */
    async runSelfTestsOfContent(content, { configuration, version } = {}) {
        const tests = configuration && version ? await this.testsFor(configuration, version) : [];
        return this._selfTestRunner(this._build(content), tests);
    }

    // ─── Test cases ───────────────────────────────────────────────────────────

    /** @returns {Promise<object[]>} Cases of the configuration; with `version`, only those applying to it. */
    async listTests(name, { version } = {}) {
        await this._requireConfiguration(name);
        if (version) return this.testsFor(name, this._check(() => VersionRange.assertVersion(version)));
        return (await this._tests.list(name)).sort((a, b) => a.name.localeCompare(b.name));
    }

    /** Cases of `name` whose range includes `version`. */
    async testsFor(name, version) {
        return (await this._tests.list(name))
            .filter(t => VersionRange.satisfies(version, t.versions))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    /**
     * Creates a case. It runs against every published version its range
     * includes; if it fails on an assigned one it is not saved.
     * @returns {Promise<{ test: object, results: Array<{ version, passed, failures, assignedTo }> }>}
     * @throws 400 invalid case / 409 <PREFIX>_TEST_NAME_TAKEN / 409 <PREFIX>_TEST_FAILS_ON_ASSIGNED
     */
    async createTest(name, input = {}, metadata = {}) {
        this._authorize(metadata);
        await this._requireConfiguration(name);
        return this._saveTest(name, { ...input, id: this._newId() }, metadata);
    }

    async updateTest(name, id, input = {}, metadata = {}) {
        this._authorize(metadata);
        if (!await this._tests.get(name, id)) throw this._error(`Test "${id}" not found in "${name}"`, 404, 'TEST_NOT_FOUND');
        return this._saveTest(name, { ...input, id }, metadata);
    }

    async removeTest(name, id, metadata = {}) {
        this._authorize(metadata);
        await this._tests.remove(name, id);
        await this.refreshSelfTests(name);
    }

    /**
     * Inserts cases without the assigned-versions check (config seed / migration only).
     * @param {{ sync?: boolean }} [opts] - sync: cases that come from config are updated
     *   (matched by name) when their content changed, so editing the YAML keeps working.
     */
    async seedTests(name, tests = [], { sync = false } = {}) {
        const existing = new Map((await this._tests.list(name)).map(t => [t.name, t]));
        for (const t of tests) {
            const current = existing.get(t.name);
            if (current && (!sync || current.source !== 'config')) continue;
            const { updatedAt: _u, updatedBy: _b, ...comparable } = current ?? {};
            // Deterministic id for config cases: every replica seeding them writes the same document.
            const id = current?.id ?? t.id ?? `cfg-${crypto.createHash('sha256').update(`${name}\u0000${t.name}`).digest('hex').slice(0, 16)}`;
            const test = this._normalizeTest(name, { ...t, id, source: 'config' }, {});
            const { updatedAt: _u2, updatedBy: _b2, ...next } = test;
            if (current && JSON.stringify(comparable) === JSON.stringify(next)) continue;
            await this._tests.save(test);
            existing.set(t.name, test);
        }
    }

    async _saveTest(name, input, metadata) {
        const test = this._normalizeTest(name, input, metadata);
        const sameName = (await this._tests.list(name)).find(t => t.name === test.name && t.id !== test.id);
        if (sameName) throw this._error(`A test named "${test.name}" already exists in "${name}"`, 409, 'TEST_NAME_TAKEN');

        const assignments = await this._assignments();
        const versions = (await this._versions.list(name))
            .filter(v => v.status === 'published' && VersionRange.satisfies(v.version, test.versions))
            .sort((a, b) => VersionRange.compare(a.version, b.version));
        const results = [];
        for (const v of versions) {
            const r = await this._selfTestRunner(this._build(v[this._field]), [test]);
            // The run may also include cases pinned in the content: pick this one's result.
            const result = r.results?.find(x => x.id === test.id) ?? { passed: true, failures: [] };
            results.push({ version: v.version, passed: result.passed, failures: result.failures, assignedTo: this._assignedTo(v, assignments) });
        }
        const blocking = results.filter(r => !r.passed && r.assignedTo.length);
        if (blocking.length) {
            throw this._error(`The test fails on assigned version(s) ${blocking.map(b => b.version).join(', ')} — narrow its range to exclude them`,
                409, 'TEST_FAILS_ON_ASSIGNED', { versions: blocking });
        }
        await this._tests.save(test);
        await this.refreshSelfTests(name);
        return { test, results };
    }

    _normalizeTest(name, input, metadata) {
        const { configuration: _ignored, ...rest } = input;
        // Empty "applies to" = every version of the configuration.
        const versions = typeof input.versions === 'string' && input.versions.trim() ? input.versions : '*';
        const test = { ...rest, configuration: name, versions: this._check(() => VersionRange.assertRange(versions)), updatedAt: this._iso(), updatedBy: this._user(metadata) };
        this._kind.validateTest(test);
        return test;
    }

    // ─── Internals ────────────────────────────────────────────────────────────

    /** Stored self-test of a version, re-run (and stored) when its applicable cases changed. */
    async _fresh(record, { force = false } = {}) {
        const tests = await this.testsFor(record.configuration, record.version);
        if (!force && record.selfTest && record.selfTest.testsHash === this._hash(tests)) return record.selfTest;
        const selfTest = await this._runFor(this._build(record[this._field]), record, tests);
        await this._versions.update(record.configuration, record.version, { selfTest });
        return selfTest;
    }

    async _runFor(runtime, record, tests) {
        const result = await this._selfTestRunner(runtime, tests);
        return { ...result, testsHash: this._hash(tests) };
    }

    _hash(tests) {
        const key = tests.map(t => `${t.id}:${t.updatedAt ?? ''}`).sort().join('|');
        return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    }

    async _suggest(name, draft) {
        const baseVersion = draft.baseVersion;
        const base = baseVersion ? await this._versions.get(name, baseVersion) : null;
        const { bump, reasons } = this._kind.suggestBump(base?.[this._field] ?? null, draft[this._field]);
        let version = VersionRange.bump(base?.version ?? null, bump);
        const existing = (await this._versions.list(name)).map(v => v.version);
        // Skip numbers already taken in that major line (e.g. a fix for an older line).
        const latest = VersionRange.latestInMajor(existing, version);
        if (latest && VersionRange.compare(version, latest) <= 0) version = VersionRange.bump(latest, bump === 'major' ? 'minor' : bump);
        return { bump, version, reasons };
    }

    async _latest(name) {
        const versions = (await this._versions.list(name)).map(v => v.version);
        return versions.length ? versions.sort(VersionRange.compare).at(-1) : null;
    }

    _summary(v, assignments) {
        return {
            version: v.version, status: v.status, notes: v.notes, publishedAt: v.publishedAt, publishedBy: v.publishedBy,
            selfTest: v.selfTest ? { status: v.selfTest.status, passed: v.selfTest.passed, total: v.selfTest.total, ranAt: v.selfTest.ranAt } : null,
            assignedTo: this._assignedTo(v, assignments),
        };
    }

    _assignedTo(v, assignments) {
        return assignments.filter(a => a.configuration === v.configuration && a.version === v.version).map(a => a.assignedTo);
    }

    async _requireConfiguration(name) {
        const configuration = await this._configurations.get(name);
        if (!configuration) throw this._error(`Configuration "${name}" not found`, 404, 'CONFIGURATION_NOT_FOUND');
        return configuration;
    }

    async _requireVersion(name, version) {
        const record = await this._versions.get(name, version);
        if (!record) throw this._error(`Version ${name}@${version} not found`, 404, 'VERSION_NOT_FOUND');
        return record;
    }

    _build(content) {
        try {
            return this._runtimeBuilder(content);
        } catch (err) {
            throw httpError(err.message, 400, this._kind.invalidCode, err.details ? { details: err.details } : {});
        }
    }

    /** Runs a VersionRange / ConfigurationRef check, giving its 400 this kind's code. */
    _check(fn) {
        try {
            return fn();
        } catch (err) {
            if (err.code === HELPER_INVALID_CODE && this._kind.invalidCode !== HELPER_INVALID_CODE) err.code = this._kind.invalidCode;
            throw err;
        }
    }

    _error(message, httpStatus, suffix, extra = {}) {
        return httpError(message, httpStatus, `${this._kind.codePrefix}_${suffix}`, extra);
    }

    _authorize(metadata) {
        if (!this._adminRoles) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => this._adminRoles.includes(r))) {
            throw httpError(`Roles "${roles}" are not allowed to change ${this._kind.label} configurations`, 403, this._kind.forbiddenCode);
        }
    }

    _user(metadata) {
        return metadata?.origin?.username ?? null;
    }

    _iso() {
        return new Date(this._now()).toISOString();
    }
};
