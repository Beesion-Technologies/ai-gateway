// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const RANK = { patch: 0, minor: 1, major: 2 };
const stable = (v) => {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    return JSON.stringify(v ?? null);
};
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** The entry without its texts: descriptions anywhere, and what each errorMapping says. */
function withoutTexts(value, key = null) {
    if (Array.isArray(value)) return value.map(v => withoutTexts(v));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (k === 'description') continue;
        // errorMapping: which statuses are mapped is the contract; the message / hint is text.
        out[k] = key === null && k === 'errorMapping' && v && typeof v === 'object'
            ? Object.fromEntries(Object.keys(v).map(s => [s, true]))
            : withoutTexts(v, k);
    }
    return out;
}

/**
 * The entry with its additions taken out, relative to `previous`: optional arguments that only
 * exist for the LLM (`inputSchema.add` without `required`) and errorMapping statuses that were
 * not mapped before. Equal to `previous` after this → the change only added things.
 */
function withoutAdditions(next, previous) {
    const out = clone(next);
    const added = out.inputSchema?.add;
    if (added) {
        for (const [name, def] of Object.entries(added)) {
            if (!previous.inputSchema?.add?.[name] && !def?.required) delete added[name];
        }
        if (!Object.keys(added).length && !previous.inputSchema?.add) delete out.inputSchema.add;
        if (out.inputSchema && !Object.keys(out.inputSchema).length && !previous.inputSchema) delete out.inputSchema;
    }
    const errors = out.errorMapping;
    if (errors) {
        for (const status of Object.keys(errors)) {
            if (!previous.errorMapping?.[status]) delete errors[status];
        }
        if (!Object.keys(errors).length && !previous.errorMapping) delete out.errorMapping;
    }
    return out;
}

/**
 * ToolTransformationDiff — suggests the semantic-version bump for publishing `next` after
 * `previous`:
 *
 *   major — what the LLM sees or the client gets stops being compatible: a tool no longer
 *           transformed, renamed, hidden, an argument renamed / removed / made required, a
 *           different request or response mapping, another output schema…
 *   minor — adds without breaking: a newly transformed tool, an optional argument for the LLM,
 *           a newly mapped error status.
 *   patch — texts only: descriptions, the message / hint of a mapped error.
 *
 * Only a suggestion — the number is chosen by whoever publishes.
 */
module.exports = {

    /**
     * @param {object|null} previous - Document of the version the draft was based on (null: first version).
     * @param {object} next          - Draft document.
     * @returns {{ bump: 'major'|'minor'|'patch', reasons: string[] }}
     */
    suggestBump(previous, next) {
        if (!previous) return { bump: 'major', reasons: ['primera versión'] };
        const reasons = { major: [], minor: [], patch: [] };
        const before = previous.tools ?? {};
        const after = next?.tools ?? {};

        for (const name of Object.keys(before)) {
            if (!(name in after)) reasons.major.push(`${name}: ya no se transforma`);
        }
        for (const [name, entry] of Object.entries(after)) {
            const old = before[name];
            if (!old) { reasons.minor.push(`${name}: se transforma`); continue; }
            if (stable(old) === stable(entry)) continue;
            const a = withoutTexts(old), b = withoutTexts(entry);
            if (stable(a) === stable(b)) { reasons.patch.push(`${name}: textos`); continue; }
            if (stable(a) === stable(withoutAdditions(b, a))) { reasons.minor.push(`${name}: agrega argumentos opcionales o errores mapeados`); continue; }
            reasons.major.push(`${name}: ${this._what(a, b)}`);
        }

        const bump = ['major', 'minor', 'patch'].find(k => reasons[k].length) ?? 'patch';
        const all = [...reasons.major, ...reasons.minor, ...reasons.patch];
        return { bump, reasons: all.length ? all : ['sin cambios'] };
    },

    /** Which part of a tool's transformation changed incompatibly (for the reasons list). */
    _what(a, b) {
        const parts = [];
        for (const key of ['rename', 'hidden', 'inputSchema', 'requestMapping', 'responseMapping', 'outputSchema', 'errorMapping']) {
            if (stable(a[key]) !== stable(b[key])) parts.push(key);
        }
        return `cambia ${parts.join(', ')}`;
    },

    RANK,
};
