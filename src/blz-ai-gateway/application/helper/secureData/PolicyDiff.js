// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const SecurityPolicy = require('./SecurityPolicy.js');

const RANK = { patch: 0, minor: 1, major: 2 };
const stable = (v) => JSON.stringify(v ?? null);

/**
 * PolicyDiff — suggests the semantic-version bump for publishing `next` after
 * `previous`:
 *
 *   major — changes what the LLM or the client gets for data that was treated
 *           otherwise, or loosens protection (a rule removed, BLOCK → MASK,
 *           REPLACE → ANONYMIZE, a filter turned off, tokenFormat…).
 *   minor — adds protection without changing the existing one (a new rule,
 *           filter, language or custom pattern, MASK → BLOCK…).
 *   patch — everything else: thresholds, allowList, timeouts, URLs…
 *
 * Only a suggestion — the number is chosen by whoever publishes. Compares the
 * normalized policies (SecurityPolicy defaults applied), so an explicit value
 * equal to its default is not a change.
 */
module.exports = {

    /**
     * @param {object|null} previous - Raw policy of the version the draft was based on (null: first version).
     * @param {object} next          - Raw draft policy.
     * @returns {{ bump: 'major'|'minor'|'patch', reasons: string[] }}
     */
    suggestBump(previous, next) {
        if (!previous) return { bump: 'major', reasons: ['primera versión'] };
        const reasons = { major: [], minor: [], patch: [] };
        const add = (kind, reason) => reasons[kind].push(reason);

        const wasOn = previous.enabled !== false, isOn = next.enabled !== false;
        if (wasOn !== isOn) add(isOn ? 'minor' : 'major', isOn ? 'protección activada' : 'protección desactivada');

        const a = SecurityPolicy.from(previous), b = SecurityPolicy.from(next);

        if (a.mode !== b.mode) add(b.mode === 'enforce' ? 'minor' : 'major', `mode ${a.mode} → ${b.mode}`);
        if (a.failMode !== b.failMode) add(b.failMode === 'closed' ? 'minor' : 'major', `failMode ${a.failMode} → ${b.failMode}`);
        if (a.tokenFormat !== b.tokenFormat) add('major', 'tokenFormat cambiado');

        for (const direction of ['input', 'output']) {
            const before = new Map(a.rules[direction].map(r => [r.entity, r]));
            const after = new Map(b.rules[direction].map(r => [r.entity, r]));
            for (const [entity, r] of before) {
                const n = after.get(entity);
                if (!n) add('major', `regla ${direction} ${entity} eliminada`);
                else if (n.action !== r.action) {
                    const stricter = n.action === 'BLOCK' || r.action === 'ALLOW';
                    add(stricter ? 'minor' : 'major', `${direction} ${entity}: ${r.action} → ${n.action}`);
                } else if (n.threshold !== r.threshold) add('patch', `${direction} ${entity}: umbral ${r.threshold} → ${n.threshold}`);
            }
            for (const entity of after.keys()) if (!before.has(entity)) add('minor', `regla ${direction} ${entity} agregada`);
        }

        const fa = new Map(a.filters.map(f => [f.name, f])), fb = new Map(b.filters.map(f => [f.name, f]));
        for (const [name, f] of fa) {
            const g = fb.get(name);
            if (!g) { add(f.enabled !== false ? 'major' : 'patch', `filtro ${name} eliminado`); continue; }
            if ((f.enabled !== false) !== (g.enabled !== false)) add(g.enabled !== false ? 'minor' : 'major', `filtro ${name} ${g.enabled !== false ? 'activado' : 'desactivado'}`);
            if (f.required !== g.required) add(g.required ? 'minor' : 'major', `filtro ${name}: required ${f.required} → ${g.required}`);
            if (stable(f.customPatterns) !== stable(g.customPatterns)) {
                const before = new Set((f.customPatterns ?? []).map(stable));
                const removedOrChanged = [...before].some(p => !(g.customPatterns ?? []).map(stable).includes(p));
                add(removedOrChanged ? 'major' : 'minor', `filtro ${name}: customPatterns ${removedOrChanged ? 'modificados' : 'agregados'}`);
            }
            if (stable(f.languages) !== stable(g.languages) || stable(f.entities) !== stable(g.entities)) add('minor', `filtro ${name}: idiomas o entidades cambiados`);
            const { enabled: _e1, required: _r1, customPatterns: _c1, languages: _l1, entities: _n1, ...restA } = f;
            const { enabled: _e2, required: _r2, customPatterns: _c2, languages: _l2, entities: _n2, ...restB } = g;
            if (stable(restA) !== stable(restB)) add('patch', `filtro ${name}: ajustes`);
        }
        for (const [name, g] of fb) if (!fa.has(name) && g.enabled !== false) add('minor', `filtro ${name} agregado`);

        const langsA = new Set(a.languages.supported), langsB = new Set(b.languages.supported);
        if ([...langsA].some(l => !langsB.has(l))) add('major', 'idioma soportado eliminado');
        if ([...langsB].some(l => !langsA.has(l))) add('minor', 'idioma soportado agregado');
        if (a.languages.default !== b.languages.default || a.languages.strategy !== b.languages.strategy) add('minor', 'estrategia o idioma por defecto cambiados');

        const rolesA = new Set(a.inspect.roles), rolesB = new Set(b.inspect.roles);
        if ([...rolesA].some(r => !rolesB.has(r))) add('major', 'se dejó de revisar un rol de mensaje');
        if ([...rolesB].some(r => !rolesA.has(r))) add('minor', 'se revisa un rol de mensaje más');
        if (a.inspect.toolCallArguments !== b.inspect.toolCallArguments) add(b.inspect.toolCallArguments ? 'minor' : 'major', 'revisión de argumentos de tools cambiada');
        if (a.inspect.onUnsupportedContent !== b.inspect.onUnsupportedContent) add(b.inspect.onUnsupportedContent === 'block' ? 'minor' : 'major', `onUnsupportedContent → ${b.inspect.onUnsupportedContent}`);

        if (a.audit.enabled !== b.audit.enabled) add(b.audit.enabled ? 'minor' : 'major', `auditoría ${b.audit.enabled ? 'activada' : 'desactivada'}`);
        if (stable(a.replace) !== stable(b.replace) || stable(a.vault) !== stable(b.vault)) add('patch', 'ajustes de replace o vault');

        const bump = ['major', 'minor', 'patch'].find(k => reasons[k].length) ?? 'patch';
        return { bump, reasons: [...reasons.major, ...reasons.minor, ...reasons.patch] };
    },

    RANK,
};
