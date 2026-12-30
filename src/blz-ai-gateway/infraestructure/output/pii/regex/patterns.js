// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const v = require('../validators.js');

/**
 * Built-in patterns of the `regex` filter.
 *
 * Each entry: { entity, regex, score, validate?, group? }
 *   - regex    must carry the `g` flag (and `d` when `group` is used).
 *   - validate receives the matched text; a failing match is DISCARDED (not
 *              downgraded) — check digits are what keep false positives low.
 *   - group    capture group whose span is reported (context-anchored
 *              patterns like "DNI 12.345.678" report only the number).
 *
 * Scores are fixed per pattern: ~1.0 when a check digit or an unambiguous
 * format backs the match, lower for formats that also match ordinary numbers.
 */
// A repeated class at the start of a pattern needs the lookbehind: without it a long run of those characters is
// tried again from each one, and one message can block the process for minutes.
module.exports = [
    // ── Secrets ───────────────────────────────────────────────────────────────
    { entity: 'SECRET', score: 1.0, regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|[\s\S]*$)/g },
    { entity: 'SECRET', score: 0.9, regex: /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^:\s/@]+:([^@\s/]+)@/gid, group: 1 },
    { entity: 'SECRET', score: 0.8, regex: /\b(?:password|passwd|pwd|contraseña|senha)\s*[=:]\s*([^\s;,'"]+)/gid, group: 1 },

    // ── API keys ──────────────────────────────────────────────────────────────
    { entity: 'API_KEY', score: 0.95, regex: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
    { entity: 'API_KEY', score: 0.95, regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
    { entity: 'API_KEY', score: 0.95, regex: /\bAKIA[0-9A-Z]{16}\b/g },
    { entity: 'API_KEY', score: 0.95, regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
    { entity: 'API_KEY', score: 0.95, regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
    { entity: 'API_KEY', score: 0.95, regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
    { entity: 'API_KEY', score: 0.9,  regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },

    // ── Email ─────────────────────────────────────────────────────────────────
    { entity: 'EMAIL_ADDRESS', score: 1.0, regex: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g },

    // ── Financial ─────────────────────────────────────────────────────────────
    { entity: 'CREDIT_CARD', score: 0.95, regex: /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g, validate: v.luhn },
    { entity: 'IBAN', score: 0.95, regex: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g, validate: v.iban },

    // ── IP ────────────────────────────────────────────────────────────────────
    // A trailing "." is allowed when it ends a sentence ("…la IP 10.0.0.1."), not when it continues a number (versions).
    { entity: 'IP_ADDRESS', score: 0.9, regex: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g, validate: v.ipv4 },
    { entity: 'IP_ADDRESS', score: 0.9, regex: /(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])/g, validate: (m) => v.ipv6(m) && /[0-9A-Fa-f]/.test(m) },

    // ── Government IDs ────────────────────────────────────────────────────────
    // AR — CUIT/CUIL (check digit)
    { entity: 'GOV_ID', score: 0.95, regex: /(?<!\d)(?:20|23|24|27|30|33|34)-?\d{8}-?\d(?!\d)/g, validate: v.cuitCuil },
    // AR — DNI (no check digit: only when introduced by "DNI")
    { entity: 'GOV_ID', score: 0.85, regex: /\bDNI\b[\s:#°º.nro]*(\d{1,2}\.?\d{3}\.?\d{3})(?!\d)/gid, group: 1 },
    // ES — DNI / NIE (check letter)
    { entity: 'GOV_ID', score: 0.95, regex: /(?<![\dA-Z])\d{8}-?[A-Z](?![A-Z\d])/g, validate: v.dniEs },
    { entity: 'GOV_ID', score: 0.95, regex: /(?<![\dA-Z])[XYZ]-?\d{7}-?[A-Z](?![A-Z\d])/g, validate: v.nieEs },
    // BR — CPF / CNPJ (check digits)
    { entity: 'GOV_ID', score: 0.95, regex: /(?<!\d)\d{3}\.?\d{3}\.?\d{3}-?\d{2}(?!\d)/g, validate: v.cpf },
    { entity: 'GOV_ID', score: 0.95, regex: /(?<!\d)\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}(?!\d)/g, validate: v.cnpj },
    // PT — NIF (check digit; only when introduced by NIF/contribuinte — 9 bare digits are too common)
    { entity: 'GOV_ID', score: 0.9, regex: /\b(?:NIF|contribuinte)\b[\s:#°º.nº]*(\d{9})(?!\d)/gid, group: 1, validate: v.nifPt },
    // US — SSN (dashed format)
    { entity: 'GOV_ID', score: 0.85, regex: /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/g, validate: v.ssnUs },
    // Passports (any country — only when introduced by the word; the ID needs a digit so "passport number" isn't one)
    { entity: 'GOV_ID', score: 0.8, regex: /\b(?:passport|pasaporte|passaporte)\b(?:\s*(?:number|no|nro|n[°º]|n[uú]mero))?[\s:#°º.]*((?=[A-Z]*\d)[A-Z0-9]{6,9})\b/gid, group: 1 },

    // ── Phone ─────────────────────────────────────────────────────────────────
    // International: +54 9 11 4567-8901, +55 (11) 98765-4321, +351 912 345 678, +1 (555) 123-4567
    { entity: 'PHONE_NUMBER', score: 0.85, regex: /(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,5}\)?){2,5}(?![\w])/g, validate: (m) => v.onlyDigits(m).length >= 8 && v.onlyDigits(m).length <= 15 },
    // Local: 11 4567-8901, (011) 4567-8901, (11) 98765-4321, 912 345 678, (555) 123-4567
    { entity: 'PHONE_NUMBER', score: 0.75, regex: /(?<![\w+-])\(?\d{2,4}\)?[\s.-]?\d{3,5}[\s.-]\d{3,4}(?![\w-])/g, validate: (m) => v.onlyDigits(m).length >= 8 && v.onlyDigits(m).length <= 12 },
];
