// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');

/**
 * Data residency — where a call's prompt may travel.
 *
 * The regions allowed for a caller come from their Tenant (`Tenant.residency.regions`)
 * or, for callers without one, from `security.residency.regions` (gateway default).
 * With regions in effect:
 *   - a model whose card declares `regions` is usable only if one of them is allowed
 *     (a model that declares none is decided by the key);
 *   - a provider key is usable only if its `region` is allowed — a key without a
 *     region is of unknown location, so it is NOT usable (fail closed).
 * Nothing usable → 409 RESIDENCY_UNSATISFIABLE. The gateway's own stores are not
 * partitioned by region (D14: one deployment per region for the data).
 */
const REGION = /^[a-z0-9][a-z0-9-]{0,31}$/;

function validateRegions(regions, field = 'regions') {
    if (!Array.isArray(regions)) throw new GatewayError(400, 'INVALID_RESIDENCY', `${field} must be an array of region names`);
    const out = [...new Set(regions.map(r => String(r).trim().toLowerCase()))];
    for (const r of out) if (!REGION.test(r)) throw new GatewayError(400, 'INVALID_RESIDENCY', `invalid region "${r}" (lowercase letters, digits and dashes, up to 32)`);
    return out;
}

function validateRegion(region) {
    if (region === null || region === undefined || region === '') return null;
    return validateRegions([region], 'region')[0];
}

function unsatisfiable(message, details) {
    return new GatewayError(409, 'RESIDENCY_UNSATISFIABLE', message, { details });
}

/** Whether a model (by its declared regions) may serve a caller limited to `allowed`. */
function modelAllowed(modelRegions, allowed) {
    return !modelRegions || modelRegions.some(r => allowed.includes(r));
}

/** The keys a caller limited to `allowed` may use (null = no residency: every key). */
function filterKeys(keys, allowed, adapterId) {
    if (!allowed) return keys;
    const usable = keys.filter(k => k.region && allowed.includes(k.region));
    if (keys.length && !usable.length) {
        throw unsatisfiable(`no API key of LLM "${adapterId}" is in an allowed region (${allowed.join(', ')})`, { adapterId, regions: allowed });
    }
    return usable;
}

module.exports = { validateRegions, validateRegion, unsatisfiable, modelAllowed, filterKeys };
