// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../helper/Log.js').get('SecureDataConfigurationService');

const VersionedConfigurationService = require('./versioning/VersionedConfigurationService.js');
const PolicyDiff = require('../helper/secureData/PolicyDiff.js');
const SecurityPolicy = require('../helper/secureData/SecurityPolicy.js');

/**
 * SecureDataConfigurationService — Secure Data configurations and their
 * versions, on the shared
 * VersionedConfigurationService (configurations, one draft each, immutable
 * semver versions, test cases by range).
 *
 * What is Secure Data's own: the content is a `policy`; PolicyDiff suggests the
 * number; a version's self-test also runs its pinned cases (policy.tests), which
 * a "new version from this one" draft doesn't copy; error codes SECURE_DATA_*.
 *
 * Which versions are in use (assigned to a Tenant or as the gateway default)
 * comes from `assignments()`, wired by SecureDataPolicyService: an assigned
 * version can't be retired, and a test that fails on one can't be saved.
 */
module.exports = class SecureDataConfigurationService extends VersionedConfigurationService {

    /**
     * @param {object} opts
     * @param {object} opts.configurations - ISecureDataConfigurationRepository.
     * @param {object} opts.versions       - ISecureDataPolicyVersionRepository.
     * @param {object} opts.tests          - ISecureDataTestRepository.
     * @param {(policy: object) => object|null} opts.runtimeBuilder - Validates + builds a runtime (throws on an invalid policy).
     * @param {(runtime: object|null, tests: object[]) => Promise<object>} opts.selfTestRunner - SecureDataSelfTest.run.
     * @param {string[]|null} [opts.adminRoles=null] - Roles allowed to write. null = any authenticated caller.
     * @param {() => number} [opts.now=Date.now]
     * @param {() => string} [opts.newId]
     */
    constructor(opts) {
        super({
            ...opts,
            log,
            kind: {
                field: 'policy',
                codePrefix: 'SECURE_DATA',
                invalidCode: 'INVALID_SECURE_DATA_POLICY',
                forbiddenCode: 'SECURE_DATA_POLICY_FORBIDDEN',
                label: 'Secure Data',
                suggestBump: (previous, next) => PolicyDiff.suggestBump(previous, next),
                validateTest: (test) => SecurityPolicy.validateTest(test),
                // Pinned cases (policy.tests) belong to the version they came with.
                copyContent: ({ tests: _pinned, ...copy }) => copy,
            },
        });
    }

    /**
     * Publishes a policy directly (no draft): used by the legacy single-policy
     * API, the config seed and the migration. Creates the configuration if needed.
     */
    async publishPolicy(name, policy, input = {}, metadata = {}, opts = {}) {
        return this.publishContent(name, policy, input, metadata, opts);
    }

    /** Self-test of an unsaved policy against the cases of `configuration@version`. */
    async runSelfTestsOfPolicy(policy, target = {}) {
        return this.runSelfTestsOfContent(policy, target);
    }
};
