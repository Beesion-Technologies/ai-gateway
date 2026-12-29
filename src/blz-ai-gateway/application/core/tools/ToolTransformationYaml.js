// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const yaml = require('js-yaml');

function invalid(message) {
    return Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION' });
}

/**
 * ToolTransformationYaml — a tool transformation document as YAML text, for editors (the
 * management UI shows and saves it as YAML, the same syntax as blz-mcp-restserver's
 * transformConfig).
 */
module.exports = {
    /** @param {object|null} document @returns {string} */
    stringify(document) {
        return document ? yaml.dump(document, { lineWidth: 200, noRefs: true }) : '';
    },

    /**
     * @param {string} text
     * @returns {object}
     * @throws 400 INVALID_TOOL_TRANSFORMATION on a YAML syntax error or a non-mapping document.
     */
    parse(text) {
        let parsed;
        try {
            parsed = yaml.load(text ?? '');
        } catch (err) {
            throw invalid(`Invalid YAML: ${err.message}`);
        }
        if (parsed === undefined || parsed === null) return { tools: {} };
        if (typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw invalid('Invalid YAML: the document must be a mapping with `tools`');
        }
        return parsed;
    },

    /**
     * A test case's inputs and expectations (`args`, `result`, `error`, `expect`) as YAML text.
     * @returns {object} Empty for empty text.
     * @throws 400 INVALID_TOOL_TRANSFORMATION on a syntax error, a non-mapping or another key.
     */
    parseCase(text) {
        let parsed;
        try {
            parsed = yaml.load(text ?? '');
        } catch (err) {
            throw invalid(`Invalid YAML: ${err.message}`);
        }
        if (parsed === undefined || parsed === null) return {};
        if (typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('Invalid YAML: the case must be a mapping (args, result, error, expect)');
        const extra = Object.keys(parsed).filter(k => !['args', 'result', 'error', 'expect'].includes(k));
        if (extra.length) throw invalid(`The case YAML only takes args, result, error and expect (found ${extra.join(', ')})`);
        return parsed;
    },

    /** Starting point of a configuration's first draft. */
    template() {
        return { tools: {} };
    },
};
