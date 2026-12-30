// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Pings the peer of a client WebSocket and terminates the socket when it stops answering: a connection cut
 * without a goodbye (a node that dies, a NAT that forgets it) would otherwise look open for many minutes.
 * @param {import('ws').WebSocket} ws - Already open.
 */
module.exports = function keepWsAlive(ws, { intervalMs = 30000 } = {}) {
    if (typeof ws.ping !== 'function') return;
    let alive = true;
    const timer = setInterval(() => {
        if (!alive) { ws.terminate(); return; }
        alive = false;
        try { ws.ping(); } catch { /* closing */ }
    }, intervalMs);
    timer.unref?.();
    ws.on('pong', () => { alive = true; });
    ws.on('message', () => { alive = true; });
    ws.on('close', () => clearInterval(timer));
};
