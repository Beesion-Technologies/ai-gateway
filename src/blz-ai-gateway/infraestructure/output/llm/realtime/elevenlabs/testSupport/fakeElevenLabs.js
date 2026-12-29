// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Stand-ins for ElevenLabs, for tests only: its Conversational AI WebSocket (a real WebSocket
 * server speaking its protocol) and its REST API (voice of an agent, text-to-speech).
 */
const http = require('http');
const { WebSocketServer } = require('ws');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, description, timeoutMs = 1500) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        if (predicate()) return;
        await wait(5);
    }
    throw new Error(`Timed out waiting for: ${description}`);
}

async function startFakeElevenLabs() {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    const fake = { received: [], socket: null, url: null, headers: null, closed: false };
    server.on('connection', (socket, request) => {
        fake.socket = socket;
        fake.url = request.url;
        fake.headers = request.headers;
        fake.closed = false;
        socket.on('message', (raw) => fake.received.push(JSON.parse(raw.toString())));
        socket.on('close', () => { fake.closed = true; });
    });
    await new Promise((resolve) => server.on('listening', resolve));
    fake.port = server.address().port;
    fake.wsUrl = `ws://127.0.0.1:${fake.port}/v1/convai/conversation`;
    fake.send = (payload) => fake.socket.send(JSON.stringify(payload));
    fake.ofType = (type) => fake.received.filter((m) => m.type === type);
    fake.close = () => new Promise((resolve) => {
        server.clients.forEach((client) => client.terminate());
        server.close(resolve);
    });
    return fake;
}

async function startFakeElevenLabsRest({ voiceId = 'voice1234567890abcdef', ttsBytes = 1600, fail = false, delayMs = 0 } = {}) {
    const rest = { requests: [], fail, delayMs, voiceId, ttsBytes };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
            rest.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            setTimeout(() => {
                if (rest.fail) { res.writeHead(500); res.end('boom'); return; }
                if (req.method === 'GET' && req.url.startsWith('/v1/convai/agents/')) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ conversation_config: { tts: { voice_id: rest.voiceId } } }));
                    return;
                }
                if (req.method === 'POST' && req.url.startsWith('/v1/text-to-speech/')) {
                    res.writeHead(200, { 'Content-Type': 'audio/basic' });
                    res.end(Buffer.alloc(rest.ttsBytes, 0xff));
                    return;
                }
                res.writeHead(404);
                res.end();
            }, rest.delayMs);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    rest.url = `http://127.0.0.1:${server.address().port}`;
    rest.close = () => new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
    });
    return rest;
}

module.exports = { startFakeElevenLabs, startFakeElevenLabsRest, until, wait };
