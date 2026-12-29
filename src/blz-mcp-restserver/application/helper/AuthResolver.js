// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../../blz-ai-gateway/application/helper/Log.js').get('AuthResolver');

/**
 * AuthResolver
 *
 * Resolves authentication headers with the following priority:
 *   1. __auth_* arguments in the tool call   (all transports)
 *   2. `_meta.authorization` of the MCP request — the original caller's own
 *      bearer, forwarded per call by the AI Gateway (`propagateAuth`); only
 *      for services with no auth type or `type: 'bearer'` (an apikey/basic
 *      backend keeps its own credential). McpRestServer passes it only from a
 *      caller in `trustedCallerUsernames` (see _trustedCallerAuthorization)
 *   3. HTTP headers from the caller           (HTTP/SSE, WebSocket)
 *   4. Environment variables                  (stdio primary, others fallback)
 *   5. Credentials stored in service config   (DB)
 *
 * Sources 1–3 come from the caller and are only propagated when they are
 * valid for the service: well formed (no empty token/user/value, a Basic
 * value that decodes to `user:password`) and of the service's auth type
 * (a bearer for a `bearer` service, a Basic for a `basic` one, the configured
 * header for an `apikey` one; anything for a service with no auth type).
 * An empty or non-matching caller credential is ignored, so the next source
 * — ultimately the one configured in the service — is used.
 *
 * If a service has an auth type configured but no credentials can be resolved
 * from any source, an AUTH_MISSING_CREDENTIALS error is thrown.
 *
 * Service auth config shape (stored in MongoDB):
 *   Bearer  : { type: 'bearer',  token?: string, tokenEnv?: string }
 *   Basic   : { type: 'basic',   username?: string, password?: string, usernameEnv?: string, passwordEnv?: string }
 *   API Key : { type: 'apikey',  header: string, value?: string, valueEnv?: string }
 *
 * Runtime args (tool call arguments prefixed with __auth_):
 *   Bearer  : { __auth_token: 'xxx' }
 *   Basic   : { __auth_username: 'u', __auth_password: 'p' }
 *   API Key : { __auth_apikey_header: 'X-Api-Key', __auth_apikey_value: 'xxx' }
 */
module.exports = class AuthResolver {

  /**
   * Resolves auth headers and strips __auth_* keys from tool args.
   *
   * @param {object|null} serviceAuth  - auth config stored in the service (may be null)
   * @param {object}      args         - raw tool call arguments (may contain __auth_*)
   * @param {object}      headers      - incoming HTTP headers (empty for stdio)
   * @param {object}      [opts]
   * @param {string}      [opts.callerAuthorization] - `_meta.authorization` of the MCP request
   * @returns {{ authHeaders: object, cleanArgs: object }}
   */
  resolve(serviceAuth, args = {}, headers = {}, { callerAuthorization = null } = {}) {
    const { runtimeAuth, cleanArgs } = this._extractFromArgs(args);

    const authHeaders =
      this._fromArgs(serviceAuth, runtimeAuth)                ||  // 1. __auth_* in tool args
      this._fromCallerMeta(serviceAuth, callerAuthorization)  ||  // 2. _meta.authorization (caller's token)
      this._fromHeaders(serviceAuth, headers)                 ||  // 3. HTTP/WS caller headers
      this._fromEnv(serviceAuth)                              ||  // 4. environment variables
      this._fromServiceConfig(serviceAuth);                       // 5. DB config (throws if type set but creds missing)

    return { authHeaders, cleanArgs };
  }

  // ─── 0. Extract __auth_* from args ───────────────────────────────────────

  _extractFromArgs(args) {
    const runtimeAuth = {};
    const cleanArgs   = {};

    for (const [k, v] of Object.entries(args)) {
      if (k.startsWith('__auth_')) {
        runtimeAuth[k.slice(7)] = v;   // '__auth_token' → 'token'
      } else {
        cleanArgs[k] = v;
      }
    }

    return {
      runtimeAuth: Object.keys(runtimeAuth).length ? runtimeAuth : null,
      cleanArgs
    };
  }

  // ─── 1. From tool call args ───────────────────────────────────────────────

  _fromArgs(serviceAuth, runtimeAuth) {
    if (!runtimeAuth) return null;
    const type = serviceAuth?.type;

    // Bearer
    const token = this._str(runtimeAuth.token);
    if (token && !/\s/.test(token) && this._accepts(type, 'bearer')) {
      return { Authorization: `Bearer ${token}` };
    }

    // Basic
    const username = this._str(runtimeAuth.username);
    const password = typeof runtimeAuth.password === 'string' ? runtimeAuth.password : '';
    if (username && password && !username.includes(':') && this._accepts(type, 'basic')) {
      const b64 = Buffer.from(`${username}:${password}`).toString('base64');
      return { Authorization: `Basic ${b64}` };
    }

    // API Key — for an apikey service, only its own header
    const header = this._str(runtimeAuth.apikey_header);
    const value  = this._str(runtimeAuth.apikey_value);
    if (header && value && this._accepts(type, 'apikey') && (type !== 'apikey' || this._sameHeader(header, serviceAuth.header))) {
      return { [type === 'apikey' ? serviceAuth.header : header]: value };
    }

    if (Object.values(runtimeAuth).some(v => this._str(v))) {
      log.warn(`__auth_* credential ignored: empty, malformed or not of the service's auth type ("${type || 'none'}")`);
    }
    return null;
  }

  // ─── 2. From the MCP request's _meta.authorization ───────────────────────

  _fromCallerMeta(serviceAuth, callerAuthorization) {
    const value = this._str(callerAuthorization);
    if (!this._isBearer(value)) return null;
    if (!this._accepts(serviceAuth?.type, 'bearer')) return null;
    return { Authorization: value };
  }

  // ─── 3. From HTTP caller headers (HTTP/SSE and WebSocket) ────────────────

  _fromHeaders(serviceAuth, headers) {
    if (!serviceAuth?.type) return null;

    const authHeader = this._str(headers['authorization'] || headers['Authorization']);

    switch (serviceAuth.type) {
      case 'bearer':
        if (this._isBearer(authHeader)) return { Authorization: authHeader };
        break;

      case 'basic':
        if (this._isBasic(authHeader)) return { Authorization: authHeader };
        break;

      case 'apikey': {
        if (!serviceAuth.header) break;
        const match = Object.entries(headers).find(([k]) => this._sameHeader(k, serviceAuth.header));
        const value = this._str(Array.isArray(match?.[1]) ? match[1][0] : match?.[1]);
        if (value) return { [serviceAuth.header]: value };
        break;
      }
    }

    return null;
  }

  // ─── 4. From environment variables (primary for stdio) ───────────────────

  _fromEnv(serviceAuth) {
    if (!serviceAuth?.type) return null;

    switch (serviceAuth.type) {
      case 'bearer': {
        if (!serviceAuth.tokenEnv) return null;
        const token = process.env[serviceAuth.tokenEnv];
        if (token) return { Authorization: `Bearer ${token}` };
        break;
      }

      case 'basic': {
        if (!serviceAuth.usernameEnv && !serviceAuth.passwordEnv) return null;
        const username = process.env[serviceAuth.usernameEnv];
        const password = process.env[serviceAuth.passwordEnv];
        if (username && password) {
          const b64 = Buffer.from(`${username}:${password}`).toString('base64');
          return { Authorization: `Basic ${b64}` };
        }
        break;
      }

      case 'apikey': {
        if (!serviceAuth.valueEnv) return null;
        const value = process.env[serviceAuth.valueEnv];
        if (value && serviceAuth.header) return { [serviceAuth.header]: value };
        break;
      }
    }

    return null;
  }

  // ─── 5. From service config in DB (throws if type set but creds missing) ─

  _fromServiceConfig(serviceAuth) {
    // No auth configured at all → ok, proceed without auth headers
    if (!serviceAuth?.type) return {};

    switch (serviceAuth.type) {
      case 'bearer': {
        if (!serviceAuth.token)
          throw this._missingCredsError('bearer', 'token not found in args, headers, env or service config');
        return { Authorization: `Bearer ${serviceAuth.token}` };
      }

      case 'basic': {
        if (!serviceAuth.username || !serviceAuth.password)
          throw this._missingCredsError('basic', 'username/password not found in args, headers, env or service config');
        const b64 = Buffer.from(`${serviceAuth.username}:${serviceAuth.password}`).toString('base64');
        return { Authorization: `Basic ${b64}` };
      }

      case 'apikey': {
        if (!serviceAuth.header || !serviceAuth.value)
          throw this._missingCredsError('apikey', 'header/value not found in args, headers, env or service config');
        return { [serviceAuth.header]: serviceAuth.value };
      }

      default:
        throw this._missingCredsError(serviceAuth.type, 'unknown auth type');
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** Trimmed string, or '' for anything that is not a string. */
  _str(v) {
    return typeof v === 'string' ? v.trim() : '';
  }

  /** A caller credential of `kind` fits a service with no auth type or of that same type. */
  _accepts(serviceType, kind) {
    return !serviceType || serviceType === kind;
  }

  /** `Bearer <token>` with a single non-empty token. */
  _isBearer(value) {
    return /^Bearer\s+\S+$/i.test(value);
  }

  /** `Basic <base64>` that decodes to `user:password` with both parts non-empty. */
  _isBasic(value) {
    const m = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(value);
    if (!m) return false;
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    return i > 0 && i < decoded.length - 1;
  }

  _sameHeader(a, b) {
    return typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
  }

  _missingCredsError(type, detail) {
    const err = new Error(`[AuthResolver] Auth type "${type}" configured but credentials missing — ${detail}`);
    err.code  = 'AUTH_MISSING_CREDENTIALS';
    return err;
  }
};