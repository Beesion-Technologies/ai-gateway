// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AuthorizationService = require('../../application/core/AuthorizationService.js');
const GatewayFactory       = require('./GatewayFactory.js');

/**
 * AuthorizationServiceBuilder — constructs a fully wired AuthorizationService instance.
 */
module.exports = class AuthorizationServiceBuilder {

    build({ dbPrefix, factory, config } = {}) {
        if (!dbPrefix) throw new Error('dbPrefix is required to build AuthorizationService');
        const gf = factory ?? new GatewayFactory(config);
        const authorizationRepository = gf.buildAuthorizationRepository();
        return new AuthorizationService(authorizationRepository, { cacheMs: gf.accessCacheMs });
    }
};