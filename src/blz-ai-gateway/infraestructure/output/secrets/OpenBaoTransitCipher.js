// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const fs = require('fs');
const log = require('../../../application/helper/Log.js').get('OpenBaoTransitCipher');

/**
 * OpenBaoTransitCipher — encryption as a service with the transit engine of
 * OpenBao (MPL 2.0; API-compatible with HashiCorp Vault): the master key never
 * enters the gateway process, OpenBao rotates it, and every encrypt/decrypt is
 * audited there.
 *
 *   POST {url}/v1/{mount}/encrypt/{key}  { plaintext: base64 }   → data.ciphertext ("vault:vN:…")
 *   POST {url}/v1/{mount}/decrypt/{key}  { ciphertext }          → data.plaintext (base64)
 *
 * Auth: a token (`token`, e.g. from $VAR) or Kubernetes (`auth: { method: kubernetes,
 * role, path?: kubernetes, jwtPath? }` → POST /v1/auth/{path}/login with the service
 * account JWT), renewed before its lease ends and on a 403.
 */
module.exports = class OpenBaoTransitCipher {

    constructor({ url, token = null, auth = null, mount = 'transit', key, namespace = null, timeoutMs = 3000 }, { http, now = Date.now } = {}) {
        if (!url) throw new Error('[OpenBaoTransitCipher] url is required');
        if (!key) throw new Error('[OpenBaoTransitCipher] the transit key name is required (security.secrets.transitKey)');
        if (!token && auth?.method !== 'kubernetes') throw new Error('[OpenBaoTransitCipher] a token or auth.method: kubernetes is required');
        this._base = url.replace(/\/+$/, '');
        this._mount = mount;
        this._key = key;
        this._staticToken = token;
        this._auth = auth;
        this._namespace = namespace;
        this._timeoutMs = timeoutMs;
        this._http = http ?? require('axios');
        this._now = now;
        this._token = token;
        this._tokenExpires = token ? Infinity : 0;
    }

    static isCiphertext(value) {
        return typeof value === 'string' && /^vault:v\d+:/.test(value);
    }

    _headers(token) {
        const h = { 'X-Vault-Token': token };
        if (this._namespace) h['X-Vault-Namespace'] = this._namespace;
        return h;
    }

    async _login() {
        if (this._staticToken) return this._staticToken;
        const jwt = fs.readFileSync(this._auth.jwtPath ?? '/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8').trim();
        const { data } = await this._http.post(`${this._base}/v1/auth/${this._auth.path ?? 'kubernetes'}/login`, { role: this._auth.role, jwt }, { timeout: this._timeoutMs });
        this._token = data.auth.client_token;
        // Renew at 80 % of the lease.
        this._tokenExpires = this._now() + (data.auth.lease_duration ?? 3600) * 800;
        return this._token;
    }

    async _tokenNow() {
        if (this._token && this._now() < this._tokenExpires) return this._token;
        return this._login();
    }

    async _call(op, body) {
        const url = `${this._base}/v1/${this._mount}/${op}/${this._key}`;
        let token = await this._tokenNow();
        try {
            return (await this._http.post(url, body, { headers: this._headers(token), timeout: this._timeoutMs })).data;
        } catch (err) {
            if (err.response?.status !== 403 || this._staticToken) throw this._error(op, err);
            log.warn('transit returned 403 — logging in again');
            this._token = null;
            token = await this._login();
            try { return (await this._http.post(url, body, { headers: this._headers(token), timeout: this._timeoutMs })).data; } catch (e) { throw this._error(op, e); }
        }
    }

    _error(op, err) {
        // Never the plaintext or the token in the message.
        return Object.assign(new Error(`[OpenBaoTransitCipher] ${op} failed: ${err.response?.status ?? err.code ?? err.message}`), { httpStatus: 503, code: 'SECRETS_UNAVAILABLE' });
    }

    async encrypt(plaintext) {
        const data = await this._call('encrypt', { plaintext: Buffer.from(String(plaintext), 'utf8').toString('base64') });
        return data.data.ciphertext;
    }

    async decrypt(ciphertext) {
        const data = await this._call('decrypt', { ciphertext });
        return Buffer.from(data.data.plaintext, 'base64').toString('utf8');
    }
};
