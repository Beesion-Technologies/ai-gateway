// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
// over real sockets on 127.0.0.1: what
// a voice client sees in session.started for a PBX / WhatsApp call, and a deploy with a call open.
const { EventEmitter } = require('events');
const http = require('http');
const { WebSocket } = require('ws');
const AiGatewayRealtimeAdapter = require('./AiGatewayRealtimeAdapter');
const RealtimeService = require('../../../application/core/realtime/RealtimeService');

const MODEL = { id: 'gpt-realtime', adapterId: 'OpenAI', providerModel: 'gpt-realtime', type: 'realtime' };

function nextMessage(ws, pred = () => true) {
    return new Promise((resolve) => {
        const on = (raw) => { const m = JSON.parse(raw.toString()); if (pred(m)) { ws.off('message', on); resolve(m); } };
        ws.on('message', on);
    });
}

async function startGateway({ config = {}, drainTimeoutMs = 2000 } = {}) {
    const opened = [];
    const pipeline = {
        openRealtime: async (req) => {
            const session = Object.assign(new EventEmitter(), { send: jest.fn(), close: jest.fn() });
            opened.push({ options: req.realtime, session });
            return { session, turn: async () => ({}) };
        },
    };
    const realtime = new RealtimeService({ pipeline, resolveModel: async () => MODEL, config });
    const adapter = new AiGatewayRealtimeAdapter({
        realtime, port: 0, host: '127.0.0.1', pingIntervalMs: 60000, drainTimeoutMs,
        authenticationService: { authenticate: async (h) => (h['x-api-key'] === 'ok' ? { valid: true, principal: { preferred_username: 'ivr' } } : { valid: false, reason: 'bad key' }) },
    });
    await adapter.start();
    const url = `ws://127.0.0.1:${adapter.port}/ws/realtime-voice`;
    const connect = () => new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers: { 'x-api-key': 'ok' } });
        ws.once('open', () => resolve(ws));
        ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode })));
        ws.once('error', reject);
    });
    const status = () => new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${adapter.port}/ws/realtime-voice/status`, (res) => {
            let body = '';
            res.on('data', c => { body += c; });
            res.on('end', () => resolve(JSON.parse(body)));
        }).on('error', reject);
    });
    const start = async (ws, event) => {
        const started = nextMessage(ws, m => m.type === 'session.started' || m.type === 'error');
        ws.send(JSON.stringify({ type: 'session.start', ...event }));
        return started;
    };
    return { adapter, realtime, opened, connect, status, start };
}

describe('Llamada PBX / WhatsApp: what the client is told to send and play', () => {
    let gw, logSpies;
    beforeAll(async () => {
        logSpies = ['log', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
        gw = await startGateway({ config: { sessionDefaults: { voice: 'marin', transcriptionLanguage: 'es', inputSampleRate: 16000, outputSampleRate: 16000 } } });
    });
    afterAll(async () => { await gw.adapter.stop(); logSpies.forEach(s => s.mockRestore()); });

    test('Llamada PBX (G.711): session.started says 8 kHz both ways and the provider gets G.711, whatever the PCM defaults', async () => {
        const ws = await gw.connect();
        const started = await gw.start(ws, { sessionId: 'pbx-1', audioFormat: 'g711_ulaw' });
        expect(started).toMatchObject({ type: 'session.started', sessionId: 'pbx-1', inputAudioFormat: 'g711_ulaw', outputAudioFormat: 'g711_ulaw', expectedInputSampleRate: 8000, expectedOutputSampleRate: 8000 });
        expect(gw.opened.at(-1).options).toMatchObject({ inputAudioFormat: 'g711_ulaw', outputAudioFormat: 'g711_ulaw', voice: 'marin', transcriptionLanguage: 'es' });
        ws.close();
    });

    test('Llamada de WhatsApp (PCM): session.started carries the deployment PCM rate; a rate in session.start wins', async () => {
        let ws = await gw.connect();
        expect(await gw.start(ws, { sessionId: 'wa-1', audioFormat: 'pcm16' })).toMatchObject({ inputAudioFormat: 'pcm16', expectedInputSampleRate: 16000, expectedOutputSampleRate: 16000 });
        ws.close();
        ws = await gw.connect();
        expect(await gw.start(ws, { sessionId: 'wa-2', inputAudioFormat: 'pcm16', outputAudioFormat: 'g711_alaw', inputSampleRate: 24000 }))
            .toMatchObject({ expectedInputSampleRate: 24000, expectedOutputSampleRate: 8000, outputAudioFormat: 'g711_alaw' });
        ws.close();
    });
});

describe('Deploy con llamada en curso (AiGatewayRealtimeAdapter.stop)', () => {
    let logSpies;
    beforeAll(() => { logSpies = ['log', 'warn', 'error', 'info'].map(m => jest.spyOn(console, m).mockImplementation(() => {})); });
    afterAll(() => logSpies.forEach(s => s.mockRestore()));

    test('Deploy con llamada en curso: the caller is told, new calls are refused with 503, and stop() ends as soon as the call does (before drainTimeoutMs)', async () => {
        const gw = await startGateway({ drainTimeoutMs: 5000 });
        const ws = await gw.connect();
        const started = await gw.start(ws, { sessionId: 'call-1' });
        expect(started.type).toBe('session.started');

        const closing = nextMessage(ws, m => m.type === 'session.closing');
        const t0 = Date.now();
        const stopped = gw.adapter.stop();
        expect(await closing).toEqual({ type: 'session.closing', reason: 'shutdown', sessionId: 'call-1' });
        expect(await gw.status()).toEqual({ activeSessions: 1, draining: true }); // readiness for the HPA / ingress
        await expect(gw.connect()).rejects.toMatchObject({ status: 503 });

        // the call goes on while draining: audio still reaches the provider
        ws.send(JSON.stringify({ type: 'audio.input', audio: 'AAAA' }));
        await new Promise(r => setTimeout(r, 50));
        expect(gw.opened[0].session.send).toHaveBeenCalledWith({ type: 'audio.input', audio: 'AAAA' });

        ws.send(JSON.stringify({ type: 'session.close' })); // the caller hangs up
        await stopped;
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(gw.opened[0].session.close).toHaveBeenCalled();
    });

    test('Deploy con llamada en curso: a call still open at drainTimeoutMs is ended (close 1000 "shutdown") and its provider session closed', async () => {
        const gw = await startGateway({ drainTimeoutMs: 100 });
        const ws = await gw.connect();
        await gw.start(ws, { sessionId: 'call-2' });
        const closed = new Promise(r => ws.once('close', (code, reason) => r({ code, reason: reason.toString() })));
        await gw.adapter.stop();
        expect(await closed).toEqual({ code: 1000, reason: 'shutdown' });
        expect(gw.opened[0].session.close).toHaveBeenCalled();
        expect(gw.realtime.activeSessions).toBe(0);
    });
});
