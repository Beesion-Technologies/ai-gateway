// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ISurrogateGenerator — port for the REPLACE action: produces a realistic,
 * fictitious value of the same type and format as a real one.
 */
module.exports = class ISurrogateGenerator {

    /** @param {string} entity @returns {boolean} */
    supports(entity) { throw new Error('not implemented'); }

    /**
     * @param {string} entity
     * @param {string} original - Real value being replaced.
     * @param {object} ctx
     * @param {string} [ctx.scopeId] - Task/call scope — same inputs ⇒ same output.
     * @param {number} [ctx.attempt=0] - Retry counter when a candidate collided.
     * @param {string} [ctx.locale]   - Dictionary locale, e.g. 'pt-BR'.
     * @param {Array<{ real, substitute }>} [ctx.persons] - PERSON surrogates already in the scope.
     * @returns {string}
     */
    generate(entity, original, ctx) { throw new Error('not implemented'); }
};
