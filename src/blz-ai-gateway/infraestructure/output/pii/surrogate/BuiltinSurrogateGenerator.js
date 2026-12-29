// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const ISurrogateGenerator = require('../../../../application/ports/security/ISurrogateGenerator.js');
const SeededRandom = require('./SeededRandom.js');
const v = require('../validators.js');

const DICTIONARIES = {
    'es-AR': require('./dictionaries/es-AR.json'),
    'pt-BR': require('./dictionaries/pt-BR.json'),
    'en-US': require('./dictionaries/en-US.json'),
};

const SUPPORTED = ['PERSON', 'EMAIL_ADDRESS', 'PHONE_NUMBER', 'IP_ADDRESS', 'CREDIT_CARD', 'IBAN', 'GOV_ID'];
const EMAIL_DOMAINS = ['example.com', 'example.org', 'example.net']; // RFC 2606 — reserved, owned by nobody
const TEST_NETS = ['192.0.2', '198.51.100', '203.0.113'];            // RFC 5737 — documentation ranges

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/**
 * Re-applies the shape of `original` (its separators and spacing) to a
 * compact alphanumeric value of the same alphanumeric length.
 * e.g. fillShape('20-12345678-6', '27987654321') → '27-98765432-1'
 */
function fillShape(original, compactValue) {
    let i = 0;
    return original.replace(/[A-Za-z0-9]/g, () => compactValue[i++] ?? '');
}

/**
 * BuiltinSurrogateGenerator — default ISurrogateGenerator for the REPLACE action.
 *
 * Produces a fictitious value of the same type and format as the original,
 * from reserved ranges whenever one exists (example.com emails, RFC 5737 IPs),
 * with valid check digits (Luhn, mod-97, CUIT, CPF, CNPJ, NIF, DNI letter) so
 * the LLM treats it like any real value. Deterministic per
 * (secret, scopeId, entity, original, attempt) via SeededRandom.
 */
module.exports = class BuiltinSurrogateGenerator extends ISurrogateGenerator {

    /**
     * @param {object} opts
     * @param {string} opts.secret - security.apiKeyEncryptionSecret (seeds the PRNG).
     * @param {string} [opts.defaultLocale='es-AR']
     */
    constructor({ secret, defaultLocale = 'es-AR' } = {}) {
        super();
        if (!secret) throw new Error('[BuiltinSurrogateGenerator] secret is required');
        this._secret = secret;
        this._defaultLocale = defaultLocale;
    }

    supports(entity) {
        return SUPPORTED.includes(entity);
    }

    generate(entity, original, { scopeId = '', attempt = 0, locale, persons = [] } = {}) {
        const rnd = new SeededRandom(this._secret, `${scopeId}|${entity}|${original}|${attempt}`);
        const dict = DICTIONARIES[locale] ?? DICTIONARIES[this._defaultLocale] ?? DICTIONARIES['es-AR'];
        switch (entity) {
            case 'PERSON':        return this._person(original, rnd, dict);
            case 'EMAIL_ADDRESS': return this._email(original, rnd, dict, persons, attempt);
            case 'PHONE_NUMBER':  return this._phone(original, rnd);
            case 'IP_ADDRESS':    return this._ip(original, rnd);
            case 'CREDIT_CARD':   return this._creditCard(original, rnd);
            case 'IBAN':          return this._iban(original, rnd);
            case 'GOV_ID':        return this._govId(original, rnd);
            default: throw new Error(`[BuiltinSurrogateGenerator] unsupported entity "${entity}"`);
        }
    }

    _person(original, rnd, dict) {
        const words = original.trim().split(/\s+/);
        const avoid = new Set(words.map(fold));
        const pickNot = (list) => {
            const options = list.filter(n => !avoid.has(fold(n)));
            const choice = rnd.pick(options.length ? options : list);
            avoid.add(fold(choice));
            return choice;
        };
        const out = words.map((w, i) => pickNot(i === 0 || words.length === 1 ? dict.firstNames : dict.lastNames));
        const upper = original === original.toUpperCase() && /\p{L}/u.test(original);
        return upper ? out.join(' ').toUpperCase() : out.join(' ');
    }

    _email(original, rnd, dict, persons, attempt) {
        const local = fold(original.split('@')[0]);
        // Coherence: if the local part names a person already replaced in this
        // scope ("juan.perez@…" ↔ "Juan Pérez"), build the email from that
        // person's surrogate.
        const person = persons.find(p => fold(p.real).split(/\s+/).some(part => part.length > 2 && local.includes(part)));
        const name = person
            ? fold(person.substitute).split(/\s+/)
            : [fold(rnd.pick(dict.firstNames)), fold(rnd.pick(dict.lastNames))];
        const suffix = attempt > 0 ? String(attempt + rnd.int(90)) : '';
        return `${name.join('.')}${suffix}@${rnd.pick(EMAIL_DOMAINS)}`;
    }

    _phone(original, rnd) {
        // Keep "+<country code>" and the next (area) group; randomize the rest.
        const digits = v.onlyDigits(original);
        const groups = original.match(/\d+/g) ?? [];
        let keep = 0;
        if (original.trim().startsWith('+')) keep = (groups[0]?.length ?? 0) + (groups[1]?.length ?? 0);
        else keep = Math.min(groups[0]?.length ?? 0, 4);
        if (keep >= digits.length) keep = Math.max(0, digits.length - 4);
        let fresh = digits.slice(0, keep);
        for (let i = keep; i < digits.length; i++) fresh += rnd.digit();
        return fillShape(original, fresh);
    }

    _ip(original, rnd) {
        if (v.ipv6(original)) {
            const groups = Array.from({ length: 4 }, () => rnd.int(0xffff).toString(16));
            return `2001:db8::${groups.join(':')}`;
        }
        return `${rnd.pick(TEST_NETS)}.${1 + rnd.int(254)}`;
    }

    _creditCard(original, rnd) {
        const length = v.onlyDigits(original).length;
        let body = '400000'; // test-card prefix
        while (body.length < length - 1) body += rnd.digit();
        return fillShape(original, body + v.luhnCheckDigit(body));
    }

    _iban(original, rnd) {
        const c = v.compact(original);
        const country = c.slice(0, 2);
        const bban = c.slice(4).replace(/[0-9]/g, () => rnd.digit()).replace(/[A-Z]/g, () => rnd.letter());
        return fillShape(original, `${country}${v.ibanCheckDigits(country, bban)}${bban}`);
    }

    _govId(original, rnd) {
        const digits = (n) => Array.from({ length: n }, () => rnd.digit()).join('');
        const c = v.compact(original);

        if (v.cuitCuil(original)) {
            for (;;) {
                const body = c.slice(0, 2) + digits(8);
                const dv = v.cuitCheckDigit(body);
                if (dv !== null) return fillShape(original, body + dv);
            }
        }
        if (v.cpf(original)) {
            const body = digits(9);
            return fillShape(original, body + v.cpfCheckDigits(body));
        }
        if (v.cnpj(original)) {
            const body = digits(8) + '0001';
            return fillShape(original, body + v.cnpjCheckDigits(body));
        }
        if (v.nifPt(original)) {
            const body = c[0] + digits(7);
            return fillShape(original, body + v.nifPtCheckDigit(body));
        }
        if (v.dniEs(original)) {
            const body = digits(8);
            return fillShape(original, body + v.dniLetter(body));
        }
        if (v.nieEs(original)) {
            const prefix = c[0], body = digits(7);
            return fillShape(original, prefix + body + v.dniLetter(`${'XYZ'.indexOf(prefix)}${body}`));
        }
        if (v.ssnUs(original)) {
            const area = String(1 + rnd.int(665)).padStart(3, '0').replace(/^666$/, '667');
            const group = String(1 + rnd.int(99)).padStart(2, '0');
            const serial = String(1 + rnd.int(9999)).padStart(4, '0');
            return fillShape(original, area + group + serial);
        }
        // Unknown format (e.g. AR DNI, passport): same shape, random characters.
        return original.replace(/[0-9]/g, () => rnd.digit()).replace(/[A-Z]/g, () => rnd.letter()).replace(/[a-z]/g, () => rnd.letter().toLowerCase());
    }
};
