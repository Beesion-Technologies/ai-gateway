// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const jsonSchema = require('jsonschema');
const PiiEntities = require('./PiiEntities.js');

const ACTIONS = ['ALLOW', 'MASK', 'ANONYMIZE', 'REPLACE', 'BLOCK'];
const OUTPUT_ACTIONS = ['ALLOW', 'MASK', 'BLOCK'];
const REVERSIBLE = ['ANONYMIZE', 'REPLACE'];
const ROLES = ['system', 'user', 'assistant', 'tool'];

const ruleSchema = {
    type: 'object',
    required: ['entity', 'action'],
    properties: {
        entity:    { type: 'string', minLength: 1 },
        action:    { type: 'string', enum: ACTIONS },
        threshold: { type: 'number', minimum: 0, maximum: 1 },
    },
};

const testSchema = {
    type: 'object',
    required: ['name'],
    properties: {
        id:            { type: 'string' },
        configuration: { type: 'string', description: 'Configuration the case belongs to (cases stored apart from versions).' },
        versions:      { type: 'string', description: 'Semver range of the versions the case applies to (e.g. ^1.5.2).' },
        name:          { type: 'string', minLength: 1 },
        description:   { type: 'string' },
        language:      { type: 'string', description: 'Free label to group/filter cases (e.g. es, pt, en, multi).' },
        text:          { type: 'string' },
        messages:      { type: 'array', items: { type: 'object' } },
        llmResponse:   { type: 'string' },
        expect: {
            type: 'object',
            additionalProperties: false,
            properties: {
                blocked:              { type: 'boolean' },
                blockedEntities:      { type: 'array', items: { type: 'string' } },
                detected:             { type: 'array', items: { type: 'string' } },
                notDetected:          { type: 'array', items: { type: 'string' } },
                sentToLlm:            { type: 'string' },
                sentToLlmContains:    { type: 'array', items: { type: 'string' } },
                sentToLlmNotContains: { type: 'array', items: { type: 'string' } },
                toClient:             { type: 'string' },
                toClientContains:     { type: 'array', items: { type: 'string' } },
                toClientNotContains:  { type: 'array', items: { type: 'string' } },
            },
        },
    },
};

const schema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'SecureData.SecurityPolicy',
    type: 'object',
    required: ['filters'],
    properties: {
        enabled:  { type: 'boolean' },
        mode:     { type: 'string', enum: ['enforce', 'monitor'] },
        failMode: { type: 'string', enum: ['closed', 'open'] },
        tokenFormat: { type: 'string', pattern: '\\{entity\\}.*\\{index\\}' },
        languages: {
            type: 'object',
            properties: {
                supported: { type: 'array', items: { type: 'string' }, minItems: 1 },
                default:   { type: 'string' },
                strategy:  { type: 'string', enum: ['all', 'detect'] },
            },
        },
        inspect: {
            type: 'object',
            properties: {
                roles:                { type: 'array', items: { type: 'string', enum: ROLES } },
                toolCallArguments:    { type: 'boolean' },
                onUnsupportedContent: { type: 'string', enum: ['allow', 'block'] },
            },
        },
        filters: {
            type: 'array',
            minItems: 1,
            items: {
                type: 'object',
                required: ['name', 'type'],
                properties: {
                    name:      { type: 'string', minLength: 1 },
                    type:      { type: 'string', minLength: 1 },
                    enabled:   { type: 'boolean' },
                    required:  { type: 'boolean' },
                    languages: { type: 'array', items: { type: 'string' } },
                    entities:  { type: 'array', items: { type: 'string' } },
                    timeoutMs: { type: 'integer', minimum: 1 },
                    allowList: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'presidio: exact words never reported (false positives of the NER model).' },
                    customPatterns: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['entity', 'pattern'],
                            properties: {
                                entity:  { type: 'string', minLength: 1 },
                                pattern: { type: 'string', minLength: 1 },
                                score:   { type: 'number', minimum: 0, maximum: 1 },
                                flags:   { type: 'string' },
                            },
                        },
                    },
                },
            },
        },
        rules: {
            type: 'object',
            properties: {
                input:  { type: 'array', items: ruleSchema },
                output: { type: 'array', items: ruleSchema },
            },
        },
        replace: {
            type: 'object',
            properties: {
                generator: { type: 'string' },
                locales:   { type: 'object', additionalProperties: { type: 'string' } },
                person:    { type: 'object', properties: { matchParts: { type: 'boolean' } } },
            },
        },
        vault: { type: 'object', properties: { ttlSeconds: { type: 'integer', minimum: 1 } } },
        tests: {
            type: 'array',
            description: 'Self-test cases pinned to this version (SecureDataSelfTest). Cases shared across versions live apart, with a version range.',
            items: testSchema,
        },
        audit: { type: 'object', properties: { enabled: { type: 'boolean' } } },
    },
};

/**
 * SecurityPolicy — validated, defaulted value object for the
 * `security.dataProtection` config block.
 *
 * Built once at startup via SecurityPolicy.from(cfg); an invalid config throws
 * so the gateway refuses to start instead of running with a policy that
 * silently doesn't protect what it claims to.
 */
module.exports = class SecurityPolicy {

    /**
     * @param {object} cfg - Raw security.dataProtection block ($VARs already resolved).
     * @returns {SecurityPolicy}
     * @throws {Error} If the config is structurally or semantically invalid.
     */
    /**
     * Validates one test case on its own (cases stored apart from versions).
     * @param {object} test
     * @returns {object} The same test.
     * @throws {Error} 400 INVALID_SECURE_DATA_POLICY.
     */
    static validateTest(test) {
        const errors = [];
        const result = jsonSchema.validate(test, testSchema);
        if (!result.valid) errors.push(...result.errors.map(e => `${e.property}: ${e.message}`));
        if (test && test.text === undefined && !test.messages?.length) errors.push(`test "${test.name}": needs text or messages`);
        if (errors.length) {
            throw Object.assign(new Error(`[SecurityPolicy] Invalid test case:\n${errors.map(e => `  - ${e}`).join('\n')}`), { httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });
        }
        return test;
    }

    static from(cfg = {}) {
        const result = jsonSchema.validate(cfg, schema);
        if (!result.valid) {
            const errors = result.errors.map(e => `  - ${e.property}: ${e.message}`).join('\n');
            throw new Error(`[SecurityPolicy] Invalid security.dataProtection:\n${errors}`);
        }
        return new SecurityPolicy(cfg);
    }

    constructor(cfg) {
        const supported = cfg.languages?.supported ?? ['es', 'pt', 'en'];
        this.mode = cfg.mode ?? 'enforce';
        this.failMode = cfg.failMode ?? 'closed';
        this.tokenFormat = cfg.tokenFormat ?? '<{entity}_{index}>';
        this.languages = Object.freeze({
            supported,
            default: cfg.languages?.default ?? supported[0],
            strategy: cfg.languages?.strategy ?? 'all',
        });
        this.inspect = Object.freeze({
            roles: cfg.inspect?.roles ?? ['user', 'assistant', 'tool'],
            toolCallArguments: cfg.inspect?.toolCallArguments ?? true,
            onUnsupportedContent: cfg.inspect?.onUnsupportedContent ?? 'allow',
        });
        this.filters = Object.freeze(cfg.filters.map(f => Object.freeze({ enabled: true, required: true, ...f })));
        this.rules = Object.freeze({
            input: Object.freeze((cfg.rules?.input ?? []).map(r => Object.freeze({ threshold: 0.5, ...r }))),
            output: Object.freeze((cfg.rules?.output ?? []).map(r => Object.freeze({ threshold: 0.5, ...r }))),
        });
        this.replace = Object.freeze({
            generator: cfg.replace?.generator ?? 'builtin',
            locales: { es: 'es-AR', pt: 'pt-BR', en: 'en-US', ...(cfg.replace?.locales ?? {}) },
            person: { matchParts: cfg.replace?.person?.matchParts ?? true },
        });
        this.vault = Object.freeze({ ttlSeconds: cfg.vault?.ttlSeconds ?? 3600 });
        this.audit = Object.freeze({ enabled: cfg.audit?.enabled ?? true });
        this.tests = Object.freeze((cfg.tests ?? []).map(t => Object.freeze({ ...t })));

        this._validate();
        Object.freeze(this);
    }

    /** @returns {object[]} Filters with enabled !== false. */
    get enabledFilters() {
        return this.filters.filter(f => f.enabled !== false);
    }

    /**
     * @param {string} entity
     * @param {'input'|'output'} direction
     * @returns {{ entity, action, threshold }|null}
     */
    ruleFor(entity, direction) {
        return this.rules[direction].find(r => r.entity === entity) ?? null;
    }

    /** @returns {boolean} Whether any input rule needs the reversible vault (ANONYMIZE/REPLACE). */
    usesReversibleActions() {
        return this.rules.input.some(r => REVERSIBLE.includes(r.action));
    }

    /** @returns {string[]} Entities configured with action REPLACE. */
    replaceEntities() {
        return this.rules.input.filter(r => r.action === 'REPLACE').map(r => r.entity);
    }

    /** @param {string} language @returns {string} Dictionary locale for REPLACE. */
    localeFor(language) {
        return this.replace.locales[language] ?? this.replace.locales[this.languages.default] ?? 'es-AR';
    }

    _validate() {
        const errors = [];
        const names = this.filters.map(f => f.name);
        const duplicated = names.filter((n, i) => names.indexOf(n) !== i);
        if (duplicated.length) errors.push(`duplicated filter name(s): ${[...new Set(duplicated)].join(', ')}`);

        const enabled = this.enabledFilters;
        if (!enabled.length) errors.push('at least one filter must be enabled');

        for (const f of this.filters) {
            const unknownLangs = (f.languages ?? []).filter(l => !this.languages.supported.includes(l));
            if (unknownLangs.length) errors.push(`filter "${f.name}": language(s) ${unknownLangs.join(', ')} not in languages.supported`);
        }
        if (!this.languages.supported.includes(this.languages.default)) {
            errors.push(`languages.default "${this.languages.default}" is not in languages.supported`);
        }

        const customEntities = this.filters.flatMap(f => (f.customPatterns ?? []).map(p => p.entity));
        const known = new Set([...PiiEntities.ENTITIES, ...customEntities]);

        for (const direction of ['input', 'output']) {
            const seen = new Set();
            for (const rule of this.rules[direction]) {
                if (!known.has(rule.entity)) errors.push(`rules.${direction}: unknown entity "${rule.entity}" (not canonical nor in customPatterns)`);
                if (seen.has(rule.entity)) errors.push(`rules.${direction}: entity "${rule.entity}" has more than one rule`);
                seen.add(rule.entity);
                if (direction === 'output' && !OUTPUT_ACTIONS.includes(rule.action)) {
                    errors.push(`rules.output: action ${rule.action} not allowed for "${rule.entity}" (only ${OUTPUT_ACTIONS.join(', ')})`);
                }
                if (rule.action === 'REPLACE' && PiiEntities.NOT_REPLACEABLE.includes(rule.entity)) {
                    errors.push(`rules.input: REPLACE is not allowed for "${rule.entity}" — use MASK or BLOCK`);
                }
            }
        }

        // A rule on a context-only entity (PERSON, LOCATION, NRP) can never fire
        // with regex filters alone — refuse to start rather than look protected.
        const hasContextFilter = enabled.some(f => f.type !== 'regex');
        const contextRules = [...this.rules.input, ...this.rules.output]
            .filter(r => PiiEntities.CONTEXT_ONLY.includes(r.entity) && r.action !== 'ALLOW');
        if (contextRules.length && !hasContextFilter) {
            const list = [...new Set(contextRules.map(r => r.entity))].join(', ');
            errors.push(`rule(s) on ${list} require at least one enabled presidio (or other NER) filter — the regex filter cannot detect them`);
        }

        const testNames = this.tests.map(t => t.name);
        const dupTests = testNames.filter((n, i) => testNames.indexOf(n) !== i);
        if (dupTests.length) errors.push(`duplicated test name(s): ${[...new Set(dupTests)].join(', ')}`);
        for (const t of this.tests) {
            if (t.text === undefined && !t.messages?.length) errors.push(`test "${t.name}": needs text or messages`);
        }

        if (errors.length) throw new Error(`[SecurityPolicy] Invalid security.dataProtection:\n${errors.map(e => `  - ${e}`).join('\n')}`);
    }
};
