// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { randomUUID } = require('crypto');

/**
 * ApprovalGateHandler
 *
 * Pipeline handler that intercepts tasks requiring human approval
 * based on the role's requiresApproval configuration.
 *
 * On input: checks if the skill being invoked requires approval for
 * the caller's role. If so, creates a pending approval entry and
 * blocks the pipeline — the task goes to pending_approval state.
 *
 * The task resumes when a human approves via a2aApproveTask().
 * If rejected, the task fails with the reviewer's note.
 *
 * Config key: 'approvalGate'
 *
 * Flow:
 *   Collections.Agent invokes skill with account_status_soft
 *       ↓
 *   ApprovalGateHandler checks requiresApproval for role + skill
 *       ↓
 *   Approval required → saves pending approval, blocks pipeline
 *       ↓
 *   Task state → pending_approval
 *       ↓
 *   Collections.Supervisor reviews in dashboard
 *       ↓
 *   Approved  → task resumes (AgentGateway.approveTask)
 *   Rejected  → task fails  (AgentGateway.rejectTask)
 */
module.exports = class ApprovalGateHandler {

    /**
     * @param {object} opts
     * @param {import('../../../blz-ai-gateway/application/AuthorizationService')} opts.authorizationService
     * @param {import('../../infraestructure/output/repository/ApprovalRepository')}  opts.approvalRepository
     */
    constructor({ authorizationService, approvalRepository }) {
        this._authorizationService = authorizationService;
        this._approvalRepository   = approvalRepository;
    }

    /**
     * Checks if the skill being invoked requires approval for the caller's role.
     * If so, creates a pending approval entry and blocks the pipeline.
     *
     * @param {import('../PipelineContext')} context
     */
    async handleInput(context) {
        const { agentName, skill, roles, username, instruction } = context;
        if (!roles?.length) return;

        // Check if this skill requires approval for any of the caller's roles
        const skillKey    = `${agentName}__${skill}`;
        const requirement = await this._authorizationService.requiresApproval(skillKey, roles);
        if (!requirement) return;

        // Create pending approval entry
        const approval = await this._approvalRepository.save({
            id:          randomUUID(),
            taskId:      context.taskId,
            agentName,
            skill,
            roles,
            username,
            tool:        skillKey,
            approvedBy:  requirement.approvedBy,
            reason:      requirement.reason,
            instruction: instruction || ''
        });

        context.approvalId = approval.id;
        context.block(`Approval required: ${requirement.reason} (approvalId: ${approval.id}, approvedBy: ${requirement.approvedBy})`);
    }

    // No output handling needed — approval happens before execution
};