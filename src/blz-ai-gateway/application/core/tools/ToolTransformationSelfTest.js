// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * ToolTransformationSelfTest — runs the test cases of a tool transformation version
 * through its ToolTransformationRuntime. Only the mappings are
 * exercised: no MCP server is called, nothing is persisted.
 *
 * A test case:
 *   { name, description?, versions, tool,              # tool: registered (original) name
 *     args?,                                           # arguments as the LLM sends them
 *     result?,                                         # value the original tool returns (or an MCP result)
 *     error?: { status?, data? },                      # an error of the original tool
 *     expect: {
 *       visibleName?: string | null,                   # null = hidden for the Tenant
 *       args?, argsContains?,                          # original arguments: exact / at least these
 *       argsRejected?: boolean,                        # the LLM's args don't pass the transformed schema
 *       result?, resultContains?,                      # value the LLM gets: exact / at least these
 *       error?, errorContains? } }                     # mapped error value (null = not mapped)
 *
 * The original tool definition is the registered one; when the tool is not registered right
 * now (its connection is down) the definition saved with the case (`toolSnapshot`) is used, and
 * without either an empty schema: a down connection never makes a case fail by itself.
 */
const EXPECT_KEYS = new Set(['visibleName', 'args', 'argsContains', 'argsRejected', 'result', 'resultContains', 'error', 'errorContains']);
const CASE_KEYS = new Set(['id', 'name', 'description', 'versions', 'tool', 'toolSnapshot', 'args', 'result', 'error', 'expect',
    'configuration', 'source', 'updatedAt', 'updatedBy']);

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function show(v) {
    return v === undefined ? 'nada' : JSON.stringify(v);
}

/** Deep equality of JSON values (key order ignored). */
function equal(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i]));
    }
    if (isPlainObject(a) && isPlainObject(b)) {
        const ka = Object.keys(a);
        return ka.length === Object.keys(b).length && ka.every(k => Object.hasOwn(b, k) && equal(a[k], b[k]));
    }
    return false;
}

/** Whether `actual` has at least what `expected` has: objects by key (recursively), the rest equal. */
function contains(actual, expected) {
    if (isPlainObject(expected)) {
        return isPlainObject(actual) && Object.entries(expected).every(([k, v]) => Object.hasOwn(actual, k) && contains(actual[k], v));
    }
    return equal(actual, expected);
}

/** The value of an MCP result: structuredContent, else the JSON of its first text block, else the text. */
function valueOf(result) {
    if (!result) return null;
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = result.content?.find?.(c => c?.type === 'text')?.text;
    if (typeof text !== 'string') return null;
    try { return JSON.parse(text); } catch { return text; }
}

/** A case's `result` as an MCP result: an MCP result as it is, any other value as its structuredContent. */
function asMcpResult(result) {
    if (isPlainObject(result) && (Array.isArray(result.content) || result.structuredContent !== undefined)) return result;
    return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(isPlainObject(result) ? { structuredContent: result } : {}) };
}

module.exports = class ToolTransformationSelfTest {

    /**
     * Checks the shape of a case. @returns {string[]} One message per problem (empty = valid).
     */
    static validate(test) {
        const errors = [];
        if (typeof test?.name !== 'string' || !test.name.trim()) errors.push('`name` is required');
        if (typeof test?.tool !== 'string' || !test.tool.trim()) errors.push('`tool` (a registered tool name) is required');
        for (const k of Object.keys(test ?? {})) if (!CASE_KEYS.has(k)) errors.push(`unknown key "${k}"`);
        if (test?.args !== undefined && !isPlainObject(test.args)) errors.push('`args` must be an object');
        if (test?.error !== undefined && !isPlainObject(test.error)) errors.push('`error` must be an object ({ status?, data? })');
        const expect = test?.expect;
        if (!isPlainObject(expect) || !Object.keys(expect).length) {
            errors.push('`expect` must say what to check (visibleName, args, argsContains, argsRejected, result, resultContains, error or errorContains)');
            return errors;
        }
        for (const k of Object.keys(expect)) if (!EXPECT_KEYS.has(k)) errors.push(`unknown key "expect.${k}"`);
        if (expect.visibleName !== undefined && expect.visibleName !== null && typeof expect.visibleName !== 'string') errors.push('`expect.visibleName` must be a name or null (hidden)');
        if (expect.argsRejected !== undefined && typeof expect.argsRejected !== 'boolean') errors.push('`expect.argsRejected` must be true or false');
        const needs = [['args', 'args'], ['argsContains', 'args'], ['argsRejected', 'args'], ['result', 'result'], ['resultContains', 'result'], ['error', 'error'], ['errorContains', 'error']];
        for (const [key, input] of needs) {
            if (expect[key] !== undefined && test[input] === undefined) errors.push(`\`expect.${key}\` needs \`${input}\``);
        }
        return errors;
    }

    /**
     * @param {object|null} runtime - ToolTransformationRuntime of the version to test.
     * @param {object[]} tests
     * @param {{ tools?: object[]|null }} [opts] - The registered tools (original definitions).
     * @returns {Promise<{ status: 'passed'|'failed'|'none', ranAt, durationMs, total, passed, failed, results }>}
     */
    static async run(runtime, tests = [], { tools = null } = {}) {
        const ranAt = new Date().toISOString();
        const runStartedAt = Date.now();
        if (!runtime || !tests.length) return { status: 'none', ranAt, total: 0, passed: 0, failed: 0, results: [] };
        const registered = new Map((tools ?? []).map(t => [t.name, t]));

        const results = [];
        for (const test of tests) {
            const startedAt = Date.now();
            const tool = registered.get(test.tool) ?? test.toolSnapshot ?? { name: test.tool, inputSchema: { type: 'object' } };
            let outcome = {};
            let failures;
            try {
                outcome = await ToolTransformationSelfTest._exercise(runtime, tool, test);
                failures = ToolTransformationSelfTest.check(test.expect ?? {}, outcome);
            } catch (err) {
                failures = [`Error al ejecutar la prueba: ${err.message}`];
            }
            results.push({
                id: test.id ?? null,
                name: test.name,
                description: test.description ?? null,
                versions: test.versions ?? null,
                tool: test.tool,
                // Which definition of the tool ran: the registered one, the copy saved with the case, or none.
                toolDefinition: registered.has(test.tool) ? 'registered' : test.toolSnapshot ? 'snapshot' : 'missing',
                passed: failures.length === 0,
                failures,
                durationMs: Date.now() - startedAt,
                visibleName: outcome.visibleName,
                args: outcome.args,
                argsError: outcome.argsError ?? null,
                result: outcome.result,
                error: outcome.error,
            });
        }
        const passed = results.filter(r => r.passed).length;
        return { status: passed === results.length ? 'passed' : 'failed', ranAt, durationMs: Date.now() - runStartedAt, total: results.length, passed, failed: results.length - passed, results };
    }

    /** What the runtime does with the case's inputs. A mapping that fails at runtime throws. */
    static async _exercise(runtime, tool, test) {
        const out = { visibleName: runtime.visibleName(tool.name) };
        if (test.args !== undefined) {
            try {
                out.args = await runtime.mapArgs(tool, test.args);
            } catch (err) {
                if (err.code !== 'INVALID_TOOL_ARGUMENTS') throw err;
                out.argsError = err.message;
            }
        }
        if (test.result !== undefined) out.result = valueOf(await runtime.mapResult(tool.name, asMcpResult(test.result)));
        if (test.error !== undefined) {
            const mapped = await runtime.mapError(tool.name, { status: test.error.status ?? null, data: test.error.data ?? null });
            out.error = mapped ? valueOf(mapped) : null;
        }
        return out;
    }

    /**
     * @param {object} expect
     * @param {{ visibleName, args?, argsError?, result?, error? }} r - What the runtime produced.
     * @returns {string[]} One message per unmet expectation (empty = passed).
     */
    static check(expect, r) {
        const failures = [];
        if (expect.visibleName !== undefined && r.visibleName !== expect.visibleName) {
            failures.push(expect.visibleName === null
                ? `Se esperaba que el tool quedara oculto y se ve como "${r.visibleName}"`
                : `Se esperaba que el tool se viera como "${expect.visibleName}" y ${r.visibleName === null ? 'queda oculto' : `se ve como "${r.visibleName}"`}`);
        }
        if (expect.argsRejected !== undefined && Boolean(r.argsError) !== expect.argsRejected) {
            failures.push(expect.argsRejected
                ? `Se esperaba que los argumentos se rechazaran y se aceptaron (${show(r.args)})`
                : `Se esperaba que los argumentos se aceptaran y se rechazaron: ${r.argsError}`);
        }
        const wantsArgs = expect.args !== undefined || expect.argsContains !== undefined;
        if (wantsArgs && r.argsError) {
            failures.push(`Los argumentos se rechazaron: ${r.argsError}`);
        } else {
            if (expect.args !== undefined && !equal(r.args, expect.args)) failures.push(`Argumentos originales: se esperaba ${show(expect.args)} y fue ${show(r.args)}`);
            if (expect.argsContains !== undefined && !contains(r.args, expect.argsContains)) failures.push(`Los argumentos originales deberían incluir ${show(expect.argsContains)} y fueron ${show(r.args)}`);
        }
        if (expect.result !== undefined && !equal(r.result, expect.result)) failures.push(`Respuesta al LLM: se esperaba ${show(expect.result)} y fue ${show(r.result)}`);
        if (expect.resultContains !== undefined && !contains(r.result, expect.resultContains)) failures.push(`La respuesta al LLM debería incluir ${show(expect.resultContains)} y fue ${show(r.result)}`);
        if (expect.error !== undefined && !equal(r.error, expect.error)) {
            failures.push(expect.error === null ? `Se esperaba que el error no se mapeara y fue ${show(r.error)}` : `Error mapeado: se esperaba ${show(expect.error)} y fue ${show(r.error)}`);
        }
        if (expect.errorContains !== undefined && !contains(r.error, expect.errorContains)) failures.push(`El error mapeado debería incluir ${show(expect.errorContains)} y fue ${show(r.error)}`);
        return failures;
    }
};

module.exports.equal = equal;
module.exports.contains = contains;
