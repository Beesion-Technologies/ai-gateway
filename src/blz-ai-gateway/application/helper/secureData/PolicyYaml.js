// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const yaml = require('js-yaml');

// Starter policy offered by "Load template" in the management UI: the regex
// filter only (runs inside the gateway, nothing else to deploy), reversible
// substitution for contact data and documents, blocking for cards and secrets,
// and a few self-test cases to start from.
const TEMPLATE = {
    enabled: true,
    mode: 'enforce',
    failMode: 'closed',
    languages: { supported: ['es', 'pt', 'en'], default: 'es', strategy: 'all' },
    filters: [{ name: 'regex', type: 'regex', required: true }],
    rules: {
        input: [
            { entity: 'CREDIT_CARD', action: 'BLOCK', threshold: 0.85 },
            { entity: 'API_KEY', action: 'BLOCK', threshold: 0.8 },
            { entity: 'SECRET', action: 'BLOCK', threshold: 0.8 },
            { entity: 'EMAIL_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
            { entity: 'PHONE_NUMBER', action: 'ANONYMIZE', threshold: 0.7 },
            { entity: 'IP_ADDRESS', action: 'ANONYMIZE', threshold: 0.7 },
            { entity: 'GOV_ID', action: 'ANONYMIZE', threshold: 0.8 },
            { entity: 'IBAN', action: 'ANONYMIZE', threshold: 0.8 },
        ],
        output: [
            { entity: 'API_KEY', action: 'MASK', threshold: 0.8 },
            { entity: 'SECRET', action: 'MASK', threshold: 0.8 },
        ],
    },
    tests: [
        { name: 'ES · El email se anonimiza y se restaura', language: 'es', text: 'Escribile a juan.perez@acme.com',
          expect: { sentToLlm: 'Escribile a <EMAIL_ADDRESS_1>', toClient: 'Escribile a juan.perez@acme.com' } },
        { name: 'PT · CPF é anonimizado e restaurado', language: 'pt', text: 'O CPF do titular é 529.982.247-25',
          expect: { sentToLlm: 'O CPF do titular é <GOV_ID_1>', toClient: 'O CPF do titular é 529.982.247-25' } },
        { name: 'EN · Block: credit card', language: 'en', text: 'Charge my Visa 4111-1111-1111-1111 today.',
          expect: { blocked: true, blockedEntities: ['CREDIT_CARD'] } },
    ],
};

/**
 * PolicyYaml — the Secure Data policy as YAML text, for editors (the
 * management UI shows and saves the policy as YAML, same shape as
 * security.dataProtection in the gateway config).
 */
module.exports = {
    /** @param {object|null} policy @returns {string} */
    stringify(policy) {
        return policy ? yaml.dump(policy, { lineWidth: 200, noRefs: true }) : '';
    },

    /**
     * @param {string} text
     * @returns {object}
     * @throws 400 INVALID_SECURE_DATA_POLICY on a YAML syntax error or a non-mapping document.
     */
    parse(text) {
        let parsed;
        try {
            parsed = yaml.load(text ?? '');
        } catch (err) {
            throw Object.assign(new Error(`Invalid YAML: ${err.message}`), { httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw Object.assign(new Error('Invalid YAML: the policy must be a mapping (same shape as security.dataProtection)'), { httpStatus: 400, code: 'INVALID_SECURE_DATA_POLICY' });
        }
        return parsed;
    },

    /** @returns {string} Starter policy for "Load template". */
    templateYaml() {
        return yaml.dump(TEMPLATE, { lineWidth: 200, noRefs: true });
    },
};
