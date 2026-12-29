// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const Handlebars = require('handlebars');
const jsonSchema = require('jsonschema');
const semver = require('semver');
const ForbiddenError = require('../../helper/ForbiddenError.js');

/**
 * PromptService — versioned prompt templates.
 *
 * A version: { version (semver), messages: [{ role, content: template }], variables (JSON Schema
 * of the variables), defaults: { model?, temperature?, maxTokens?, topP? }, notes }.
 * Templates are Handlebars WITHOUT logic: only text and {{variable}} / {{object.field}} — no
 * blocks, partials, helpers or data variables (checked when saving), rendered in an environment
 * with no helpers at all, without HTML escaping (it is text for an LLM) and strict (a missing
 * variable is an error). Versions are immutable; labels (production, staging…) point to one.
 *
 * Use: a request with `prompt: { name, label | version, variables }` — the rendered messages go
 * BEFORE the caller's, the defaults fill only what the caller didn't set, and the usage record
 * keeps promptName/promptVersion.
 */
const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const LABEL = /^[A-Za-z0-9._-]{1,64}$/;
const ROLES = new Set(['system', 'user', 'assistant', 'developer']);
const BUILTIN_HELPERS = new Set(['if', 'unless', 'each', 'with', 'lookup', 'log', 'blockHelperMissing', 'helperMissing']);
const invalid = (message) => Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_PROMPT' });

const env = Handlebars.create();
for (const name of Object.keys(env.helpers)) env.unregisterHelper(name);

function checkTemplate(text, where) {
    if (typeof text !== 'string') throw invalid(`${where} must be a string`);
    let ast;
    try { ast = env.parse(text); } catch (err) { throw invalid(`${where}: ${err.message.split('\n')[0]}`); }
    for (const node of ast.body) {
        if (node.type === 'ContentStatement' || node.type === 'CommentStatement') continue;
        if (node.type !== 'MustacheStatement' || node.path?.type !== 'PathExpression' || node.params?.length || node.hash || node.path.data
            || node.path.original.includes('..') || BUILTIN_HELPERS.has(node.path.original)) {
            throw invalid(`${where}: only {{variable}} placeholders are allowed (no blocks, partials, helpers or ../ paths)`);
        }
    }
}

module.exports = class PromptService {

    constructor({ repository, adminRoles = null, now = Date.now }) {
        this._repository = repository;
        this._adminRoles = adminRoles?.length ? new Set(adminRoles) : null;
        this._now = now;
        this._compiled = new Map(); // name@version → compiled messages
    }

    _authorize(metadata) {
        if (this._adminRoles && !(metadata?.origin?.roles ?? []).some(r => this._adminRoles.has(r))) {
            throw new ForbiddenError('only security.promptAdminRoles can change prompts', 'PROMPT_FORBIDDEN');
        }
    }

    async list() {
        return (await this._repository.list()).map(p => ({ name: p.name, description: p.description ?? null, labels: p.labels ?? {}, latestVersion: p.versions?.at(-1)?.version ?? null, versions: (p.versions ?? []).length, updatedAt: p.updatedAt ?? null }));
    }

    async get(name) {
        const p = await this._repository.get(name);
        if (!p) throw Object.assign(new Error(`prompt "${name}" not found`), { httpStatus: 404, code: 'PROMPT_NOT_FOUND' });
        return p;
    }

    async getVersion(name, version) {
        const v = (await this.get(name)).versions.find(x => x.version === version);
        if (!v) throw Object.assign(new Error(`prompt "${name}" has no version ${version}`), { httpStatus: 404, code: 'PROMPT_VERSION_NOT_FOUND' });
        return v;
    }

    /** Validates and appends a version (default: next patch of the latest). */
    async createVersion(name, body = {}, metadata = {}) {
        this._authorize(metadata);
        if (!NAME.test(name ?? '')) throw invalid('prompt name: letters, digits, . _ - (max 128)');
        const messages = body.messages;
        if (!Array.isArray(messages) || !messages.length) throw invalid('messages must be a non-empty list of { role, content }');
        messages.forEach((m, i) => {
            if (!ROLES.has(m?.role)) throw invalid(`messages[${i}].role must be one of ${[...ROLES].join(', ')}`);
            checkTemplate(m.content, `messages[${i}].content`);
        });
        if (body.variables !== undefined && (typeof body.variables !== 'object' || Array.isArray(body.variables))) throw invalid('variables must be a JSON Schema object');
        const defaults = {};
        for (const k of ['model', 'temperature', 'maxTokens', 'topP']) if (body.defaults?.[k] !== undefined) defaults[k] = body.defaults[k];
        const existing = await this._repository.get(name);
        const latest = existing?.versions?.at(-1)?.version ?? null;
        const version = body.version ?? (latest ? semver.inc(latest, 'patch') : '1.0.0');
        if (!semver.valid(version)) throw invalid(`version "${version}" is not semver`);
        if (latest && !semver.gt(version, latest)) throw invalid(`version ${version} must be greater than the latest (${latest})`);
        const record = {
            version, messages: messages.map(m => ({ role: m.role, content: m.content })), variables: body.variables ?? null, defaults,
            notes: body.notes ?? null, createdBy: metadata?.origin?.username ?? null, createdAt: new Date(this._now()).toISOString(),
        };
        await this._repository.addVersion(name, record, { description: body.description });
        return record;
    }

    async setLabel(name, label, version, metadata = {}) {
        this._authorize(metadata);
        if (!LABEL.test(label ?? '')) throw invalid('label: letters, digits, . _ - (max 64)');
        await this.getVersion(name, version);
        await this._repository.setLabel(name, label, version);
        return { name, label, version };
    }

    async removeLabel(name, label, metadata = {}) {
        this._authorize(metadata);
        await this.get(name);
        await this._repository.removeLabel(name, label);
        return { name, label, removed: true };
    }

    /**
     * Renders a prompt reference: { name, label | version, variables }.
     * @returns {Promise<{ name, version, messages, defaults }>}
     */
    async render(ref) {
        if (!ref || typeof ref.name !== 'string') throw invalid('prompt.name is required');
        const p = await this.get(ref.name);
        const versionId = ref.version ?? p.labels?.[ref.label ?? 'production'];
        if (!versionId) throw Object.assign(new Error(`prompt "${ref.name}" has no ${ref.version ? `version ${ref.version}` : `label "${ref.label ?? 'production'}"`}`), { httpStatus: 404, code: 'PROMPT_VERSION_NOT_FOUND' });
        const v = p.versions.find(x => x.version === versionId);
        if (!v) throw Object.assign(new Error(`prompt "${ref.name}" has no version ${versionId}`), { httpStatus: 404, code: 'PROMPT_VERSION_NOT_FOUND' });
        const variables = ref.variables ?? {};
        if (v.variables) {
            const r = jsonSchema.validate(variables, v.variables);
            if (!r.valid) throw invalid(`prompt variables: ${r.errors.map(e => `${e.property} ${e.message}`).join('; ')}`);
        }
        const key = `${p.name}@${v.version}`;
        let compiled = this._compiled.get(key);
        if (!compiled) {
            compiled = v.messages.map(m => ({ role: m.role, render: env.compile(m.content, { noEscape: true, strict: true, knownHelpersOnly: true }) }));
            this._compiled.set(key, compiled);
            if (this._compiled.size > 1000) this._compiled.delete(this._compiled.keys().next().value);
        }
        let messages;
        try {
            messages = compiled.map(m => ({ role: m.role === 'developer' ? 'system' : m.role, content: m.render(variables) }));
        } catch (err) {
            throw invalid(`prompt variables: ${err.message.split('\n')[0]}`);
        }
        return { name: p.name, version: v.version, messages, defaults: v.defaults ?? {} };
    }

    /**
     * Applies `request.prompt` to an LLM request: rendered messages first, defaults only where the
     * caller set nothing; the reference stays as request.promptRef for the usage record.
     */
    async apply(request) {
        if (!request?.prompt) return request;
        const r = await this.render(request.prompt);
        const { prompt, ...rest } = request;
        const llm = { ...(rest.llm ?? {}) };
        if (llm.model === undefined && r.defaults.model) llm.model = r.defaults.model;
        if (llm.temperature === undefined && r.defaults.temperature !== undefined) llm.temperature = r.defaults.temperature;
        if (llm.maxTokens === undefined && r.defaults.maxTokens !== undefined) llm.maxTokens = r.defaults.maxTokens;
        if (llm.topP === undefined && r.defaults.topP !== undefined) llm.topP = r.defaults.topP;
        return { ...rest, llm, messages: [...r.messages, ...(rest.messages ?? [])], promptRef: { name: r.name, version: r.version } };
    }
};
