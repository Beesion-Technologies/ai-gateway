// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
 
/**
 * application/ports/events/index.js
 *
 * Events port — owned by the application core.
 * Implementation lives in infraestructure/output/events/GatewayEventBus.js.
 *
 * The core only calls emit(). Listeners are attached in server.js after build().
 *
 * Event catalogue:
 *   gateway.llm.called / responded / failed
 *   gateway.tool.called / completed / denied / failed
 *   gateway.task.received / completed / failed / blocked
 *   gateway.agent.delegated / returned
 *   gateway.approval.granted / rejected
 *   gateway.auth.denied
 *   listener.error   { event, err, context }
 */
module.exports = class IGatewayEventBus {
    emit(event, context) {}
    on(event, listener)  {}
    off(event, listener) {}
    removeAllListeners() {}
}