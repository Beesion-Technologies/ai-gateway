// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const IContentDetector = require('../../../application/ports/security/IContentDetector.js');
const PromptSanitizer = require('../../../application/pipeline/security/PromptSanitizer.js');
const ToxicityDetector = require('../../../application/pipeline/security/ToxicityDetector.js');

/** ToxicityDetector's categories → canonical guardrail categories. */
const TOXICITY = { hate_speech: 'hate', harassment: 'toxicity', self_harm: 'self_harm', violence: 'violence', explicit_content: 'sexual' };

/**
 * BuiltinContentDetector (`type: builtin`) — no external service: the same regular
 * expressions the agent pipeline's `sanitizer`/`toxicity` handlers use (one
 * implementation for both). Fast and cheap, English-centric and easy to evade:
 * a first line, to be combined with a model-based detector (llm-guard, granite-guardian…).
 * Every finding scores 1 and carries the matched span.
 */
module.exports = class BuiltinContentDetector extends IContentDetector {

    constructor({ name = 'builtin', patterns = [] } = {}) {
        super();
        this._name = name;
        this._sanitizer = new PromptSanitizer({ patterns: patterns.map(p => new RegExp(p, 'i')) });
        this._toxicity = new ToxicityDetector();
    }

    get name() { return this._name; }

    async analyze(text) {
        if (typeof text !== 'string' || !text) return [];
        const findings = [];
        for (const pattern of this._sanitizer.patterns()) {
            const m = pattern.exec(text);
            if (m) findings.push({ category: 'prompt_injection', score: 1, span: [m.index, m.index + m[0].length] });
        }
        for (const [category, patterns] of Object.entries(this._toxicity._patterns())) {
            for (const pattern of patterns) {
                const m = pattern.exec(text);
                if (m) findings.push({ category: TOXICITY[category] ?? 'harmful_content', score: 1, span: [m.index, m.index + m[0].length] });
            }
        }
        return findings;
    }
};
