// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const http = require('http');
const SafeServer = require('../SafeServer.js');
const https = require('https');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const TransportSecurity = require('../TransportSecurity.js');
const IdentityResolver = require('../../../application/helper/IdentityResolver.js');
const RequestContext = require('../../../application/helper/RequestContext.js');
const log = require('../../../application/helper/Log.js').get('AiGatewayRealtimeAdapter');

/**
 * AiGatewayRealtimeAdapter — realtime voice over WebSocket (transports.realtime), with the event
 * protocol of Beesion's ai-gateway (/ws/realtime-voice), so its clients move by changing
 * only the URL (plus a credential: this transport authenticates the upgrade).
 *
 *   transports:
 *     realtime:
 *       port: 5016
 *       path: /ws/realtime-voice
 *       authentication: { adapter: account-apikey }   # per-transport auth, like the other transports
 *       maxPayload: 10485760         # bytes per client message
 *       pingIntervalMs: 15000        # heartbeat: a client that misses a pong is dropped (half-open
 *                                    # sockets keep being billed by the provider otherwise)
 *       idleTimeoutMs: 120000        # no client message for this long → session closed
 *       maxBufferedBytes: 4194304    # audio queued to a slow client beyond this → session closed (backpressure)
 *       drainTimeoutMs: 60000        # on stop(): wait for open calls to end before closing them
 *
 * Client → gateway: session.start { model?, provider?, voice?, instructions?, inputAudioFormat?,
 *   outputAudioFormat?, audioFormat?, turnDetection?, vadThreshold?, prefixPaddingMs?,
 *   silenceDurationMs?, transcriptionModel?, transcriptionLanguage?, transcriptionPrompt?, tools?,
 *   toolChoice?, sessionId? } · audio.input · audio.commit · audio.clear · response.create ·
 *   response.cancel · conversation.item.truncate · assistant.text · tool.result { callId, output } ·
 *   session.close
 * Gateway → client: session.started · audio.output · audio.done · assistant.transcript.* ·
 *   user.transcript.* · text.delta · response.created · response.done · conversation.action ·
 *   speech.started/.stopped · provider.session.updated · provider.event · provider.closed ·
 *   session.closing { reason: shutdown } · error { message, code?, httpStatus? }
 *
 * Sessions are pinned to this replica (the provider socket lives here): the ingress needs WebSocket
 * affinity, and the HPA can scale on gateway.realtime.sessions (also at GET {path}/status).
 */
module.exports = class AiGatewayRealtimeAdapter {

    constructor({ realtime, port, host = '0.0.0.0', path = '/ws/realtime-voice', authenticationService = null, networkGuard = null, tls = null,
        maxPayload = 10 * 1024 * 1024, pingIntervalMs = 15000, idleTimeoutMs = 120000, maxBufferedBytes = 4 * 1024 * 1024, drainTimeoutMs = 60000, telemetry = null }) {
        if (!realtime) throw new Error('[AiGatewayRealtimeAdapter] realtime (RealtimeService) is required');
        this._realtime = realtime;
        this._port = port;
        this._host = host;
        this._path = path.replace(/\/+$/, '') || '/';
        this._auth = authenticationService;
        this._networkGuard = networkGuard;
        this._tls = tls;
        this._maxPayload = maxPayload;
        this._pingIntervalMs = pingIntervalMs;
        this._idleTimeoutMs = idleTimeoutMs;
        this._maxBufferedBytes = maxBufferedBytes;
        this._drainTimeoutMs = drainTimeoutMs;
        this._telemetry = telemetry;
        this._identity = new IdentityResolver();
        this._clients = new Set();
        if (!authenticationService) log.warn('transports.realtime has no authentication: anyone reaching the port can open billed voice sessions');
    }

    get port() { return this._server?.address()?.port ?? this._port; }

    async start() {
        this._server = this._tls ? https.createServer(this._tls, SafeServer.request((req, res, url) => this._http(req, res, url))) : http.createServer(SafeServer.request((req, res, url) => this._http(req, res, url)));
        this._wss = new WebSocketServer({ noServer: true, maxPayload: this._maxPayload });
        this._server.on('upgrade', SafeServer.upgrade(async (req, socket, head, url) => {
            if (url.pathname !== this._path) { socket.destroy(); return; }
            if (this._realtime.draining) return this._refuse(socket, 503, 'shutting down');
            let auth;
            try {
                auth = await TransportSecurity.authenticate(this._networkGuard, (headers) => (this._auth ? this._auth.authenticate(headers) : { valid: true }), { socketAddress: req.socket?.remoteAddress, headers: req.headers });
            } catch (err) {
                return this._refuse(socket, 401, err.message);
            }
            if (!auth?.valid) return this._refuse(socket, auth?.status === 403 ? 403 : 401, auth?.reason || 'Unauthorized');
            this._wss.handleUpgrade(req, socket, head, (ws) => this._connection(ws, req, auth));
        }));
        this._heartbeat = setInterval(() => {
            for (const ws of this._clients) {
                if (ws._alive === false) { ws.terminate(); continue; }
                ws._alive = false;
                try { ws.ping(); } catch { /* closed */ }
            }
        }, this._pingIntervalMs);
        this._heartbeat.unref?.();
        await new Promise((resolve, reject) => {
            this._server.once('error', reject);
            this._server.listen(this._port, this._host, () => { this._server.off('error', reject); resolve(); });
        });
        log.info(`realtime voice ws://${this._host}:${this.port}${this._path}`);
    }

    /** Drains (open calls may finish, up to drainTimeoutMs), then closes everything. */
    async stop() {
        if (!this._server) return;
        await this._realtime.drain({ timeoutMs: this._drainTimeoutMs, notify: (h) => h?._client && this._send(h._client, { type: 'session.closing', reason: 'shutdown', sessionId: h.sessionId }) });
        clearInterval(this._heartbeat);
        for (const ws of this._clients) { try { ws.close(1001, 'shutdown'); } catch { /* ignore */ } }
        await new Promise(resolve => this._server.close(() => resolve()));
        this._server = null;
    }

    _refuse(socket, status, msg) {
        const text = { 401: 'Unauthorized', 403: 'Forbidden', 503: 'Service Unavailable' }[status] ?? 'Error';
        socket.write(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(msg)}\r\n\r\n${msg}`);
        socket.destroy();
    }

    _http(req, res, url) {
        if (req.method === 'GET' && url.pathname === `${this._path}/status`) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ activeSessions: this._realtime.activeSessions, draining: this._realtime.draining }));
            return;
        }
        res.writeHead(404); res.end();
    }

    _send(ws, payload) {
        if (ws.readyState === 1) ws.send(JSON.stringify(payload));
    }

    _metadata(auth, req) {
        return this._identity.resolve({
            principal: auth?.principal ?? {},
            sessionId: null,
            hostInfo: { protocol: 'websocket', remoteIp: TransportSecurity.clientIp(this._networkGuard, req.socket?.remoteAddress, req.headers), remotePort: req.socket?.remotePort ?? null, podId: process.env.HOSTNAME ?? 'local' },
        });
    }

    _connection(ws, req, auth) {
        this._clients.add(ws);
        ws._alive = true;
        ws.on('pong', () => { ws._alive = true; });
        const metadata = this._metadata(auth, req);
        const correlationId = crypto.randomUUID();
        let handle = null;
        let starting = false;
        let idle = null;
        const resetIdle = () => {
            clearTimeout(idle);
            idle = setTimeout(() => { this._send(ws, { type: 'error', code: 'REALTIME_IDLE', message: 'no client activity: session closed' }); ws.close(1000, 'idle'); }, this._idleTimeoutMs);
            idle.unref?.();
        };
        resetIdle();
        const fail = (err) => {
            try { this._telemetry?.recordMetric('realtime.sessions_rejected', 1, { error_code: String(err.code ?? 'ERROR') }); } catch { /* never breaks */ }
            this._send(ws, { type: 'error', message: err.message, code: err.code ?? null, httpStatus: err.httpStatus ?? null });
        };

        ws.on('message', (raw) => RequestContext.run({ correlationId, transport: 'realtime', route: 'realtime' }, async () => {
            resetIdle();
            let event;
            try { event = JSON.parse(raw.toString()); } catch { return this._send(ws, { type: 'error', message: 'Invalid JSON message received.' }); }
            if (event?.type === 'session.start') {
                if (handle || starting) return this._send(ws, { type: 'error', message: 'Session already started.' });
                starting = true;
                try {
                    handle = await this._realtime.start(event, metadata, {
                        onEvent: (e) => {
                            this._send(ws, e);
                            // Backpressure: a client that can't keep up would make this process buffer audio without limit.
                            if (ws.bufferedAmount > this._maxBufferedBytes) {
                                this._send(ws, { type: 'error', code: 'REALTIME_CLIENT_TOO_SLOW', message: 'the client is not reading audio fast enough: session closed' });
                                handle?.close('backpressure');
                                ws.close(1013, 'too slow');
                            }
                        },
                        onClose: ({ reason }) => { if (reason !== 'client' && ws.readyState === 1) ws.close(1000, reason); },
                    });
                    if (ws.readyState !== 1) { handle.close('client'); return undefined; } // left while it was opening
                    handle._client = ws;
                    this._send(ws, {
                        type: 'session.started', sessionId: handle.sessionId, provider: handle.provider, model: handle.model,
                        inputAudioFormat: handle.inputAudioFormat ?? (event.inputAudioFormat || event.audioFormat || 'pcm16'),
                        outputAudioFormat: handle.outputAudioFormat ?? (event.outputAudioFormat || event.audioFormat || 'pcm16'),
                        ...(handle.expectedInputSampleRate ? { expectedInputSampleRate: handle.expectedInputSampleRate, expectedOutputSampleRate: handle.expectedOutputSampleRate } : {}),
                    });
                } catch (err) {
                    fail(err);
                } finally {
                    starting = false;
                }
                return undefined;
            }
            if (event?.type === 'session.close') { handle?.close('client'); return ws.close(1000, 'closed'); }
            if (!handle) return this._send(ws, { type: 'error', message: 'Realtime session has not started.' });
            try {
                const pending = handle.send(event);
                // session.update is checked asynchronously (Secure Data / guardrails on new instructions).
                if (pending && typeof pending.catch === 'function') pending.catch(err => this._send(ws, { type: 'error', ...(err.code ? { code: err.code } : {}), message: err.message }));
            } catch (err) { this._send(ws, { type: 'error', ...(err.code ? { code: err.code } : {}), message: err.message }); }
            return undefined;
        }));
        ws.on('close', () => { clearTimeout(idle); this._clients.delete(ws); handle?.close('client'); });
        ws.on('error', () => { handle?.close('client'); });
    }
};
