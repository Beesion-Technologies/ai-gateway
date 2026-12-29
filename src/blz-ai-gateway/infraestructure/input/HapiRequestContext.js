// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const RequestContext = require('../../application/helper/RequestContext.js');

/**
 * HapiRequestContext — opens a RequestContext for every request of a Hapi
 * server and echoes the correlation id back as `X-Request-Id`.
 *
 * Hapi runs extensions and the handler as separate async steps, so a context
 * entered in an extension would not reach the handler. Instead:
 *   - onRequest picks the correlation id (caller's `X-Request-Id` when it is a
 *     safe token, else a new one) and keeps it on `request.app.correlationId`;
 *   - every route handler registered after install() runs inside
 *     RequestContext.run(), so everything it awaits — and any stream it keeps
 *     writing after returning (SSE) — sees the context;
 *   - onPreResponse adds the header to every response, errors included.
 *
 * Call install() right after creating the server, before registering routes.
 */
module.exports = class HapiRequestContext {

    /**
     * @param {object} server - Hapi server.
     * @param {object} [opts]
     * @param {string} [opts.transport='http'] - Recorded in the context (and in every log line).
     */
    static install(server, { transport = 'http' } = {}) {
        server.ext('onRequest', (request, h) => {
            request.app.correlationId = RequestContext.correlationIdFrom(request.headers?.[RequestContext.HEADER]);
            return h.continue;
        });

        server.ext('onPreResponse', (request, h) => {
            const id = request.app?.correlationId;
            const response = request.response;
            if (id && response) {
                if (response.isBoom) response.output.headers['X-Request-Id'] = id;
                else if (typeof response.header === 'function') response.header('X-Request-Id', id);
            }
            return h.continue;
        });

        const route = server.route.bind(server);
        server.route = (definition) => route(Array.isArray(definition)
            ? definition.map(d => HapiRequestContext._wrap(d, transport))
            : HapiRequestContext._wrap(definition, transport));
    }

    static _wrap(definition, transport) {
        const handler = definition?.handler;
        if (typeof handler !== 'function') return definition;
        return {
            ...definition,
            handler: (request, h) => RequestContext.run({
                correlationId: request.app?.correlationId ?? RequestContext.newCorrelationId(),
                transport,
                route: `${request.method?.toUpperCase()} ${request.route?.path ?? request.path}`,
            }, () => handler(request, h)),
        };
    }
};
