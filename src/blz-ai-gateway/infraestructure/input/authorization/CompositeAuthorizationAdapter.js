// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IAuthorizationAdapter = require('../../../application/ports/IAuthorizationAdapter.js');

/**
 * CompositeAuthorizationAdapter — combines authn and authz from separate adapters.
 *
 * Common combinations:
 *   JWT authn + YAML RBAC authz  →  { authn: JwtOidcAuthorizationAdapter, authz: YamlRbacAuthorizationAdapter }
 *   JWT authn + OPA authz        →  { authn: JwtOidcAuthorizationAdapter, authz: OpaAuthorizationAdapter }
 *   Header   + OPA authz         →  { authn: YamlRbacAuthorizationAdapter, authz: OpaAuthorizationAdapter }
 *
 * @param {object} opts
 * @param {IAuthorizationAdapter} opts.authnAdapter - Handles authenticate() and resolveRole().
 * @param {IAuthorizationAdapter} opts.authzAdapter - Handles isAllowed().
 */
class CompositeAuthorizationAdapter extends IAuthorizationAdapter {

    constructor({ authnAdapter, authzAdapter }) {
        super();
        if (!authnAdapter) throw new Error('[CompositeAuthorizationAdapter] authnAdapter is required');
        if (!authzAdapter) throw new Error('[CompositeAuthorizationAdapter] authzAdapter is required');
        this._authn = authnAdapter;
        this._authz = authzAdapter;
    }

    authenticate(request)  { return this._authn.authenticate(request); }
    isAllowed(opts)         { return this._authz.isAllowed(opts); }
    resolveRole(identity)   { return this._authn.resolveRole(identity); }
}

module.exports = CompositeAuthorizationAdapter;