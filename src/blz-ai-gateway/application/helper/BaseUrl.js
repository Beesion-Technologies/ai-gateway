// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Base URL of a provider key (TenantService.setLlmKeyBaseUrl, aiCredentials[].baseUrl): https only
 * (http for localhost / 127.0.0.1, for local proxies and labs), no credentials in it, no query or
 * fragment. Trailing slashes removed.
 *
 * `allowedHosts` (security.llmBaseUrlAllowedHosts): when set, the host must be one of them — exact
 * (`proxy.acme.com`) or a subdomain wildcard (`*.acme.com`, not acme.com itself). Without it any
 * https host is accepted: whoever manages a Tenant's keys could send its prompts anywhere, so set it
 * where Tenant administrators are not fully trusted.
 * @returns {string|null}
 */
function validateBaseUrl(raw, { allowedHosts = null } = {}) {
    if (raw === undefined || raw === null || raw === '') return null;
    const bad = (why) => Object.assign(new Error(`baseUrl ${why}`), { httpStatus: 400, code: 'INVALID_LLM_KEY' });
    if (typeof raw !== 'string' || raw.length > 500) throw bad('must be a URL string');
    let url;
    try { url = new URL(raw); } catch { throw bad('must be an absolute URL'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw bad('must use https');
    if (url.username || url.password) throw bad('must not contain credentials');
    if (url.search || url.hash) throw bad('must not have a query or fragment');
    if (Array.isArray(allowedHosts) && allowedHosts.length && !hostAllowed(url.hostname, allowedHosts)) {
        throw Object.assign(new Error(`baseUrl host "${url.hostname}" is not allowed (security.llmBaseUrlAllowedHosts)`), { httpStatus: 403, code: 'LLM_BASE_URL_NOT_ALLOWED' });
    }
    return url.toString().replace(/\/+$/, '');
}

function hostAllowed(host, allowed) {
    const h = host.toLowerCase();
    return allowed.some(p => {
        const pattern = String(p).toLowerCase().trim();
        if (pattern.startsWith('*.')) return h.endsWith(pattern.slice(1)) && h.length > pattern.length - 1;
        return h === pattern;
    });
}

/** Validates `security.llmBaseUrlAllowedHosts` at startup. @returns {string[]|null} */
function normalizeAllowedHosts(raw) {
    if (raw === undefined || raw === null) return null;
    if (!Array.isArray(raw) || raw.some(h => typeof h !== 'string' || !/^(\*\.)?[A-Za-z0-9.-]+$/.test(h.trim()) || h.trim().startsWith('*.') && h.trim().length < 4)) {
        throw new Error('[security.llmBaseUrlAllowedHosts] must be a list of host names (proxy.acme.com) or wildcards (*.acme.com)');
    }
    return raw.map(h => h.trim().toLowerCase());
}

module.exports = { validateBaseUrl, normalizeAllowedHosts, hostAllowed };
