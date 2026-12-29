// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const DATA_URI = /data:([\w.+-]+\/[\w.+-]+)?(?:;[\w=.+-]+)*;base64,([A-Za-z0-9+/=\r\n]+)/g;

/**
 * DataUriRedactor — replaces base64 data URIs (images, audio, documents attached to a call) with
 * `[data omitted: <type>, ~<n> bytes]` in text that is recorded (usage `content`, span
 * gen_ai.prompt/completion): one image fills any length cap and hides the conversation, and its
 * bytes have no diagnostic value there. Only for what is recorded — never for what is sent.
 */
module.exports = {
    /** @param {string} text @returns {string} */
    redact(text) {
        if (typeof text !== 'string' || !text.includes('base64,')) return text;
        return text.replace(DATA_URI, (_m, type, data) => `[data omitted: ${type || 'unknown'}, ~${Math.floor(data.replace(/\s/g, '').length * 3 / 4)} bytes]`);
    },
};
