// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');

/**
 * SeededRandom — deterministic PRNG keyed by HMAC-SHA256(secret, seed).
 *
 * Same (secret, seed) ⇒ same sequence: a surrogate is stable across turns and
 * across gateway replicas, yet not guessable without the secret.
 */
module.exports = class SeededRandom {

    /**
     * @param {string} secret
     * @param {string} seed
     */
    constructor(secret, seed) {
        this._secret = secret;
        this._seed = seed;
        this._counter = 0;
        this._buffer = Buffer.alloc(0);
    }

    /** @param {number} max @returns {number} Integer in [0, max). */
    int(max) {
        if (max <= 1) return 0;
        if (this._buffer.length < 4) this._refill();
        const n = this._buffer.readUInt32BE(0);
        this._buffer = this._buffer.subarray(4);
        return n % max;
    }

    /** @param {Array} list @returns {*} */
    pick(list) {
        return list[this.int(list.length)];
    }

    /** @returns {string} One decimal digit. */
    digit() {
        return String(this.int(10));
    }

    /** @returns {string} One uppercase letter. */
    letter() {
        return String.fromCharCode(65 + this.int(26));
    }

    _refill() {
        const block = crypto.createHmac('sha256', this._secret).update(`${this._seed}#${this._counter++}`).digest();
        this._buffer = Buffer.concat([this._buffer, block]);
    }
};
