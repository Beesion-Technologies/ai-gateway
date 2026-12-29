// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * AuthResolver
 *
 * Resolves authentication headers with the following priority:
 *   1. __auth_* arguments in the tool call   (all transports)
 *   2. HTTP headers from the caller           (HTTP/SSE, WebSocket)
 *   3. Environment variables                  (stdio primary, others fallback)
 *   4. Credentials stored in service config   (DB)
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
   * @returns {{ authHeaders: object, cleanArgs: object }}
   */
  resolve(serviceAuth, args = {}, headers = {}) {
    const { runtimeAuth, cleanArgs } = this._extractFromArgs(args);

    const authHeaders =
      this._fromArgs(runtimeAuth)             ||  // 1. __auth_* in tool args
      this._fromHeaders(serviceAuth, headers) ||  // 2. HTTP/WS caller headers
      this._fromEnv(serviceAuth)              ||  // 3. environment variables
      this._fromServiceConfig(serviceAuth);       // 4. DB config (throws if type set but creds missing)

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

  _fromArgs(runtimeAuth) {
    if (!runtimeAuth) return null;

    // Bearer
    if (runtimeAuth.token) {
      return { Authorization: `Bearer ${runtimeAuth.token}` };
    }

    // Basic
    if (runtimeAuth.username && runtimeAuth.password) {
      const b64 = Buffer.from(`${runtimeAuth.username}:${runtimeAuth.password}`).toString('base64');
      return { Authorization: `Basic ${b64}` };
    }

    // API Key
    if (runtimeAuth.apikey_header && runtimeAuth.apikey_value) {
      return { [runtimeAuth.apikey_header]: runtimeAuth.apikey_value };
    }

    return null;
  }

  // ─── 2. From HTTP caller headers (HTTP/SSE and WebSocket) ────────────────

  _fromHeaders(serviceAuth, headers) {
    if (!serviceAuth?.type) return null;

    const authHeader = headers['authorization'] || headers['Authorization'] || '';

    switch (serviceAuth.type) {
      case 'bearer':
        if (authHeader.startsWith('Bearer ')) return { Authorization: authHeader };
        break;

      case 'basic':
        if (authHeader.startsWith('Basic ')) return { Authorization: authHeader };
        break;

      case 'apikey': {
        const target = (serviceAuth.header || '').toLowerCase();
        const match  = Object.entries(headers).find(([k]) => k.toLowerCase() === target);
        if (match) return { [serviceAuth.header]: match[1] };
        break;
      }
    }

    return null;
  }

  // ─── 3. From environment variables (primary for stdio) ───────────────────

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

  // ─── 4. From service config in DB (throws if type set but creds missing) ─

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

  _missingCredsError(type, detail) {
    const err = new Error(`[AuthResolver] Auth type "${type}" configured but credentials missing — ${detail}`);
    err.code  = 'AUTH_MISSING_CREDENTIALS';
    return err;
  }
};