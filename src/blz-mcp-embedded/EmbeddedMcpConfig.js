// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * EmbeddedMcpConfig — builds the canonical config of a generated system's
 * embedded MCP server from
 * its three sources, lowest precedence first:
 *
 *   1. BuildConfig  — the system's flat `mcp*` fields (config.json, or the
 *                     `blz_<System>_mcp*` env vars BlzConfig passes through).
 *   2. Inline       — `blz_<System>_mcpConfig` (→ config.mcpConfig) or, failing
 *                     that, `BLZ_MCP_CONFIG`: the whole YAML or JSON document.
 *   3. File         — `blz_<System>_mcpConfigFile` (→ config.mcpConfigFile) or,
 *                     failing that, `BLZ_MCP_CONFIG_FILE`: path to a YAML/JSON
 *                     file, typically mounted from a ConfigMap volume.
 *   4. Port vars    — `blz_<System>_mcpHttpPort`, `_mcpHttpSsePort`, `_mcpWsPort`:
 *                     the port of one transport, like `blz_<System>_port` for
 *                     the REST port. Each one overrides that transport's port
 *                     (adding the transport if it wasn't configured) and, unless
 *                     a source set `enabled: false`, turns the server on; the
 *                     value `false` (or `off`) turns that transport off.
 *   5. Host var     — `blz_<System>_mcpHost`: the host every active transport
 *                     listens on (e.g. 0.0.0.0), over any per-transport host.
 *
 * Sources are deep-merged (objects merge, everything else replaces), so
 * `transports` merges per transport: a file can change only
 * `transports.webSocket.port` and keep everything else from the build.
 *
 * Environment variables, per source convention:
 *   - BuildConfig values: only `${VAR}` (a bare "$" stays literal, e.g. a
 *     password "abc$123") — same rule as BuildConfig `parameters`.
 *   - Inline / file YAML: `$VAR` and `${VAR}` — same rule as the
 *     bee-mcp-restserver YAML these documents are modeled on.
 *
 * Canonical output:
 *   {
 *     enabled:        boolean,
 *     server:         { timeout? },
 *     telemetry?:     { adapter, serviceName, ... },
 *     authentication?:{ adapter, ... },              // Auth A — inbound
 *     security:       { trustedCallerUsernames: string[] },
 *     service:        { auth?: {type, value}, gatewayPrefix? },  // Auth B — loopback
 *     transports:     { http?|httpSse?|webSocket?: { host, port, ... } }  // active ones only
 *   }
 */

const fs   = require('fs');
const yaml = require('js-yaml');
const Helpers = require('@blazedpath/commons').Helpers;
const { resolveTransports, TRANSPORT_KEYS } = require('../blz-ai-gateway/infraestructure/build/McpServerTransportsStarter.js');

/** Protocol labels accepted in list form → canonical transport key. Case-insensitive. */
const PROTOCOL_KEYS = {
    'http':      'http',
    'http sse':  'httpSse',
    'httpsse':   'httpSse',
    'sse':       'httpSse',
    'ws':        'webSocket',
    'websocket': 'webSocket',
};

/**
 * Order in which transports without an explicit port get one from the base
 * port (base, base+1, ...). httpSse before webSocket keeps the pre-existing
 * embedded behavior: a lone transport lands on the base, sse+websocket on
 * base and base+1. http is new, so it goes last.
 */
const DEFAULT_PORT_ORDER = ['httpSse', 'webSocket', 'http'];

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const tag = '[EmbeddedMcpConfig]';

/** Values coming through env vars may be JSON-stringified objects/arrays. */
function parseMaybeJson(value, field) {
    if (typeof value !== 'string') return value;
    const v = value.trim();
    if (!v) return undefined;
    if (v[0] !== '{' && v[0] !== '[') return value;
    try { return JSON.parse(v); }
    catch (err) { throw new Error(`${tag} ${field} is not valid JSON: ${err.message}`); }
}

function toBoolean(value) {
    if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
    return value === true;
}

/**
 * Normalizes a transports value to the map form `{ http?, httpSse?, webSocket? }`.
 * Accepts:
 *   - map form (YAML)                       { httpSse: { port: 8081 } }
 *   - list form (BuildConfig / UI)          [{ protocol: 'Http SSE', port: 8081, host? }]
 *   - legacy list of names                  ['sse', 'websocket']
 *   - any of the above JSON-stringified     (env var)
 */
function normalizeTransports(value, field = 'transports') {
    value = parseMaybeJson(value, field);
    if (value === undefined || value === null || value === '') return undefined;

    if (typeof value === 'string') value = [value]; // legacy single name (old `mcpTransport`)

    if (isPlainObject(value)) {
        const map = {};
        for (const [key, cfg] of Object.entries(value)) {
            if (!TRANSPORT_KEYS.includes(key))
                throw new Error(`${tag} ${field}.${key} is not a transport (expected one of ${TRANSPORT_KEYS.join(', ')})`);
            map[key] = cfg === null || cfg === undefined || cfg === true ? {} : cfg;
        }
        return map;
    }

    if (!Array.isArray(value)) throw new Error(`${tag} ${field} must be a list or an object`);

    const map = {};
    for (const item of value) {
        const entry = typeof item === 'string' ? { protocol: item } : item;
        if (!isPlainObject(entry)) throw new Error(`${tag} ${field}: invalid entry ${JSON.stringify(item)}`);
        const { protocol, ...rest } = entry;
        const key = PROTOCOL_KEYS[String(protocol ?? '').trim().toLowerCase()];
        if (!key) throw new Error(`${tag} ${field}: unknown protocol "${protocol}" (expected Http, Http SSE or WS)`);
        if (map[key]) throw new Error(`${tag} ${field}: protocol "${protocol}" appears more than once`);
        map[key] = rest;
    }
    return map;
}

function normalizeUsernames(value) {
    value = parseMaybeJson(value, 'trustedCallerUsernames');
    const list = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
    return list.map(x => String(x).trim()).filter(Boolean);
}

/** Recursively applies `fn` to every string of a plain JSON-like structure. */
function mapStrings(value, fn) {
    if (typeof value === 'string') return fn(value);
    if (Array.isArray(value)) return value.map(v => mapStrings(v, fn));
    if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
    return value;
}

/** Deep merge: plain objects merge key by key, anything else replaces; undefined never overrides. */
function deepMerge(target, source) {
    if (!isPlainObject(source)) return source === undefined ? target : source;
    const out = isPlainObject(target) ? { ...target } : {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue;
        out[key] = deepMerge(out[key], value);
    }
    return out;
}

/** Drops undefined keys so they don't show up in the merged result. */
function compact(obj) {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

// ─── Sources ──────────────────────────────────────────────────────────────────

/** Source 1 — the BuildConfig's flat `mcp*` fields, as found on the system config. */
const BUILD_CONFIG_FIELDS = ['enableMcpServer', 'mcpAuth', 'mcpGatewayPrefix', 'mcpAuthentication', 'mcpTelemetry',
    'mcpTrustedCallerUsernames', 'mcpTransports', 'mcpTransport'];

function fromBuildConfig(systemConfig, env) {
    const picked = Object.fromEntries(BUILD_CONFIG_FIELDS.filter(f => systemConfig[f] !== undefined).map(f => [f, systemConfig[f]]));
    const c = mapStrings(picked, v => Helpers.resolveBracedEnv(v, env));
    const auth   = parseMaybeJson(c.mcpAuth, 'mcpAuth');
    const prefix = c.mcpGatewayPrefix || undefined;
    return compact({
        enabled:        c.enableMcpServer === undefined ? undefined : toBoolean(c.enableMcpServer),
        authentication: parseMaybeJson(c.mcpAuthentication, 'mcpAuthentication') || undefined,
        telemetry:      parseMaybeJson(c.mcpTelemetry, 'mcpTelemetry') || undefined,
        security:       c.mcpTrustedCallerUsernames === undefined ? undefined
                        : { trustedCallerUsernames: normalizeUsernames(c.mcpTrustedCallerUsernames) },
        service:        (auth || prefix) ? compact({ auth: auth || undefined, gatewayPrefix: prefix }) : undefined,
        transports:     normalizeTransports(c.mcpTransports ?? c.mcpTransport, 'mcpTransports'),
    });
}

/** Parses a whole config document (YAML is a superset of JSON). */
function parseDocument(text, origin) {
    if (isPlainObject(text)) return text;
    let doc;
    try { doc = yaml.load(String(text)); }
    catch (err) { throw new Error(`${tag} ${origin} is not valid YAML/JSON: ${err.message}`); }
    if (doc === undefined || doc === null) return {};
    if (!isPlainObject(doc)) throw new Error(`${tag} ${origin} must be a YAML/JSON object`);
    return doc;
}

/** Normalizes a parsed inline/file document and resolves its $VAR / ${VAR}. */
function fromDocument(doc, origin, env) {
    const resolved = mapStrings(doc, v => Helpers.resolveEnv(v, env));
    const out = { ...resolved };
    if ('transports' in out) out.transports = normalizeTransports(out.transports, `${origin} transports`);
    if (out.security && 'trustedCallerUsernames' in out.security)
        out.security = { ...out.security, trustedCallerUsernames: normalizeUsernames(out.security.trustedCallerUsernames) };
    if ('enabled' in out) out.enabled = toBoolean(out.enabled);
    return out;
}

/** Source 2 — inline document in an env var. */
function fromInline(systemConfig, env) {
    // The raw env var is preferred over config.mcpConfig: BlzConfig has already
    // substituted its ${VAR}s there, and a substituted value containing "$"
    // (e.g. a password "abc$123") would then be re-read as a $VAR below.
    const ownName = `blz_${systemConfig.name}_mcpConfig`;
    const own = env[ownName] ?? systemConfig.mcpConfig;
    const [value, origin] = (own !== undefined && own !== null && own !== '')
        ? [own, ownName]
        : [env.BLZ_MCP_CONFIG, 'BLZ_MCP_CONFIG'];
    if (value === undefined || value === null || value === '') return {};
    return fromDocument(parseDocument(value, origin), origin, env);
}

/** Source 3 — document in a (mounted) file. */
function fromFile(systemConfig, env) {
    const ownName = `blz_${systemConfig.name}_mcpConfigFile`;
    const own = env[ownName] ?? systemConfig.mcpConfigFile;
    const [filePath, origin] = own
        ? [own, ownName]
        : [env.BLZ_MCP_CONFIG_FILE, 'BLZ_MCP_CONFIG_FILE'];
    if (!filePath) return {};
    let text;
    try { text = fs.readFileSync(filePath, 'utf8'); }
    catch (err) { throw new Error(`${tag} ${origin} points to "${filePath}", which can't be read: ${err.message}`); }
    return fromDocument(parseDocument(text, `"${filePath}"`), `"${filePath}"`, env);
}

/** Source 4 — one env var per transport port: blz_<System>_mcpHttpPort / _mcpHttpSsePort / _mcpWsPort. */
const PORT_VARS = { mcpHttpPort: 'http', mcpHttpSsePort: 'httpSse', mcpWsPort: 'webSocket' };

function fromPortVars(systemConfig, env) {
    const transports = {};
    for (const [field, key] of Object.entries(PORT_VARS)) {
        const name = `blz_${systemConfig.name}_${field}`;
        let value = env[name] ?? systemConfig[field];
        if (value === undefined || value === null) continue;
        value = Helpers.resolveBracedEnv(String(value), env).trim();
        if (value === '') continue;
        if (['false', 'off'].includes(value.toLowerCase())) { transports[key] = { enabled: false }; continue; }
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw new Error(`${tag} ${name} must be a port number (1-65535), "false" or "off", not "${value}"`);
        transports[key] = { enabled: true, port };
    }
    return Object.keys(transports).length ? { transports } : {};
}

/** Source 5 — blz_<System>_mcpHost: the listen host of every active transport. */
function hostVar(systemConfig, env) {
    const name = `blz_${systemConfig.name}_mcpHost`;
    let value = env[name] ?? systemConfig.mcpHost;
    if (value === undefined || value === null) return undefined;
    value = Helpers.resolveBracedEnv(String(value), env).trim();
    if (value === '') return undefined;
    if (/\s|\/|:\d+$/.test(value) && !value.includes('::'))
        throw new Error(`${tag} ${name} must be a host name or IP address (no scheme, path or port), not "${value}"`);
    return value;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * @param {object} systemConfig - The system's config (BlzConfig.getConfig(), or the
 *   object that the development servers build): `name`, `port`, and the `mcp*` fields.
 * @param {object} [opts]
 * @param {object} [opts.env=process.env]
 * @param {number} [opts.restPort]  - The system's REST port. Defaults to `systemConfig.port`.
 * @returns {object} Canonical config (see file header). When `enabled` is false,
 *   `transports` is still resolved but not validated against ports.
 * @throws {Error} Unreadable/invalid inline or file document, unknown protocol,
 *   invalid or duplicated port, or a transport on the REST port.
 */
function loadEmbeddedMcpConfig(systemConfig = {}, { env = process.env, restPort } = {}) {
    const portVars = fromPortVars(systemConfig, env);
    const merged = [fromBuildConfig(systemConfig, env), fromInline(systemConfig, env), fromFile(systemConfig, env), portVars]
        .reduce((acc, src) => deepMerge(acc, src), {});
    // A transport port set through its env var turns the server on, unless a source said enabled: false.
    if (merged.enabled === undefined && Object.values(portVars.transports ?? {}).some(t => t.enabled !== false))
        merged.enabled = true;

    const config = {
        ...merged,
        enabled:    merged.enabled === true,
        server:     merged.server ?? {},
        security:   { ...(merged.security ?? {}), trustedCallerUsernames: merged.security?.trustedCallerUsernames ?? [] },
        service:    merged.service ?? {},
        transports: merged.transports ?? {},
    };
    if (!config.enabled) return config;

    // Active transports only; none configured → httpSse alone (pre-existing default).
    const active = Object.fromEntries(Object.entries(config.transports)
        .filter(([, t]) => !(t && (t.enabled === false || t.enabled === 'false'))));
    if (!Object.keys(active).length) active.httpSse = {};

    // blz_<System>_mcpHost wins over the host of each transport.
    const host = hostVar(systemConfig, env);
    if (host) for (const k of Object.keys(active)) active[k] = { ...active[k], host };

    // Transports without a port get one from the base, positionally (see DEFAULT_PORT_ORDER).
    // Only an absent port counts: '' (e.g. an unset $VAR) is a config error, not "derive one".
    const rest = Number(restPort ?? systemConfig.port);
    const needsPort = DEFAULT_PORT_ORDER.filter(k => active[k] && active[k].port == null);
    if (needsPort.length) {
        const declaredBase = Number(Helpers.resolveBracedEnv(String(systemConfig.mcpServerPort ?? ''), env));
        const base = declaredBase || (rest ? rest + 1000 : NaN);
        if (!base) throw new Error(`${tag} transports.${needsPort[0]} has no port, and there is no mcpServerPort or REST port to derive one from`);
        const order = DEFAULT_PORT_ORDER.filter(k => active[k]);
        for (const k of needsPort) active[k] = { ...active[k], port: base + order.indexOf(k) };
    }

    // Same validation the starter applies (range, duplicates), plus the REST port.
    const resolved = resolveTransports(active);
    config.transports = Object.fromEntries(resolved.map(({ key, host, port, cfg }) => [key, { ...cfg, host, port }]));
    for (const { key, port } of resolved)
        if (rest && port === rest) throw new Error(`${tag} transports.${key} uses port ${port}, which is the system's REST port`);

    return config;
}

module.exports = { loadEmbeddedMcpConfig, normalizeTransports, deepMerge };
