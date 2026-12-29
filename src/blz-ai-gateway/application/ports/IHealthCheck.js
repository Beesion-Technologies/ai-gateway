// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * IHealthCheck — one dependency checked by GET /health/ready.
 * `critical`: when it fails the process is not ready (503 → the orchestrator stops
 * routing traffic to it). Non-critical failures only mark the status `degraded`:
 * features that already fail open (caches, usage records…) must not take a replica out.
 */
module.exports = class IHealthCheck {
    /** @returns {string} */
    get name() { throw new Error('not implemented'); }
    /** @returns {boolean} */
    get critical() { return true; }
    /** Resolves when healthy; throws (with a short message, never a secret) when not. */
    async check() { throw new Error('not implemented'); }
};
