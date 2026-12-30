// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const GatewayError = require('../../helper/GatewayError.js');
const { getPath, isEmpty, renderArguments, isoDay } = require('./ToolPaths.js');
const { evaluateGuards, validateGuards } = require('./ToolGuards.js');
const log = require('../../helper/Log.js').get('ToolPolicies');

/**
 * ToolPolicyEngine — business rules of MCP tools that the gateway enforces whatever the model (or
 * the client) sends, the same for text, agents and voice. They cover
 * guards, inject, requires, idempotency, UNKNOWN on timeout.
 *
 *   toolPolicies:
 *     scopeTtlSeconds: 7200        # how long the state of a scope (call, task, conversation) is kept
 *     maxCallsPerScope: 12
 *     timeZone: America/Lima       # for `today` in guards
 *     rules:
 *       - tools: ['payments__create_promise']        # `*` wildcards; first matching rule wins
 *         sideEffect: write                          # write | read (default read)
 *         idempotency: args                          # args (same tool + same args = done once; default
 *                                                    # for write) | once (the tool once per scope) | none
 *         maxCalls: 2                                # per scope
 *         timeoutMs: 8000                            # a write that times out → UNKNOWN (504), never "failed"
 *         requires: { context: true, tools: ['debts__get_debt'] }   # customer data present / tools that succeeded first
 *         inject: { debtorId: '{{context.debtorId}}' }  # arguments the call decides, never the model (they override it)
 *         guards:
 *           - { arg: amount, lte: { path: 'results.debts__get_debt.balance' }, message: 'The amount cannot exceed the debt.' }
 *           - { arg: date, lte: { today: 10 }, message: 'The date must be within 10 days.' }
 *         result: { pick: ['id', 'firstInstallment.dueDate'], maxChars: 4000 }   # what the model gets
 *
 * Scope: `metadata.toolScope.id` (a realtime call, set by the gateway), else the agent task
 * (`metadata.taskId`), else none (each call alone: no memory, `requires.tools` can't be met).
 * Data seen by inject/guards: { args, context (metadata.toolScope.context, alias businessData),
 * results (full results of the tools that succeeded in the scope), call: { scopeId }, today, now }.
 *
 * Outcomes: REJECTED → 422 TOOL_POLICY_REJECTED (`details.reasons`, nothing was done); a repeated
 * call → the first result again, with `_meta.gateway.status: ALREADY_DONE` (or 409 when the same
 * once-tool comes with other args); over maxCalls → 429 TOOL_CALLS_EXHAUSTED; a write that timed out →
 * 504 TOOL_RESULT_UNKNOWN. Calls of one scope run one at a time, in order.
 */
const MAX_REFUSALS = 8;

function invalid(msg) { return new Error(`[toolPolicies] ${msg}`); }

function matcher(patterns) {
    const rx = patterns.map(p => new RegExp(`^${p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
    return (name) => rx.some(r => r.test(name));
}

function stable(v) {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    return JSON.stringify(v);
}

/** The value of an MCP result: structuredContent, else the JSON of its first text block, else the text. */
function valueOf(result) {
    if (result?.structuredContent !== undefined) return result.structuredContent;
    const text = Array.isArray(result?.content) ? result.content.find(c => c?.type === 'text')?.text : (typeof result?.content === 'string' ? result.content : null);
    if (typeof text !== 'string') return result?.content ?? null;
    try { return JSON.parse(text); } catch { return text; }
}

function pick(source, paths) {
    const out = {};
    for (const p of paths) {
        const v = getPath(source, p);
        if (v === undefined) continue;
        const keys = p.split('.');
        let cur = out;
        keys.forEach((k, i) => { if (i === keys.length - 1) cur[k] = v; else { cur[k] = cur[k] && typeof cur[k] === 'object' ? cur[k] : {}; cur = cur[k]; } });
    }
    return out;
}

class ToolPolicyEngine {

    static normalize(raw = {}) {
        const cfg = raw ?? {};
        const rules = (cfg.rules ?? []).map((r, i) => {
            const where = `rules[${i}]`;
            const tools = [].concat(r?.tools ?? []);
            if (!tools.length || tools.some(t => typeof t !== 'string' || !t)) throw invalid(`${where}.tools must be a non-empty list of names`);
            const sideEffect = r.sideEffect ?? 'read';
            if (!['read', 'write'].includes(sideEffect)) throw invalid(`${where}.sideEffect must be read or write`);
            const idempotency = r.idempotency ?? (sideEffect === 'write' ? 'args' : 'none');
            if (!['args', 'once', 'none'].includes(idempotency)) throw invalid(`${where}.idempotency must be args, once or none`);
            if (r.maxCalls !== undefined && !(Number.isInteger(r.maxCalls) && r.maxCalls > 0)) throw invalid(`${where}.maxCalls must be a positive integer`);
            if (r.timeoutMs !== undefined && !(Number.isInteger(r.timeoutMs) && r.timeoutMs > 0)) throw invalid(`${where}.timeoutMs must be a positive integer`);
            if (r.inject !== undefined && (typeof r.inject !== 'object' || Array.isArray(r.inject))) throw invalid(`${where}.inject must be an object`);
            try { validateGuards(r.guards, `toolPolicies.${where}`); } catch (err) { throw invalid(err.message); }
            return {
                tools, matches: matcher(tools), sideEffect, idempotency,
                maxCalls: r.maxCalls ?? null, timeoutMs: r.timeoutMs ?? null,
                requires: { context: r.requires?.context === true, tools: [].concat(r.requires?.tools ?? []) },
                inject: r.inject ?? {}, guards: r.guards ?? [],
                result: { pick: Array.isArray(r.result?.pick) ? r.result.pick : null, maxChars: r.result?.maxChars ?? 4000 },
            };
        });
        return {
            rules,
            scopeTtlSeconds: cfg.scopeTtlSeconds ?? 7200,
            maxCallsPerScope: cfg.maxCallsPerScope ?? 12,
            timeZone: cfg.timeZone ?? undefined,
        };
    }

    constructor(config = {}, { now = () => new Date(), telemetry = null } = {}) {
        this._now = now;
        this._telemetry = telemetry;
        this._scopes = new Map();
        this.setConfig(config);
    }

    setConfig(config) {
        this._cfg = ToolPolicyEngine.normalize(config);
    }

    get size() { return this._cfg.rules.length; }

    rule(tool) {
        return this._cfg.rules.find(r => r.matches(tool)) ?? null;
    }

    /** The input schema the MODEL should see: without the injected arguments (the call decides them). */
    modelSchema(tool, schema) {
        const r = this.rule(tool);
        const injected = Object.keys(r?.inject ?? {});
        if (!injected.length || !schema || typeof schema !== 'object') return schema;
        const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([k]) => !injected.includes(k)));
        const required = (schema.required ?? []).filter(k => !injected.includes(k));
        return { ...schema, properties, ...(schema.required ? { required } : {}) };
    }

    _scopeOf(metadata) {
        const id = metadata?.toolScope?.id ?? metadata?.taskId ?? null;
        const context = metadata?.toolScope?.context ?? null;
        if (!id) return { id: null, context, state: this._fresh() };
        const now = Date.now();
        if (now >= (this._nextSweep ?? 0)) {
            this._nextSweep = now + 30000;
            for (const [k, s] of this._scopes) if (s.expiresAt < now) this._scopes.delete(k);
        }
        let state = this._scopes.get(id);
        if (!state || state.expiresAt < now) { state = this._fresh(); this._scopes.set(id, state); }
        state.expiresAt = now + this._cfg.scopeTtlSeconds * 1000;
        return { id, context, state };
    }

    _fresh() {
        return { results: {}, done: new Map(), counts: new Map(), refused: new Map(), total: 0, queue: Promise.resolve(), expiresAt: 0 };
    }

    /** Forgets a scope (a realtime call ended). */
    endScope(id) { this._scopes.delete(id); }

    /**
     * Runs one tool call under its policy.
     * @param {{ tool: string, args: object, metadata: object, invoke: (args: object) => Promise<object> }} p
     */
    run({ tool, args = {}, metadata = {}, invoke }) {
        const rule = this.rule(tool);
        if (!rule) return invoke(args);
        const scope = this._scopeOf(metadata);
        const run = scope.state.queue.then(() => this._runOne(rule, tool, args, scope, invoke));
        scope.state.queue = run.catch(() => {});
        return run;
    }

    async _runOne(rule, tool, modelArgs, scope, invoke) {
        const st = scope.state;
        const now = this._now();
        const base = { context: scope.context ?? {}, businessData: scope.context ?? {}, results: st.results, call: { scopeId: scope.id }, today: isoDay(0, now, this._cfg.timeZone), now };
        const injected = renderArguments(rule.inject, { ...base, args: modelArgs });
        const missing = Object.keys(rule.inject).filter(k => isEmpty(injected[k]));
        const args = { ...modelArgs, ...injected }; // injected arguments always win over the model's
        const argsKey = stable(args);
        const key = `${tool}:${rule.idempotency === 'once' ? '*' : argsKey}`;

        const previous = rule.idempotency === 'none' ? null : st.done.get(key);
        if (previous) {
            if (previous.argsKey !== argsKey) throw this._reject(409, 'TOOL_ALREADY_DONE', tool, [`${tool} was already done in this call with other data; it cannot be done twice.`]);
            this._metric(tool, 'already_done');
            return { ...previous.result, _meta: { ...(previous.result?._meta ?? {}), gateway: { status: 'ALREADY_DONE', message: 'This was already done earlier; it was not done again.' } } };
        }

        if (st.total >= this._cfg.maxCallsPerScope || (rule.maxCalls && (st.counts.get(tool) ?? 0) >= rule.maxCalls)) {
            throw this._reject(429, 'TOOL_CALLS_EXHAUSTED', tool, ['This action was already tried too many times in this call. Do not try it again.']);
        }

        const data = { ...base, args };
        const problems = [];
        if (rule.requires.context && isEmpty(Object.keys(scope.context ?? {}))) problems.push('The data of the customer is not available in this call, so this action cannot be done.');
        for (const t of rule.requires.tools) if (!(t in st.results)) problems.push(`${t} has to be done successfully before this action.`);
        if (missing.length && !problems.length) problems.push(`Missing data to do this: ${missing.join(', ')}. It is not in the data of this call.`);
        if (!problems.length) problems.push(...evaluateGuards(rule.guards, data, { timeZone: this._cfg.timeZone }));
        if (problems.length) {
            // A refusal did nothing, so it doesn't use an attempt (the model can fix a date); a loop is cut.
            const refused = (st.refused.get(tool) ?? 0) + 1;
            st.refused.set(tool, refused);
            if (refused > MAX_REFUSALS) throw this._reject(429, 'TOOL_CALLS_EXHAUSTED', tool, ['This action was refused too many times in this call. Do not try it again; say you cannot do it now.']);
            throw this._reject(422, 'TOOL_POLICY_REJECTED', tool, problems);
        }

        st.counts.set(tool, (st.counts.get(tool) ?? 0) + 1);
        st.total += 1;
        let result;
        try {
            result = await this._withTimeout(invoke(args), rule.timeoutMs, tool);
        } catch (err) {
            if (err?.code === 'TOOL_TIMEOUT') {
                this._metric(tool, rule.sideEffect === 'write' ? 'unknown' : 'timeout');
                if (rule.sideEffect === 'write') {
                    throw new GatewayError(504, 'TOOL_RESULT_UNKNOWN', `${tool} did not answer in time: it may or may not have been done. Do NOT say it was done; offer to confirm later.`, { details: { tool, status: 'UNKNOWN' } });
                }
                throw new GatewayError(504, 'TOOL_TIMEOUT', `${tool} did not answer in time`, { details: { tool, status: 'FAILED' } });
            }
            throw err;
        }
        if (!result?.isError) {
            st.results[tool] = valueOf(result);
            const shaped = this._shape(rule, result);
            if (rule.idempotency !== 'none') st.done.set(key, { result: shaped, argsKey });
            this._metric(tool, 'success');
            return shaped;
        }
        return result;
    }

    _shape(rule, result) {
        if (!rule.result.pick) return result;
        const text = JSON.stringify(pick(valueOf(result), rule.result.pick));
        const body = text.length > rule.result.maxChars ? JSON.stringify({ truncated: true, preview: text.slice(0, rule.result.maxChars) }) : text;
        return { ...result, content: [{ type: 'text', text: body }], structuredContent: undefined };
    }

    _withTimeout(promise, ms, tool) {
        if (!ms) return promise;
        let timer;
        const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`${tool} timed out`), { code: 'TOOL_TIMEOUT' })), ms); });
        return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
    }

    _reject(status, code, tool, reasons) {
        this._metric(tool, code === 'TOOL_POLICY_REJECTED' ? 'rejected' : code.toLowerCase());
        log.info(`tool ${tool} refused by its policy: ${reasons.join(' ')}`);
        return new GatewayError(status, code, reasons.join(' '), { details: { tool, status: 'REJECTED', nothingWasDone: true, reasons } });
    }

    _metric(tool, result) {
        try { this._telemetry?.recordMetric('tool.policy', 1, { toolName: tool, result }); } catch { /* never breaks */ }
    }
}

module.exports = ToolPolicyEngine;
