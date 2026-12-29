// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const net = require('net');

/**
 * NetworkGuard — IP allow-lists: a global one (`security.allowedCidrs`, checked
 * before authentication) and one per Tenant (`Tenant.network.allowedCidrs`, checked after,
 * once the caller is known). IPv4 and IPv6 CIDRs, with Node's own net.BlockList.
 *
 * The client address is the socket's. `X-Forwarded-For` is honoured ONLY with
 * `security.trustProxy: true` (the gateway behind a proxy that sets it) — otherwise any
 * client could claim an allowed address. With trustProxy the LAST entry is used (the one
 * the trusted proxy appended), or the Nth from the end with `trustProxy: N` hops.
 *
 * Denials: { allowed: false, code: 'IP_NOT_ALLOWED' } → transports answer 403.
 */
class NetworkGuard {

    /**
     * @param {object} opts
     * @param {string[]} [opts.allowedCidrs]  - global allow-list (empty = everyone)
     * @param {boolean|number} [opts.trustProxy=false]
     * @param {(username: string) => Promise<object|null>} [opts.tenantLookup] - the caller's Tenant
     */
    constructor({ allowedCidrs = [], trustProxy = false, tenantLookup = null, ttlMs = 60000, now = Date.now } = {}) {
        this._global = allowedCidrs?.length ? NetworkGuard.blockList(allowedCidrs, 'security.allowedCidrs') : null;
        this._hops = trustProxy === true ? 1 : Number.isInteger(trustProxy) && trustProxy > 0 ? trustProxy : 0;
        this._tenantLookup = tenantLookup;
        this._ttlMs = ttlMs;
        this._now = now;
        this._cache = new Map(); // username → { list: BlockList|null, expires }
    }

    /** @throws {Error} 400 on an invalid CIDR. */
    static blockList(cidrs, where = 'allowedCidrs') {
        const list = new net.BlockList();
        for (const cidr of cidrs) {
            const [address, bits] = String(cidr).trim().split('/');
            const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
            const prefix = bits === undefined ? (family === 'ipv4' ? 32 : 128) : Number(bits);
            if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 'ipv4' ? 32 : 128)) {
                throw Object.assign(new Error(`${where}: "${cidr}" is not a valid CIDR`), { httpStatus: 400, code: 'INVALID_CIDR' });
            }
            list.addSubnet(address, prefix, family);
        }
        return list;
    }

    static validate(cidrs) {
        if (!Array.isArray(cidrs)) throw Object.assign(new Error('allowedCidrs must be a list'), { httpStatus: 400, code: 'INVALID_CIDR' });
        NetworkGuard.blockList(cidrs);
        return cidrs.map(c => String(c).trim());
    }

    get enabled() {
        return Boolean(this._global || this._tenantLookup);
    }

    /** Client address from the socket address and headers (X-Forwarded-For only behind a trusted proxy). */
    clientIp(socketAddress, headers = {}) {
        if (this._hops) {
            const xff = String(headers['x-forwarded-for'] ?? '').split(',').map(s => s.trim()).filter(Boolean);
            if (xff.length >= this._hops) return xff[xff.length - this._hops];
        }
        return socketAddress ?? null;
    }

    static _matches(list, ip) {
        if (!ip) return false;
        const address = ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
        const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
        return Boolean(family) && list.check(address, family);
    }

    /** Before authentication. */
    checkGlobal(ip) {
        if (this._global && !NetworkGuard._matches(this._global, ip)) return { allowed: false, code: 'IP_NOT_ALLOWED', reason: `Forbidden: address ${ip ?? 'unknown'} is not allowed` };
        return { allowed: true };
    }

    /** After authentication: the caller's Tenant allow-list, if it has one. */
    async checkTenant(ip, username) {
        if (!this._tenantLookup || !username) return { allowed: true };
        let entry = this._cache.get(username);
        if (!entry || entry.expires <= this._now()) {
            let cidrs = null;
            try { cidrs = (await this._tenantLookup(username))?.network?.allowedCidrs ?? null; } catch { cidrs = null; }
            let list = null;
            try { list = cidrs?.length ? NetworkGuard.blockList(cidrs) : null; } catch { list = new net.BlockList(); } // invalid stored list: deny
            entry = { list, expires: this._now() + this._ttlMs };
            this._cache.set(username, entry);
            if (this._cache.size > 50000) this._cache.delete(this._cache.keys().next().value);
        }
        if (entry.list && !NetworkGuard._matches(entry.list, ip)) return { allowed: false, code: 'IP_NOT_ALLOWED', reason: `Forbidden: address ${ip ?? 'unknown'} is not allowed for this tenant` };
        return { allowed: true };
    }

    static usernameOf(principal) {
        return principal?.preferred_username ?? principal?.username ?? principal?.sub ?? null;
    }

    invalidate() {
        this._cache.clear();
    }
}

module.exports = NetworkGuard;
