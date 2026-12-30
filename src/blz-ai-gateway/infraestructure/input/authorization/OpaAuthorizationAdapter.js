// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../application/helper/Log.js').get('OpaAuthorizationAdapter');

const IAuthorizationAdapter = require('../../../application/ports/IAuthorizationAdapter.js');

/**
 * OpaAuthorizationAdapter — delegates authorization decisions to Open Policy Agent.
 *
 * Authentication is delegated to an injected authnAdapter.
 * Authorization is evaluated by POSTing to an OPA REST endpoint.
 * Fails CLOSED — if OPA is unreachable the request is DENIED.
 *
 * Expected OPA input:
 *   { "input": { "identity": {...}, "action": "tool.call", "resource": "billing__getBalance" } }
 *
 * Expected OPA response:
 *   { "result": true }  or  { "result": false }
 *
 * @param {object} opts
 * @param {string}   opts.opaEndpoint        - Full OPA query URL.
 * @param {object}   opts.authnAdapter       - Handles authenticate() and resolveRole().
 * @param {number}   [opts.timeoutMs=3000]
 */
class OpaAuthorizationAdapter extends IAuthorizationAdapter {

    constructor({ opaEndpoint, authnAdapter, timeoutMs = 3000 }) {
        super();
        if (!opaEndpoint)  throw new Error('[OpaAuthorizationAdapter] opaEndpoint is required');
        if (!authnAdapter) throw new Error('[OpaAuthorizationAdapter] authnAdapter is required');
        this._endpoint     = opaEndpoint;
        this._authnAdapter = authnAdapter;
        this._timeoutMs    = timeoutMs;
    }

    authenticate(request) { return this._authnAdapter.authenticate(request); }

    async isAllowed({ identity, action, resource }) {
        const ctrl = new AbortController();
        const t    = setTimeout(() => ctrl.abort(), this._timeoutMs);
        try {
            const res = await fetch(this._endpoint, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({ input: { identity, action, resource } }),
                signal:  ctrl.signal,
            });
            if (!res.ok) {
                log.error(`HTTP ${res.status} — denying`);
                return false;
            }
            return (await res.json())?.result === true;
        } catch (err) {
            log.error(`${err.message} — denying`);
            return false; // fail closed
        } finally {
            clearTimeout(t); // after the whole answer is read
        }
    }

    resolveRole(identity) { return this._authnAdapter.resolveRole(identity); }
}

module.exports = OpaAuthorizationAdapter;