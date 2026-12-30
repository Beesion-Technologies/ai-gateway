// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const crypto = require('crypto');
const GatewayError = require('../../helper/GatewayError.js');
const RequestContext = require('../../helper/RequestContext.js');
const log = require('../../helper/Log.js').get('Batch');

/**
 * BatchService — OpenAI-compatible Batch API.
 *
 * Files: JSONL uploaded with `purpose: batch`, one request per line
 *   { custom_id, method: "POST", url: "/v1/chat/completions" | "/v1/embeddings", body }.
 * Batches: created from a file; every line becomes an item of a shared work queue with
 *   lease (BatchRepositories), run by the workers of any replica through the SAME
 *   pipeline as a live request — the creator's identity, scopes, quotas, Secure Data,
 *   guardrails, cost and a usage record with route `openai.batch` — via `executor`.
 *   Transient failures (429, 5xx) are retried with backoff (Retry-After respected) up to
 *   `maxAttempts`; the rest are written to the error file.
 * Lifecycle: in_progress → finalizing → completed | expired (window over: what didn't
 *   run goes to the error file as batch_expired) | cancelled (cancelling: pending
 *   lines are dropped, running ones finish). The output/error files are written by one
 *   replica (finalizer lease) once no line is running.
 *
 * Only the creator sees a file or batch (others → 404), plus `adminRoles`.
 */
const ENDPOINTS = ['/v1/chat/completions', '/v1/embeddings'];
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const TERMINAL = new Set(['completed', 'failed', 'expired', 'cancelled']);
const WINDOWS = { '24h': 24 * 3600 * 1000 };

const bad = (message, code = 'INVALID_BATCH_REQUEST', details = null) => new GatewayError(400, code, message, { details });
const notFound = (what) => new GatewayError(404, 'NOT_FOUND', `${what} not found`);
const sec = (ms) => (ms ? Math.floor(ms / 1000) : null);
const newId = (prefix) => `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;

module.exports = class BatchService {

    /**
     * @param {object} deps
     * @param {object} deps.repository  - BatchRepositories
     * @param {Function} deps.executor  - async (endpoint, body, metadata) → { statusCode, body, headers }
     */
    constructor({ repository, executor, adminRoles = [], maxFileBytes = 50 * 1024 * 1024, maxLines = 50000,
        concurrency = 4, pollMs = 1000, leaseMs = 5 * 60 * 1000, maxAttempts = 3, retryBaseMs = 2000,
        workerId = `w-${crypto.randomUUID().slice(0, 8)}`, now = Date.now } = {}) {
        this._repo = repository;
        this._executor = executor;
        this._adminRoles = adminRoles ?? [];
        this.maxFileBytes = maxFileBytes;
        this._maxLines = maxLines;
        this._concurrency = concurrency;
        this._pollMs = pollMs;
        this._leaseMs = leaseMs;
        this._maxAttempts = maxAttempts;
        this._retryBaseMs = retryBaseMs;
        this._workerId = workerId;
        this._now = now;
        this._inflight = new Set();
        this._timer = null;
        this._ticking = false;
    }

    // ─── Files ────────────────────────────────────────────────────────────────

    async uploadFile({ purpose, filename, content } = {}, metadata = {}) {
        const owner = this._owner(metadata);
        if (purpose !== 'batch') throw bad('purpose must be "batch"', 'INVALID_FILE');
        const text = Buffer.isBuffer(content) ? content.toString('utf8') : content;
        if (typeof text !== 'string' || !text.trim()) throw bad('file is required (JSONL)', 'INVALID_FILE');
        const bytes = Buffer.byteLength(text);
        if (bytes > this.maxFileBytes) throw bad(`file is larger than ${this.maxFileBytes} bytes`, 'FILE_TOO_LARGE');
        const lines = text.split(/\r?\n/).filter(l => l.trim());
        if (lines.length > this._maxLines) throw bad(`file has more than ${this._maxLines} requests`, 'FILE_TOO_LARGE');
        lines.forEach((l, i) => {
            let v;
            try { v = JSON.parse(l); } catch { throw bad(`line ${i + 1} is not valid JSON`, 'INVALID_FILE', { line: i + 1 }); }
            if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad(`line ${i + 1} must be a JSON object`, 'INVALID_FILE', { line: i + 1 });
        });
        const file = { id: newId('file'), owner, filename: String(filename ?? 'batch.jsonl').slice(0, 255), purpose, bytes, lineCount: lines.length, createdAt: this._now() };
        await this._repo.insertFile(file, lines);
        return this._fileView(file);
    }

    async getFile(id, metadata = {}) { return this._fileView(await this._ownFile(id, metadata)); }

    async listFiles({ purpose, limit } = {}, metadata = {}) {
        const files = await this._repo.listFiles({ owner: this._isAdmin(metadata) ? null : this._owner(metadata), purpose, limit: Math.min(Number(limit) || 100, 1000) });
        return { object: 'list', data: files.map(f => this._fileView(f)), has_more: false };
    }

    async deleteFile(id, metadata = {}) {
        await this._ownFile(id, metadata);
        await this._repo.deleteFile(id);
        return { id, object: 'file', deleted: true };
    }

    /** JSONL content of a file (input, or a batch's output/error file). */
    async fileContent(id, metadata = {}) {
        await this._ownFile(id, metadata);
        const lines = await this._repo.readLines(id);
        return lines.length ? `${lines.join('\n')}\n` : '';
    }

    // ─── Batches ──────────────────────────────────────────────────────────────

    async createBatch({ input_file_id: fileId, endpoint, completion_window: window = '24h', metadata: userMetadata = null } = {}, metadata = {}) {
        const owner = this._owner(metadata);
        if (!ENDPOINTS.includes(endpoint)) throw bad(`endpoint must be one of ${ENDPOINTS.join(', ')}`);
        if (!WINDOWS[window]) throw bad(`completion_window must be one of ${Object.keys(WINDOWS).join(', ')}`);
        if (userMetadata !== null && (typeof userMetadata !== 'object' || Array.isArray(userMetadata) || Object.keys(userMetadata).length > 16)) throw bad('metadata: at most 16 string pairs');
        const file = await this._ownFile(fileId, metadata);
        if (file.purpose !== 'batch') throw bad('input_file_id must be a file with purpose "batch"');

        const ids = new Set();
        const lines = await this._repo.readLines(fileId);
        const now = this._now();
        const batchId = newId('batch');
        const items = lines.map((raw, index) => {
            const line = JSON.parse(raw);
            const where = { line: index + 1 };
            if (typeof line.custom_id !== 'string' || !line.custom_id) throw bad(`line ${index + 1}: custom_id is required`, 'INVALID_BATCH_REQUEST', where);
            if (ids.has(line.custom_id)) throw bad(`line ${index + 1}: duplicated custom_id "${line.custom_id}"`, 'INVALID_BATCH_REQUEST', where);
            ids.add(line.custom_id);
            if (line.method !== 'POST') throw bad(`line ${index + 1}: method must be POST`, 'INVALID_BATCH_REQUEST', where);
            if (line.url !== endpoint) throw bad(`line ${index + 1}: url must be the batch endpoint ${endpoint}`, 'INVALID_BATCH_REQUEST', where);
            if (!line.body || typeof line.body !== 'object') throw bad(`line ${index + 1}: body must be an object`, 'INVALID_BATCH_REQUEST', where);
            if (line.body.stream) throw bad(`line ${index + 1}: stream is not supported in a batch`, 'INVALID_BATCH_REQUEST', where);
            return { id: `batch_req_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`, batchId, index, customId: line.custom_id, body: line.body,
                status: 'pending', attempts: 0, notBefore: 0, leaseUntil: 0, workerId: null, result: null };
        });
        const batch = {
            id: batchId, object: 'batch', endpoint, errors: null, input_file_id: fileId, completion_window: window,
            status: 'in_progress', output_file_id: null, error_file_id: null,
            created_at: now, in_progress_at: now, expires_at: now + WINDOWS[window], finalizing_at: null,
            completed_at: null, failed_at: null, expired_at: null, cancelling_at: null, cancelled_at: null,
            request_counts: { total: items.length, completed: 0, failed: 0 },
            metadata: userMetadata,
            owner,
            // The creator's identity, without secrets: every line runs as them (quotas, scopes, usage).
            identity: this._identity(metadata),
        };
        await this._repo.insertBatch(batch, items);
        log.info(`batch ${batchId} created by ${owner}: ${items.length} requests to ${endpoint}`);
        this.kick();
        return this._batchView(batch);
    }

    async getBatch(id, metadata = {}) {
        const batch = await this._ownBatch(id, metadata);
        return this._batchView(batch, TERMINAL.has(batch.status) ? null : await this._repo.countItems(id));
    }

    async listBatches({ limit } = {}, metadata = {}) {
        const batches = await this._repo.listBatches({ owner: this._isAdmin(metadata) ? null : this._owner(metadata), limit: Math.min(Number(limit) || 20, 100) });
        return { object: 'list', data: batches.map(b => this._batchView(b)), first_id: batches[0]?.id ?? null, last_id: batches.at(-1)?.id ?? null, has_more: false };
    }

    async cancelBatch(id, metadata = {}) {
        const batch = await this._ownBatch(id, metadata);
        if (batch.status === 'in_progress') {
            const now = this._now();
            if (await this._repo.updateBatch(id, { status: 'cancelling', cancelling_at: now }, { ifStatus: 'in_progress' })) {
                await this._repo.markItems(id, ['pending'], 'cancelled');
                this.kick();
            }
        }
        return this.getBatch(id, metadata);
    }

    // ─── Workers ──────────────────────────────────────────────────────────────

    start() {
        if (this._timer) return this;
        this._stopped = false;
        const loop = async () => {
            if (this._stopped) return;
            await this.tick();
            if (!this._stopped) this._timer = setTimeout(loop, this._pollMs);
        };
        this._timer = setTimeout(loop, 0);
        this._timer.unref?.();
        log.info(`batch worker ${this._workerId} started (concurrency ${this._concurrency})`);
        return this;
    }

    /** Runs a tick soon (new batch, cancel) instead of waiting for the next poll. */
    kick() {
        if (this._timer && !this._stopped) setImmediate(() => this.tick());
    }

    async stop() {
        this._stopped = true;
        if (this._timer) clearTimeout(this._timer);
        this._timer = null;
        await Promise.allSettled([...this._inflight]);
    }

    /** One pass: claim and run lines, then expire/finalize batches. Never throws. */
    async tick() {
        if (this._ticking) return;
        this._ticking = true;
        try {
            const now = this._now();
            const batches = await this._repo.listBatchesByStatus(['in_progress', 'cancelling', 'finalizing'], 100);
            const active = [];
            for (const b of batches) {
                if (b.status === 'in_progress' && now >= b.expires_at) {
                    if (await this._repo.updateBatch(b.id, { status: 'finalizing', finalizing_at: now, final_status: 'expired' }, { ifStatus: 'in_progress' })) {
                        await this._repo.markItems(b.id, ['pending'], 'expired');
                    }
                } else if (b.status === 'in_progress') active.push(b);
            }
            const free = this._concurrency - this._inflight.size;
            if (free > 0 && active.length) {
                const byId = new Map(active.map(b => [b.id, b]));
                const items = await this._repo.claimItems([...byId.keys()], { now, leaseMs: this._leaseMs, workerId: this._workerId, limit: free });
                for (const item of items) {
                    const p = this._run(byId.get(item.batchId), item)
                        // The store failed while the line was saved: its lease expires and it is claimed again.
                        .catch(err => log.warn(`batch item ${item.id} not saved: ${err.message}`))
                        .finally(() => { this._inflight.delete(p); this.kick(); });
                    this._inflight.add(p);
                }
            }
            for (const b of batches) await this._advance(b, now);
        } catch (err) {
            log.warn(`batch tick failed: ${err.message}`);
        } finally {
            this._ticking = false;
        }
    }

    /** @private one line through the gateway pipeline, as the batch's creator */
    async _run(batch, item) {
        const md = { origin: { ...batch.identity } };
        let out;
        try {
            out = await RequestContext.run({ correlationId: item.id, transport: 'batch', route: 'openai.batch' },
                () => this._executor(batch.endpoint, item.body, md));
        } catch (err) {
            out = { statusCode: err?.httpStatus ?? 500, body: { error: { message: err?.message ?? String(err), type: 'api_error', code: err?.code ?? null } }, headers: {} };
        }
        const status = out.statusCode ?? 500;
        if (RETRYABLE.has(status) && item.attempts < this._maxAttempts) {
            const retryAfter = Number(out.headers?.['retry-after'] ?? out.headers?.['Retry-After']);
            const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : this._retryBaseMs * 2 ** (item.attempts - 1);
            if (await this._repo.releaseItem(item.id, this._workerId, this._now() + delay)) return;
        }
        const result = { status_code: status, request_id: item.id, body: out.body ?? null };
        await this._repo.finishItem(item.id, this._workerId, { status: status >= 200 && status < 300 ? 'completed' : 'failed', result });
    }

    /** @private moves a batch on: done → finalizing; finalizing with nothing running → output files */
    async _advance(batch, now) {
        if (batch.status === 'in_progress' && now < batch.expires_at) {
            const c = await this._repo.countItems(batch.id);
            if (c.pending === 0 && c.running === 0) await this._repo.updateBatch(batch.id, { status: 'finalizing', finalizing_at: now, final_status: 'completed' }, { ifStatus: 'in_progress' });
            return;
        }
        if (batch.status === 'cancelling') {
            // Nothing new is claimed; finalizing waits for the lines already running.
            await this._repo.updateBatch(batch.id, { status: 'finalizing', finalizing_at: now, final_status: 'cancelled' }, { ifStatus: 'cancelling' });
            return;
        }
        if (batch.status !== 'finalizing') return;
        const c = await this._repo.countItems(batch.id);
        // Lines still running (window over, cancelled, or their worker died) get one lease to finish.
        const since = (batch.final_status === 'cancelled' ? batch.cancelling_at : batch.finalizing_at) ?? now;
        if (c.running > 0 && now - since < this._leaseMs) return;
        if (!(await this._repo.acquireFinalizer(batch.id, this._workerId, { now, leaseMs: this._leaseMs }))) return;
        if (c.running > 0) await this._repo.markItems(batch.id, ['running'], batch.final_status === 'cancelled' ? 'cancelled' : 'expired');
        await this._finalize(batch);
    }

    /** @private writes the output (2xx) and error (the rest) files and closes the batch */
    async _finalize(batch) {
        const items = await this._repo.listItems(batch.id);
        const ok = [];
        const errors = [];
        const lineOf = (it, error) => JSON.stringify({ id: it.id, custom_id: it.customId, response: it.result ?? null, error });
        for (const it of items) {
            if (it.status === 'completed') ok.push(lineOf(it, null));
            else if (it.status === 'failed') errors.push(lineOf(it, null));
            else if (it.status === 'expired') errors.push(lineOf(it, { code: 'batch_expired', message: 'This request could not be executed before the completion window expired.' }));
            else if (it.status === 'cancelled') errors.push(lineOf(it, { code: 'batch_cancelled', message: 'This request was cancelled before it ran.' }));
        }
        const now = this._now();
        const writeFile = async (lines, suffix) => {
            if (!lines.length) return null;
            const file = { id: newId('file'), owner: batch.owner, filename: `${batch.id}_${suffix}.jsonl`, purpose: 'batch_output',
                bytes: lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0), lineCount: lines.length, createdAt: now };
            await this._repo.insertFile(file, lines);
            return file.id;
        };
        const final = batch.final_status ?? 'completed';
        const patch = {
            status: final, output_file_id: await writeFile(ok, 'output'), error_file_id: await writeFile(errors, 'error'),
            request_counts: { total: items.length, completed: ok.length, failed: items.length - ok.length },
            [`${final}_at`]: now, finalizer: null,
        };
        if (await this._repo.updateBatch(batch.id, patch, { ifStatus: 'finalizing' })) {
            await this._repo.deleteItems(batch.id);
            log.info(`batch ${batch.id} ${final}: ${ok.length} ok, ${items.length - ok.length} failed`);
        }
    }

    // ─── helpers ──────────────────────────────────────────────────────────────

    _owner(metadata) {
        const username = metadata?.origin?.username;
        if (!username) throw new GatewayError(403, 'BATCH_FORBIDDEN', 'the Batch API requires an authenticated caller');
        return username;
    }

    _identity(metadata) {
        const o = metadata?.origin ?? {};
        return { username: o.username, roles: o.roles ?? [], ...(o.credentialId ? { credentialId: o.credentialId } : {}), ...(o.scopes ? { scopes: o.scopes } : {}) };
    }

    _isAdmin(metadata) {
        const roles = metadata?.origin?.roles ?? [];
        return this._adminRoles.some(r => roles.includes(r));
    }

    async _ownFile(id, metadata) {
        const owner = this._owner(metadata);
        const file = id ? await this._repo.getFile(id) : null;
        if (!file || (file.owner !== owner && !this._isAdmin(metadata))) throw notFound(`file ${id}`);
        return file;
    }

    async _ownBatch(id, metadata) {
        const owner = this._owner(metadata);
        const batch = id ? await this._repo.getBatch(id) : null;
        if (!batch || (batch.owner !== owner && !this._isAdmin(metadata))) throw notFound(`batch ${id}`);
        return batch;
    }

    _fileView(f) {
        return { id: f.id, object: 'file', bytes: f.bytes, created_at: sec(f.createdAt), filename: f.filename, purpose: f.purpose, status: 'processed', expires_at: null };
    }

    _batchView(b, counts = null) {
        const view = {};
        for (const k of ['id', 'object', 'endpoint', 'errors', 'input_file_id', 'completion_window', 'output_file_id', 'error_file_id', 'metadata']) view[k] = b[k] ?? null;
        view.status = b.status;
        for (const k of ['created_at', 'in_progress_at', 'expires_at', 'finalizing_at', 'completed_at', 'failed_at', 'expired_at', 'cancelling_at', 'cancelled_at']) view[k] = sec(b[k]);
        view.request_counts = counts
            ? { total: b.request_counts.total, completed: counts.completed, failed: counts.failed + counts.expired + counts.cancelled }
            : b.request_counts;
        return view;
    }
};
