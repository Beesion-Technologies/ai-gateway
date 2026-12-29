// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * GuardrailPolicy — a named content-safety policy (guardrails):
 *
 *   guardrails:
 *     default: standard            # policy for callers whose Tenant has none (omit = off)
 *     policies:
 *       standard:
 *         failMode: open           # a detector that fails: open (skip it) | closed (503 GUARDRAILS_UNAVAILABLE)
 *         inspectHistory: true     # false = only what came after the last assistant message
 *         detectors:
 *           - { name: patterns, type: builtin }
 *         rules:
 *           - { category: prompt_injection, directions: [input, tool_result], action: block, threshold: 0.5 }
 *           - { category: toxicity, directions: [input, output], action: flag }
 *           - { category: violence, directions: [output], action: redact, routes: [llm.call] }
 *
 * Directions: input (user messages), tool_result (tool messages — indirect
 * injection), output (the model's answer). Actions: block (input → 400, output →
 * 502 CONTENT_POLICY_VIOLATION; tool_result → the result is withheld and the model
 * told so), flag (audit + metric; tool_result → wrapped as untrusted data), redact
 * (the finding's span becomes [REDACTED]; findings without a span are blocked).
 * `threshold` (default 0.5): findings scoring below it are ignored.
 */
const CATEGORIES = ['prompt_injection', 'jailbreak', 'toxicity', 'hate', 'violence', 'sexual', 'self_harm', 'off_topic', 'harmful_content', 'secrets'];
const DIRECTIONS = ['input', 'tool_result', 'output', 'tool_description'];
const ACTIONS = ['block', 'flag', 'redact'];

function invalid(message) {
    return Object.assign(new Error(`[Guardrails] ${message}`), { httpStatus: 400, code: 'INVALID_GUARDRAIL_POLICY' });
}

const list = (v) => (v === undefined || v === null ? null : (Array.isArray(v) ? v : [v]).map(String));

module.exports = {
    CATEGORIES,
    DIRECTIONS,
    ACTIONS,

    /** @returns {{ name, failMode, inspectHistory, detectors: object[], rules: object[] }} */
    normalize(name, raw) {
        if (!raw || typeof raw !== 'object') throw invalid(`policy "${name}" must be an object`);
        const failMode = raw.failMode ?? 'open';
        if (!['open', 'closed'].includes(failMode)) throw invalid(`policy "${name}": failMode must be open or closed`);
        const detectors = raw.detectors ?? [];
        if (!Array.isArray(detectors) || !detectors.length) throw invalid(`policy "${name}" needs at least one detector`);
        const names = new Set();
        for (const d of detectors) {
            if (!d?.type) throw invalid(`policy "${name}": every detector needs a type`);
            const id = d.name ?? d.type;
            if (names.has(id)) throw invalid(`policy "${name}": detector name "${id}" repeated`);
            names.add(id);
        }
        const rules = (raw.rules ?? []).map((r, i) => {
            const where = `policy "${name}" rules[${i}]`;
            if (!CATEGORIES.includes(r?.category)) throw invalid(`${where}: category must be one of ${CATEGORIES.join(', ')}`);
            const directions = list(r.directions ?? r.direction) ?? ['input'];
            if (directions.some(d => !DIRECTIONS.includes(d))) throw invalid(`${where}: directions must be within ${DIRECTIONS.join(', ')}`);
            const action = r.action ?? 'block';
            if (!ACTIONS.includes(action)) throw invalid(`${where}: action must be one of ${ACTIONS.join(', ')}`);
            const threshold = r.threshold ?? 0.5;
            if (!(typeof threshold === 'number' && threshold >= 0 && threshold <= 1)) throw invalid(`${where}: threshold must be in [0, 1]`);
            const detectorsOf = list(r.detectors);
            if (detectorsOf?.some(d => !names.has(d))) throw invalid(`${where}: unknown detector in ${detectorsOf.join(', ')}`);
            return { category: r.category, directions, action, threshold, routes: list(r.routes), detectors: detectorsOf };
        });
        if (!rules.length) throw invalid(`policy "${name}" needs at least one rule`);
        return { name, failMode, inspectHistory: raw.inspectHistory !== false, detectors: detectors.map(d => ({ ...d, name: d.name ?? d.type })), rules };
    },
};
