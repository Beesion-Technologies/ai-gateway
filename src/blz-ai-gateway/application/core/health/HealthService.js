// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * HealthService — liveness and readiness.
 *
 *   live()  → the process answers (no dependency checked: a slow database must not
 *             make Kubernetes restart healthy pods).
 *   ready() → every registered check, in parallel, each bounded by `timeoutMs`;
 *             { status: ok | degraded | down, checks: [...] }, httpStatus 200 unless a
 *             critical check failed (503). Results are cached for `cacheMs`, so frequent
 *             probes from several sources don't hammer the dependencies.
 */
module.exports = class HealthService {

    constructor({ checks = [], timeoutMs = 2000, cacheMs = 5000, now = Date.now, service = 'ai-gateway', version = null } = {}) {
        this._checks = [...checks];
        this._timeoutMs = timeoutMs;
        this._cacheMs = cacheMs;
        this._now = now;
        this._service = service;
        this._version = version;
        this._startedAt = now();
        this._cached = null;
    }

    register(check) {
        if (check && typeof check.check === 'function' && check.name) this._checks.push(check);
        return this;
    }

    get checkNames() { return this._checks.map(c => c.name); }

    live() {
        return { status: 'ok', service: this._service, version: this._version, uptimeSeconds: Math.round((this._now() - this._startedAt) / 1000) };
    }

    async ready() {
        if (this._cached && this._cached.expires > this._now()) return this._cached.value;
        const checks = await Promise.all(this._checks.map(c => this._run(c)));
        const criticalDown = checks.some(c => !c.ok && c.critical);
        const anyDown = checks.some(c => !c.ok);
        const value = {
            status: criticalDown ? 'down' : anyDown ? 'degraded' : 'ok',
            httpStatus: criticalDown ? 503 : 200,
            service: this._service,
            checks,
        };
        this._cached = { value, expires: this._now() + this._cacheMs };
        return value;
    }

    async _run(c) {
        const started = this._now();
        let timer;
        try {
            await Promise.race([
                Promise.resolve().then(() => c.check()),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout after ${this._timeoutMs} ms`)), this._timeoutMs); }),
            ]);
            return { name: c.name, ok: true, critical: c.critical !== false, latencyMs: this._now() - started };
        } catch (err) {
            return { name: c.name, ok: false, critical: c.critical !== false, latencyMs: this._now() - started, error: String(err?.message ?? err).slice(0, 200) };
        } finally {
            clearTimeout(timer);
        }
    }
};
