// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const fs = require('fs');
const NetworkGuard = require('../../application/core/security/NetworkGuard.js');

/**
 * TransportSecurity — what the HTTP, HTTP+SSE and WebSocket transports share for
 * TLS/mTLS options and the client's network identity (address behind an
 * optional trusted proxy, client certificate) checked against the NetworkGuard.
 *
 *   transports:
 *     http:
 *       tls:
 *         cert: /etc/tls/tls.crt          # a file path, or the PEM itself ($VAR)
 *         key:  /etc/tls/tls.key
 *         ca:   /etc/tls/ca.crt           # client CA → mTLS
 *         requestCert: true               # ask for a client certificate
 *         rejectUnauthorized: true        # and refuse clients without a valid one
 */
const pem = (v) => (typeof v === 'string' && !v.includes('-----BEGIN') ? fs.readFileSync(v) : v);

module.exports = {
    /** transports.<t>.tls → Node/Hapi TLS options, or null. */
    tlsOptions(tls) {
        if (!tls || !tls.cert || !tls.key) return null;
        const out = { cert: pem(tls.cert), key: pem(tls.key) };
        if (tls.ca) out.ca = pem(tls.ca);
        if (tls.requestCert !== undefined) out.requestCert = tls.requestCert === true;
        if (tls.rejectUnauthorized !== undefined) out.rejectUnauthorized = tls.rejectUnauthorized !== false;
        else if (out.requestCert) out.rejectUnauthorized = true;
        return out;
    },

    /** The client certificate of a TLS socket (audit: metadata.host.clientCert), or null. */
    clientCert(socket) {
        const cert = typeof socket?.getPeerCertificate === 'function' ? socket.getPeerCertificate() : null;
        if (!cert || !cert.subject) return null;
        return { subject: cert.subject.CN ?? null, san: cert.subjectaltname ?? null, fingerprint256: cert.fingerprint256 ?? null, authorized: socket.authorized === true };
    },

    /**
     * Client address: the socket's, or X-Forwarded-For only behind a trusted proxy (guard.clientIp).
     * Without a guard (an adapter built by hand) there is no trusted proxy: the socket's address —
     * a client-supplied X-Forwarded-For would let any caller choose the address the audit records.
     */
    clientIp(guard, socketAddress, headers) {
        if (guard) return guard.clientIp(socketAddress, headers);
        return socketAddress ?? null;
    },

    /**
     * Global allow-list, then authentication, then the caller's Tenant allow-list.
     * @returns {Promise<{ valid: boolean, status?: number, reason?: string, principal?: object }>}
     */
    async authenticate(guard, authenticate, { socketAddress, headers }) {
        const ip = guard ? guard.clientIp(socketAddress, headers) : null;
        if (guard) {
            const g = guard.checkGlobal(ip);
            if (!g.allowed) return { valid: false, status: 403, code: g.code, reason: g.reason };
        }
        const result = await authenticate(headers);
        if (!result.valid || !guard) return result;
        const t = await guard.checkTenant(ip, NetworkGuard.usernameOf(result.principal));
        return t.allowed ? result : { valid: false, status: 403, code: t.code, reason: t.reason };
    },
};
