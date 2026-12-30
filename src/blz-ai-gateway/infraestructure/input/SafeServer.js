// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const fs = require('fs');
const yaml = require('js-yaml');
const log = require('../../application/helper/Log.js').get('SafeServer');

/** Under the 5 minutes after which Node's fetch, and usual proxies (60 s), drop a silent response. */
const HEARTBEAT_MS = 25000;
/** What may wait in memory for a client that doesn't read; beyond it, the client is dropped. */
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
/** A request body or a WebSocket message (the ws default, 100 MB, blocks the process while it is parsed). */
const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

const specs = new Map();

/**
 * What every raw HTTP, SSE and WebSocket adapter shares so that no client can stop the server: whatever a
 * request does, it ends in an answer or a closed socket, never in an unhandled error (which ends the process).
 */
module.exports = class SafeServer {

    static get MAX_MESSAGE_BYTES() { return MAX_MESSAGE_BYTES; }

    /** Idle keep-alive connections are closed after 75 s. An open channel is not idle. */
    static setTimeouts(httpServer) {
        httpServer.keepAliveTimeout = 75000;
        httpServer.headersTimeout = 80000;
    }

    /** The URL of a request, or null when it can't be parsed. The Host header is not trusted, nor needed. */
    static url(req) {
        try { return new URL(req.url, 'http://localhost'); } catch { return null; }
    }

    /**
     * An http 'request' listener: a malformed URL gets a 400, a failure of the handler a 500.
     * @param {(req, res, url: URL) => any} handler
     */
    static request(handler) {
        return async (req, res) => {
            try {
                const url = SafeServer.url(req);
                if (url) await handler(req, res, url);
                else SafeServer._answer(res, 400, 'Invalid URL');
            } catch (err) {
                log.error(`request failed: ${err?.message ?? err}`, { err });
                if (res.headersSent) res.destroy();
                else SafeServer._answer(res, 500, 'Internal error');
            }
        };
    }

    static _answer(res, status, error) {
        const p = JSON.stringify({ error });
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(p) });
        res.end(p);
    }

    /**
     * An http 'upgrade' listener. Node takes its own 'error' listener off the socket at this point:
     * without one, a client that resets the connection while it is authenticated ends the process.
     * @param {(req, socket, head, url: URL) => any} handler
     */
    static upgrade(handler) {
        return async (req, socket, head) => {
            socket.on('error', () => socket.destroy());
            try {
                const url = SafeServer.url(req);
                if (url) await handler(req, socket, head, url);
                else socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            } catch (err) {
                log.error(`upgrade failed: ${err?.message ?? err}`, { err });
                socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            }
        };
    }

    /** A message as an object, or null (`null`, a number or a string are valid JSON too). */
    static message(raw) {
        try {
            const msg = JSON.parse(raw.toString());
            return msg && typeof msg === 'object' ? msg : null;
        } catch { return null; }
    }

    /** An API document (YAML), parsed once per change of the file: its endpoints are public and parsing blocks. */
    static spec(file) {
        const { mtimeMs } = fs.statSync(file);
        let known = specs.get(file);
        if (known?.mtimeMs !== mtimeMs) specs.set(file, known = { mtimeMs, spec: yaml.load(fs.readFileSync(file, 'utf8')) });
        return known.spec;
    }

    /** An event listener whose failure is logged. */
    static listener(handler) {
        return async (...args) => {
            try { await handler(...args); } catch (err) { log.error(`message failed: ${err?.message ?? err}`, { err }); }
        };
    }

    /** The JSON body of a request, up to 10 MB. Rejects when it is not JSON, too large or cut. */
    static readJson(req, { maxBytes = MAX_MESSAGE_BYTES } = {}) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            req.on('data', d => {
                size += d.length;
                if (size > maxBytes) { chunks.length = 0; reject(Object.assign(new Error('body too large'), { code: 'BODY_TOO_LARGE' })); return; }
                chunks.push(d);
            });
            req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (err) { reject(err); } });
            req.on('error', reject);
            req.on('close', () => { if (!req.complete) reject(new Error('request cut')); });
        });
    }

    /**
     * Keeps open SSE channels alive.
     * @param {() => Iterable<import('http').ServerResponse>} channels - The open SSE responses.
     * @returns {() => void} stop
     */
    static heartbeat(channels, { intervalMs = HEARTBEAT_MS, maxPendingBytes = MAX_PENDING_BYTES } = {}) {
        return SafeServer._every(intervalMs, () => {
            for (const res of channels()) {
                if (res.writableEnded || res.destroyed) continue;
                if (res.writableLength > maxPendingBytes) res.destroy();
                else res.write(': ping\n\n');
            }
        });
    }

    /**
     * Pings every client of a WebSocketServer; one that didn't answer the previous ping, or doesn't read, is dropped.
     * @returns {() => void} stop
     */
    static keepAlive(wss, { intervalMs = HEARTBEAT_MS, maxPendingBytes = MAX_PENDING_BYTES } = {}) {
        wss.on('connection', ws => { ws._alive = true; ws.on('pong', () => { ws._alive = true; }); });
        return SafeServer._every(intervalMs, () => {
            for (const ws of wss.clients) {
                if (ws._alive === false || ws.bufferedAmount > maxPendingBytes) { ws.terminate(); continue; }
                ws._alive = false;
                try { ws.ping(); } catch { /* closing */ }
            }
        });
    }

    static _every(ms, action) {
        const timer = setInterval(action, ms);
        timer.unref?.();
        return () => clearInterval(timer);
    }

    /** Closes a WebSocketServer and its clients (`wss.close()` alone waits for them forever). */
    static async closeWebSockets(wss, { graceMs = 2000 } = {}) {
        for (const ws of wss.clients) { try { ws.close(1001, 'shutdown'); } catch { /* closing */ } }
        const timer = setTimeout(() => { for (const ws of wss.clients) ws.terminate(); }, graceMs);
        await new Promise(resolve => wss.close(resolve));
        clearTimeout(timer);
    }

    /** Stops accepting, lets the requests in flight end and cuts what is left after `graceMs`. */
    static async closeHttp(httpServer, { graceMs = 10000 } = {}) {
        const timer = setTimeout(() => httpServer.closeAllConnections?.(), graceMs);
        await new Promise(resolve => { httpServer.close(resolve); httpServer.closeIdleConnections?.(); });
        clearTimeout(timer);
    }
};
