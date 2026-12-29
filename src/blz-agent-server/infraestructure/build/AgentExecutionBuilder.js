// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const AgentExecution     = require('../../application/AgentExecution.js');
const AgentServerFactory = require('./AgentServerFactory.js');

module.exports = class AgentExecutionBuilder {

    async build({ executionService, config, factory, telemetry } = {}) {
        const gf               = factory ?? new AgentServerFactory(config);
        const taskRepository   = gf.buildTaskRepository();
        return new AgentExecution({
            executionService,
            taskRepository,
            telemetry: telemetry ?? await gf.buildTelemetry(),
        });
    }
}