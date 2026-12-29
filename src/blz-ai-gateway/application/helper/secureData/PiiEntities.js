// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * PiiEntities — canonical catalog of sensitive-data types handled by Secure
 * Data. Every filter (regex, presidio, custom) reports detections using these
 * names; native names (e.g. Presidio's IBAN_CODE, US_SSN) are translated with
 * canonical().
 */

const ENTITIES = Object.freeze([
    'PERSON', 'LOCATION', 'NRP',
    'EMAIL_ADDRESS', 'PHONE_NUMBER', 'IP_ADDRESS',
    'CREDIT_CARD', 'IBAN', 'GOV_ID',
    'API_KEY', 'SECRET',
]);

// Only recognizable from context (NER) — a regex filter can never detect them.
const CONTEXT_ONLY = Object.freeze(['PERSON', 'LOCATION', 'NRP']);

// REPLACE makes no sense for these: inventing a realistic-looking secret adds nothing.
const NOT_REPLACEABLE = Object.freeze(['API_KEY', 'SECRET']);

// Presidio native entity_type → canonical name.
const ALIASES = Object.freeze({
    IBAN_CODE: 'IBAN',
    US_SSN: 'GOV_ID',
    US_PASSPORT: 'GOV_ID',
    US_DRIVER_LICENSE: 'GOV_ID',
    US_ITIN: 'GOV_ID',
    UK_NHS: 'GOV_ID',
    UK_NINO: 'GOV_ID',
    ES_NIF: 'GOV_ID',
    ES_NIE: 'GOV_ID',
    IT_FISCAL_CODE: 'GOV_ID',
    IT_PASSPORT: 'GOV_ID',
    IT_IDENTITY_CARD: 'GOV_ID',
    PL_PESEL: 'GOV_ID',
    SG_NRIC_FIN: 'GOV_ID',
    AU_TFN: 'GOV_ID',
    IN_PAN: 'GOV_ID',
    IN_AADHAAR: 'GOV_ID',
    IN_PASSPORT: 'GOV_ID',
});

module.exports = {
    ENTITIES,
    CONTEXT_ONLY,
    NOT_REPLACEABLE,

    /**
     * @param {string} name - Native or canonical entity name.
     * @returns {string|null} Canonical name, or null if unknown.
     */
    canonical(name) {
        if (!name) return null;
        if (ALIASES[name]) return ALIASES[name];
        return ENTITIES.includes(name) ? name : null;
    },
};
