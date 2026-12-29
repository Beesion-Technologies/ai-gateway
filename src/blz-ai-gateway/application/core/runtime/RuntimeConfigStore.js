// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const log = require('../../helper/Log.js').get('RuntimeConfigStore');
const ForbiddenError = require('../../helper/ForbiddenError.js');

/**
 * RuntimeConfigStore — config sections editable at runtime, without a redeploy, shared by
 * every replica. One pattern for every section instead of one per feature:
 *
 *   - a section has `validate(raw) → value` (throws 400 on invalid: nothing is saved) and
 *     `apply(value)` (swaps it into the running component);
 *   - its effective value is the stored one, or the config file's (`fromConfig`) when none
 *     is stored — DELETE goes back to the config;
 *   - a change is saved (IRuntimeConfigRepository), applied locally, and announced on a
 *     pub/sub channel; every replica also re-reads at most every `refreshMs`, and a failed
 *     read or an invalid stored value keeps the last applied one.
 *
 * Sections wired by AiGatewayBuilder: routing.models, rateLimits, cache, guardrails, …
 *
 * Concurrency and history: versions only grow (a DELETE writes a tombstone version, so going back
 * to the config is a change like any other). `set`/`delete`/`rollback` accept `expectedVersion`
 * (HTTP If-Match): if the section changed since it was read → 409 RUNTIME_CONFIG_CONFLICT; the
 * write itself is a compare-and-set, so two concurrent writers never both win. The last
 * HISTORY_LIMIT versions are kept with each section (`history()`, `rollback(version)`).
 */
const HISTORY_LIMIT = 20;

module.exports = class RuntimeConfigStore {

    /**
     * @param {object} deps
     * @param {object} deps.repository                 - IRuntimeConfigRepository
     * @param {Record<string, { validate: Function, apply: Function, fromConfig?: any }>} deps.sections
     * @param {object} [deps.messageProvider]          - pub/sub (RedisPubSubMessageProvider)
     * @param {string} [deps.channel]
     * @param {number} [deps.refreshMs=30000]
     * @param {string[]|null} [deps.adminRoles]        - security.runtimeConfigAdminRoles
     */
    constructor({ repository, sections, messageProvider = null, channel = 'gw:runtime-config:changed', refreshMs = 30000, adminRoles = null, now = Date.now }) {
        this._repository = repository;
        this._sections = sections;
        this._messageProvider = messageProvider;
        this._channel = channel;
        this._refreshMs = refreshMs;
        this._adminRoles = adminRoles?.length ? adminRoles : null;
        this._now = now;
        this._applied = new Map(); // section → { version, source }
        this._timer = null;
    }

    get sectionNames() { return Object.keys(this._sections); }

    async init() {
        await this.refresh();
        if (this._messageProvider) {
            try {
                await this._messageProvider.connect();
                await this._messageProvider.subscribe(this._channel, () => this.refresh());
            } catch (err) {
                log.warn(`change notifications unavailable, relying on the ${this._refreshMs / 1000}s reload: ${err.message}`);
            }
        }
        if (this._refreshMs > 0) {
            this._timer = setInterval(() => this.refresh(), this._refreshMs);
            this._timer.unref?.();
        }
        return this;
    }

    /** Re-reads every section and applies the ones whose version changed. Never throws. */
    async refresh() {
        let stored;
        try {
            stored = new Map((await this._repository.list()).map(r => [r.section, r]));
        } catch (err) {
            log.error(`reload failed, keeping what this replica knew: ${err.message}`);
            return;
        }
        for (const name of this.sectionNames) {
            const record = stored.get(name) ?? null;
            const version = record && !record.deleted ? record.version : (record ? `config@${record.version}` : 'config');
            if (this._applied.get(name)?.version === version) continue;
            try {
                this._apply(name, record);
            } catch (err) {
                log.error(`section "${name}" (version ${version}) could not be applied, keeping the previous one: ${err.message}`);
            }
        }
    }

    _apply(name, record) {
        const section = this._sections[name];
        const live = record && !record.deleted ? record : null;
        const value = live ? section.validate(live.value) : (section.fromConfig === undefined ? undefined : section.validate(section.fromConfig));
        section.apply(value);
        this._applied.set(name, { version: live ? live.version : (record ? `config@${record.version}` : 'config'), source: live ? 'api' : 'config' });
    }

    _section(name) {
        const section = this._sections[name];
        if (!section) throw Object.assign(new Error(`unknown runtime config section "${name}" (${this.sectionNames.join(', ')})`), { httpStatus: 404, code: 'RUNTIME_CONFIG_SECTION_NOT_FOUND' });
        return section;
    }

    _authorize(metadata) {
        if (!this._adminRoles) return;
        const roles = metadata?.origin?.roles ?? [];
        if (!roles.some(r => this._adminRoles.includes(r))) throw new ForbiddenError('only security.runtimeConfigAdminRoles can change the runtime config', 'RUNTIME_CONFIG_FORBIDDEN');
    }

    /** Every section: where its value comes from and its version. */
    async list() {
        const stored = new Map((await this._repository.list()).map(r => [r.section, r]));
        return this.sectionNames.map(name => {
            const r = stored.get(name);
            return { section: name, source: r && !r.deleted ? 'api' : 'config', version: r?.version ?? null, updatedAt: r?.updatedAt ?? null, updatedBy: r?.updatedBy ?? null };
        });
    }

    /** One section: the effective value (stored, or the config file's). */
    async get(name) {
        const section = this._section(name);
        const r = await this._repository.get(name);
        return r && !r.deleted
            ? { section: name, source: 'api', value: r.value, version: r.version, updatedAt: r.updatedAt, updatedBy: r.updatedBy }
            : { section: name, source: 'config', value: section.fromConfig ?? null, version: r?.version ?? null, updatedAt: r?.updatedAt ?? null, updatedBy: r?.updatedBy ?? null };
    }

    /** Previous versions of a section, newest first: { version, value | deleted, updatedAt, updatedBy }. */
    async history(name) {
        this._section(name);
        const r = await this._repository.get(name);
        if (!r) return [];
        return [RuntimeConfigStore._entry(r), ...(r.history ?? [])];
    }

    /** Puts back the value a section had at `version` (as a new version). 404 when it's no longer kept. */
    async rollback(name, version, metadata = {}, { expectedVersion } = {}) {
        const entry = (await this.history(name)).find(h => h.version === Number(version));
        if (!entry) throw Object.assign(new Error(`version ${version} of section "${name}" is not in its history`), { httpStatus: 404, code: 'RUNTIME_CONFIG_VERSION_NOT_FOUND' });
        return entry.deleted ? this.delete(name, metadata, { expectedVersion }) : this.set(name, entry.value, metadata, { expectedVersion });
    }

    static _entry(r) {
        return r.deleted
            ? { version: r.version, deleted: true, updatedAt: r.updatedAt, updatedBy: r.updatedBy }
            : { version: r.version, value: r.value, updatedAt: r.updatedAt, updatedBy: r.updatedBy };
    }

    /** Compare-and-set of the next version of a section (value, or a tombstone). @private */
    async _write(name, value, metadata, expectedVersion, deleted = false) {
        const current = await this._repository.get(name);
        const currentVersion = current?.version ?? 0;
        if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== currentVersion) {
            throw RuntimeConfigStore._conflict(name, currentVersion);
        }
        const record = {
            section: name,
            ...(deleted ? { deleted: true } : { value }),
            version: currentVersion + 1,
            updatedAt: new Date(this._now()).toISOString(),
            updatedBy: metadata?.origin?.username ?? null,
            history: current ? [RuntimeConfigStore._entry(current), ...(current.history ?? [])].slice(0, HISTORY_LIMIT) : [],
        };
        if (!(await this._repository.setIf(record, currentVersion))) throw RuntimeConfigStore._conflict(name, null);
        return record;
    }

    static _conflict(name, currentVersion) {
        return Object.assign(new Error(`section "${name}" was changed by someone else${currentVersion !== null ? ` (now version ${currentVersion})` : ''}: read it again and retry`),
            { httpStatus: 409, code: 'RUNTIME_CONFIG_CONFLICT', details: { section: name, currentVersion } });
    }

    /** Validates, saves, applies here and tells the other replicas. 400 on an invalid value (nothing changes). */
    async set(name, value, metadata = {}, { expectedVersion } = {}) {
        this._authorize(metadata);
        const section = this._section(name);
        let normalized;
        try {
            normalized = section.validate(value);
        } catch (err) {
            if (!err.httpStatus) Object.assign(err, { httpStatus: 400, code: 'INVALID_RUNTIME_CONFIG' });
            throw err;
        }
        const record = await this._write(name, value, metadata, expectedVersion);
        section.apply(normalized);
        this._applied.set(name, { version: record.version, source: 'api' });
        await this._announce(name);
        return this.get(name);
    }

    /** Back to the config file's value. */
    async delete(name, metadata = {}, { expectedVersion } = {}) {
        this._authorize(metadata);
        this._section(name);
        const current = await this._repository.get(name);
        if (!current || current.deleted) {
            if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== (current?.version ?? 0)) throw RuntimeConfigStore._conflict(name, current?.version ?? 0);
            return this.get(name); // already on the config's value
        }
        const record = await this._write(name, undefined, metadata, expectedVersion, true);
        this._apply(name, record);
        await this._announce(name);
        return this.get(name);
    }

    async _announce(section) {
        try { await this._messageProvider?.publish(this._channel, { section, at: this._now() }); } catch (err) {
            log.warn(`change notification failed (other replicas pick it up within ${this._refreshMs / 1000}s): ${err.message}`);
        }
    }

    async close() {
        if (this._timer) clearInterval(this._timer);
        try { await this._messageProvider?.disconnect?.(); } catch { /* already closed */ }
        await this._repository.close?.();
    }
};
