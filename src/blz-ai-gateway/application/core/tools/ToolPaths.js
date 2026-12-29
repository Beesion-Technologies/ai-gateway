// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Paths over the data a tool policy sees — { args, context, results, call, today, now }:
 *   `context.customer.id`, `results.debts__list.items[0].id`, `results.x.options[].id` ([] = every
 *   element, a list).
 */
const WHOLE = /^\{\{\s*([A-Za-z0-9_.[\]-]+)\s*\}\}$/;

function getPath(source, path) {
    const segments = String(path).split('.').filter(Boolean);
    let values = [source];
    let flattened = false;
    for (const segment of segments) {
        const m = /^([^[\]]*)((?:\[\d*\])*)$/.exec(segment);
        if (!m) return undefined;
        const [, key, indexes] = m;
        const next = [];
        for (const value of values) {
            let current = key ? (value === null || value === undefined ? undefined : value[key]) : value;
            let group = [current];
            for (const part of indexes ? indexes.match(/\[\d*\]/g) : []) {
                const index = part.slice(1, -1);
                if (index === '') flattened = true;
                const expanded = [];
                for (const item of group) {
                    if (!Array.isArray(item)) continue;
                    if (index === '') expanded.push(...item); else expanded.push(item[Number(index)]);
                }
                group = expanded;
            }
            next.push(...group);
        }
        values = next;
    }
    return flattened ? values.filter(v => v !== undefined) : values[0];
}

function isEmpty(v) {
    return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}

/** Text template over the data; `{{path}}` alone keeps the value's type. */
function renderString(template, data) {
    const whole = WHOLE.exec(template);
    if (whole) return getPath(data, whole[1]);
    return require('handlebars').compile(template, { noEscape: true })(data).trim();
}

/**
 *   "text {{path}}" · "{{path}}" (typed) · { byArg: 'channel', whatsapp: …, email: … }
 *   { value, when: { arg, in: [...] } } · anything else copied, strings rendered.
 */
function renderValue(spec, data) {
    if (typeof spec === 'string') return renderString(spec, data);
    if (Array.isArray(spec)) return spec.map(i => renderValue(i, data)).filter(i => i !== undefined);
    if (spec && typeof spec === 'object') {
        if (typeof spec.byArg === 'string') {
            const chosen = spec[String(data.args?.[spec.byArg])];
            return chosen === undefined ? undefined : renderValue(chosen, data);
        }
        if ('value' in spec && spec.when && typeof spec.when === 'object') {
            const { arg, in: allowed } = spec.when;
            if (!Array.isArray(allowed) || !allowed.map(String).includes(String(data.args?.[arg]))) return undefined;
            return renderValue(spec.value, data);
        }
        const out = {};
        for (const [k, child] of Object.entries(spec)) {
            const v = renderValue(child, data);
            if (!isEmpty(v)) out[k] = v;
        }
        return out;
    }
    return spec;
}

function renderArguments(specs, data) {
    const out = {};
    for (const [k, spec] of Object.entries(specs ?? {})) {
        const v = renderValue(spec, data);
        if (!isEmpty(v)) out[k] = v;
    }
    return out;
}

/** Today + offsetDays as YYYY-MM-DD in `timeZone` (default: the process's). */
function isoDay(offsetDays = 0, now = new Date(), timeZone = undefined) {
    const day = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', ...(timeZone ? { timeZone } : {}) }).format(now);
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + Number(offsetDays || 0));
    return d.toISOString().slice(0, 10);
}

module.exports = { getPath, isEmpty, renderValue, renderArguments, isoDay };
