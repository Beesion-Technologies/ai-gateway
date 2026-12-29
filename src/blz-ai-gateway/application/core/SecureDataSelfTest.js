// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const SecureDataGuard = require('./SecureDataGuard.js');

/**
 * SecureDataSelfTest — runs the policy's own test cases (policy.tests) through
 * SecureDataGuard.preview() — same detection and substitution logic as a real
 * call, but no LLM, no traces, nothing persisted — and checks each `expect`.
 *
 * A test case:
 *   { name, language?, text | messages, llmResponse?, expect: {
 *       blocked?: boolean,
 *       blockedEntities?: string[],             // all must be among the blocking entities
 *       detected?: string[], notDetected?: string[],
 *       sentToLlm?: string,                      // exact text the LLM receives (last user message)
 *       sentToLlmContains?: string[], sentToLlmNotContains?: string[],
 *       toClient?: string,                       // exact text the client gets back (restored)
 *       toClientContains?: string[], toClientNotContains?: string[] } }
 *
 * Without llmResponse the LLM is assumed to echo the protected text back (see preview()).
 */
module.exports = class SecureDataSelfTest {

    /**
     * @param {{ policy: object }|null} runtime - Runtime of the policy to test; null = protection off.
     * @returns {Promise<{ status: 'passed'|'failed'|'none', ranAt: string, total: number, passed: number, failed: number, results: object[] }>}
     */
    /**
     * @param {object|null} runtime - { policy, filterChain, surrogateGenerator } to test; null = protection off.
     * @param {object[]} [extraTests=[]] - Cases stored apart from the version (with a version range
     *   that includes it), run after the ones pinned in the policy itself (policy.tests).
     */
    static async run(runtime, extraTests = []) {
        const ranAt = new Date().toISOString();
        const runStartedAt = Date.now();
        const tests = [...(runtime?.policy?.tests ?? []), ...extraTests];
        if (!runtime || !tests.length) return { status: 'none', ranAt, total: 0, passed: 0, failed: 0, results: [] };

        const guard = new SecureDataGuard({ policyService: { resolve: async () => runtime }, enforceSelfTest: false });
        const results = [];
        for (const test of tests) {
            const startedAt = Date.now();
            let failures, preview = null;
            try {
                preview = await guard.preview({ text: test.text, messages: test.messages, llmResponse: test.llmResponse }, runtime);
                failures = SecureDataSelfTest.check(test.expect ?? {}, preview);
            } catch (err) {
                failures = [`Error running the test: ${err.message}`];
            }
            results.push({
                id: test.id ?? null,
                name: test.name,
                description: test.description ?? null,
                versions: test.versions ?? null,
                language: test.language ?? null,
                text: test.text ?? null,
                llmResponse: test.llmResponse ?? null,
                passed: failures.length === 0,
                failures,
                durationMs: Date.now() - startedAt,
                sentToLlm: preview?.sentToLlmText ?? null,
                toClient: preview?.llmResponse?.toClient ?? null,
            });
        }
        const passed = results.filter(r => r.passed).length;
        return { status: passed === results.length ? 'passed' : 'failed', ranAt, durationMs: Date.now() - runStartedAt, total: results.length, passed, failed: results.length - passed, results };
    }

    /**
     * @param {object} expect
     * @param {object} r - SecureDataGuard.preview() result.
     * @returns {string[]} One message per unmet expectation (empty = passed).
     */
    static check(expect, r) {
        const failures = [];
        const detected = new Set((r.detections ?? []).map(d => d.entity));
        const sent = r.sentToLlmText;
        const toClient = r.llmResponse?.toClient;

        if (expect.blocked !== undefined && Boolean(r.blocked) !== expect.blocked) {
            failures.push(expect.blocked
                ? 'Expected it to be blocked, but it was not'
                : `Expected it not to be blocked, but it was (${(r.entities ?? []).join(', ')})`);
        }
        for (const e of expect.blockedEntities ?? []) {
            if (!(r.entities ?? []).includes(e)) failures.push(`Expected it to be blocked by ${e}`);
        }
        for (const e of expect.detected ?? []) {
            if (!detected.has(e)) failures.push(`Expected ${e} to be detected`);
        }
        for (const e of expect.notDetected ?? []) {
            if (detected.has(e)) failures.push(`Expected ${e} not to be detected`);
        }

        const textChecks = [
            ['what the LLM receives', sent, expect.sentToLlm, expect.sentToLlmContains, expect.sentToLlmNotContains],
            ['what the client receives', toClient, expect.toClient, expect.toClientContains, expect.toClientNotContains],
        ];
        for (const [label, actual, exact, contains, notContains] of textChecks) {
            const wanted = exact !== undefined || contains?.length || notContains?.length;
            if (!wanted) continue;
            if (typeof actual !== 'string') { failures.push(`There is nothing to compare for ${label} (was the test blocked?)`); continue; }
            if (exact !== undefined && actual !== exact) failures.push(`${label}: expected "${exact}", got "${actual}"`);
            for (const s of contains ?? []) if (!actual.includes(s)) failures.push(`${label} should contain "${s}"`);
            for (const s of notContains ?? []) if (actual.includes(s)) failures.push(`${label} should not contain "${s}"`);
        }
        return failures;
    }
};
