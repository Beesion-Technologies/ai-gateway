// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const ForbiddenError = require('../../helper/ForbiddenError.js');
const { GROUP_FIELDS } = require('../../../infraestructure/output/repository/feedback/FeedbackRepositories.js');

/**
 * FeedbackService — user feedback on LLM answers. A score in [-1, 1] (thumbs:
 * -1 / 1) with an optional comment and tags, attached to ONE usage record of the caller
 * (by usageId or the request's correlation id). The record's attributes are copied —
 * model, prompt name/version, experiment/variant, tenant, route — so summaries compare
 * models, prompt versions and A/B variants without joins.
 * Visibility like usage: security.usageAdminRoles see everything, others their own.
 */
const NOBODY = '\u0000'; // a username no record has: non-admins without identity see nothing

function bad(message) {
    return Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_FEEDBACK' });
}

module.exports = class FeedbackService {

    constructor({ repository, usageRepository, adminRoles = null, now = Date.now }) {
        this._repository = repository;
        this._usage = usageRepository;
        this._adminRoles = adminRoles?.length ? new Set(adminRoles) : null;
        this._now = now;
    }

    _isAdmin(metadata) {
        return Boolean(this._adminRoles) && (metadata?.origin?.roles ?? []).some(r => this._adminRoles.has(r));
    }

    async _record({ usageId, correlationId }) {
        if (usageId) return this._usage.get(usageId);
        const page = await this._usage.query({ correlationId, limit: 1 });
        return page?.records?.[0] ?? null;
    }

    async submit(body = {}, metadata = {}) {
        const username = metadata?.origin?.username;
        if (!username) throw new ForbiddenError('feedback requires an authenticated caller', 'FEEDBACK_FORBIDDEN');
        const { usageId, correlationId, score, comment, tags } = body;
        if (!usageId && !correlationId) throw bad('usageId or correlationId is required');
        if (typeof score !== 'number' || !Number.isFinite(score) || score < -1 || score > 1) throw bad('score must be a number between -1 and 1');
        if (comment !== undefined && (typeof comment !== 'string' || comment.length > 2000)) throw bad('comment must be a string of at most 2000 characters');
        if (tags !== undefined && (!Array.isArray(tags) || tags.length > 10 || tags.some(t => typeof t !== 'string' || t.length > 64))) {
            throw bad('tags: at most 10 strings of up to 64 characters');
        }
        const record = await this._record({ usageId, correlationId });
        // Someone else's call looks exactly like a missing one.
        if (!record || (record.username !== username && !this._isAdmin(metadata))) {
            throw Object.assign(new Error('usage record not found'), { httpStatus: 404, code: 'USAGE_RECORD_NOT_FOUND' });
        }
        const feedback = {
            id: crypto.randomUUID(),
            createdAt: new Date(this._now()).toISOString(),
            username, score, comment: comment ?? null, tags: tags ?? [],
            usageId: record.id, correlationId: record.correlationId ?? null, tenantId: record.tenantId ?? null, route: record.route ?? null,
            adapterId: record.adapterId ?? null, model: record.model ?? null,
            promptName: record.promptName ?? null, promptVersion: record.promptVersion ?? null,
            experiment: record.experiment ?? null, variant: record.variant ?? null,
        };
        await this._repository.append(feedback);
        return { id: feedback.id, usageId: feedback.usageId };
    }

    async list(filter = {}, metadata = {}) {
        const f = { ...filter };
        if (!this._isAdmin(metadata)) f.username = metadata?.origin?.username ?? NOBODY;
        return { feedback: await this._repository.query(f) };
    }

    async summary(filter = {}, metadata = {}) {
        const raw = Array.isArray(filter.groupBy) ? filter.groupBy : String(filter.groupBy ?? 'model').split(',');
        const groupBy = raw.map(s => s.trim()).filter(Boolean);
        for (const g of groupBy) if (!GROUP_FIELDS.includes(g)) throw bad(`groupBy "${g}" not supported. Available: ${GROUP_FIELDS.join(', ')}`);
        const f = { groupBy, from: filter.from, to: filter.to, tenantId: filter.tenantId };
        if (!this._isAdmin(metadata)) f.username = metadata?.origin?.username ?? NOBODY;
        return { groupBy, rows: await this._repository.summarize(f) };
    }
};
