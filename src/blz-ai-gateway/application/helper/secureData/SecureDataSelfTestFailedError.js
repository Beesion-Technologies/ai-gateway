// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * SecureDataSelfTestFailedError — the policy in effect has self-test cases
 * (policy.tests) and at least one failed, so LLM calls are refused (HTTP 503)
 * until the policy is fixed or the tests pass on a re-run.
 */
module.exports = class SecureDataSelfTestFailedError extends Error {

    /** @param {string[]} failedTests - Names of the failed test cases. */
    constructor(failedTests = []) {
        super(`503 Secure Data self-tests failed (${failedTests.map(t => `"${t}"`).join(', ')}): LLM calls are disabled until the policy passes its tests`);
        this.name = 'SecureDataSelfTestFailed';
        this.failedTests = failedTests;
        this.code = 'SECURE_DATA_SELF_TEST_FAILED';
        this.httpStatus = 503;
    }

    toResponseBody() {
        return { error: 'SecureDataSelfTestFailed', message: this.message, code: this.code, failedTests: this.failedTests };
    }
};
