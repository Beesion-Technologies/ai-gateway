// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const net = require('net');

/**
 * Check-digit validators (used by RegexPiiDetector to discard false positives)
 * and the matching check-digit calculators (used by BuiltinSurrogateGenerator
 * to produce fictitious values that are still well-formed).
 *
 * Every function takes the compact value (digits/letters only, no separators).
 */

const onlyDigits = (s) => String(s).replace(/\D/g, '');
const compact = (s) => String(s).replace(/[\s.\-/]/g, '').toUpperCase();
const allSame = (s) => /^(.)\1*$/.test(s);

// ── Luhn (credit cards) ───────────────────────────────────────────────────────
function luhnCheckDigit(payload) {
    let sum = 0;
    const digits = onlyDigits(payload).split('').reverse().map(Number);
    digits.forEach((d, i) => {
        let v = i % 2 === 0 ? d * 2 : d;
        if (v > 9) v -= 9;
        sum += v;
    });
    return String((10 - (sum % 10)) % 10);
}
function luhn(value) {
    const d = onlyDigits(value);
    if (d.length < 13 || d.length > 19 || allSame(d)) return false;
    return luhnCheckDigit(d.slice(0, -1)) === d.slice(-1);
}

// ── IBAN (ISO 13616, mod-97) ──────────────────────────────────────────────────
function mod97(numeric) {
    let rem = 0;
    for (const ch of numeric) rem = (rem * 10 + Number(ch)) % 97;
    return rem;
}
function ibanToNumeric(rearranged) {
    return rearranged.replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
}
function ibanCheckDigits(country, bban) {
    const rem = mod97(ibanToNumeric(`${bban}${country}00`));
    return String(98 - rem).padStart(2, '0');
}
function iban(value) {
    const v = compact(value);
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(v)) return false;
    return mod97(ibanToNumeric(v.slice(4) + v.slice(0, 4))) === 1;
}

// ── Argentina: CUIT / CUIL ────────────────────────────────────────────────────
const CUIT_PREFIXES = ['20', '23', '24', '27', '30', '33', '34'];
function cuitCheckDigit(first10) {
    const w = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
    const sum = onlyDigits(first10).split('').reduce((acc, d, i) => acc + Number(d) * w[i], 0);
    const r = 11 - (sum % 11);
    if (r === 11) return '0';
    if (r === 10) return null; // no valid check digit for this body
    return String(r);
}
function cuitCuil(value) {
    const d = onlyDigits(value);
    if (d.length !== 11 || !CUIT_PREFIXES.includes(d.slice(0, 2))) return false;
    return cuitCheckDigit(d.slice(0, 10)) === d[10];
}

// ── Brazil: CPF / CNPJ ────────────────────────────────────────────────────────
function cpfCheckDigits(first9) {
    const d = onlyDigits(first9).split('').map(Number);
    const dv = (len) => {
        const sum = d.slice(0, len).reduce((acc, n, i) => acc + n * (len + 1 - i), 0);
        const r = (sum * 10) % 11;
        return r === 10 ? 0 : r;
    };
    const d1 = dv(9);
    d.push(d1);
    const d2 = dv(10);
    return `${d1}${d2}`;
}
function cpf(value) {
    const d = onlyDigits(value);
    if (d.length !== 11 || allSame(d)) return false;
    return cpfCheckDigits(d.slice(0, 9)) === d.slice(9);
}
function cnpjCheckDigits(first12) {
    const d = onlyDigits(first12).split('').map(Number);
    const dv = (weights) => {
        const sum = weights.reduce((acc, w, i) => acc + d[i] * w, 0);
        const r = sum % 11;
        return r < 2 ? 0 : 11 - r;
    };
    const d1 = dv([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    d.push(d1);
    const d2 = dv([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    return `${d1}${d2}`;
}
function cnpj(value) {
    const d = onlyDigits(value);
    if (d.length !== 14 || allSame(d)) return false;
    return cnpjCheckDigits(d.slice(0, 12)) === d.slice(12);
}

// ── Portugal: NIF ─────────────────────────────────────────────────────────────
function nifPtCheckDigit(first8) {
    const sum = onlyDigits(first8).split('').reduce((acc, n, i) => acc + Number(n) * (9 - i), 0);
    const r = 11 - (sum % 11);
    return String(r >= 10 ? 0 : r);
}
function nifPt(value) {
    const d = onlyDigits(value);
    if (d.length !== 9 || !/^[1235689]/.test(d)) return false;
    return nifPtCheckDigit(d.slice(0, 8)) === d[8];
}

// ── Spain: DNI / NIE ──────────────────────────────────────────────────────────
const DNI_LETTERS = 'TRWAGMYFPDXBNJZSQVHLCKE';
function dniLetter(number) {
    return DNI_LETTERS[Number(number) % 23];
}
function dniEs(value) {
    const v = compact(value);
    const m = v.match(/^(\d{8})([A-Z])$/);
    return Boolean(m) && dniLetter(m[1]) === m[2];
}
function nieEs(value) {
    const v = compact(value);
    const m = v.match(/^([XYZ])(\d{7})([A-Z])$/);
    if (!m) return false;
    return dniLetter(`${'XYZ'.indexOf(m[1])}${m[2]}`) === m[3];
}

// ── United States: SSN (format/allocation rules only — no check digit) ───────
function ssnUs(value) {
    const d = onlyDigits(value);
    if (d.length !== 9) return false;
    const area = d.slice(0, 3), group = d.slice(3, 5), serial = d.slice(5);
    return area !== '000' && area !== '666' && area[0] !== '9' && group !== '00' && serial !== '0000';
}

// ── IP ────────────────────────────────────────────────────────────────────────
const ipv4 = (value) => net.isIPv4(value);
const ipv6 = (value) => net.isIPv6(value);

module.exports = {
    onlyDigits, compact,
    luhn, luhnCheckDigit,
    iban, ibanCheckDigits,
    cuitCuil, cuitCheckDigit, CUIT_PREFIXES,
    cpf, cpfCheckDigits,
    cnpj, cnpjCheckDigits,
    nifPt, nifPtCheckDigit,
    dniEs, nieEs, dniLetter,
    ssnUs,
    ipv4, ipv6,
};
