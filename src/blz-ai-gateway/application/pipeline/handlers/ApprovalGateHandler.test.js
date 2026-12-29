// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
const ApprovalGateHandler = require('./ApprovalGateHandler');
const PipelineContext = require('../PipelineContext');

describe('ApprovalGateHandler', () => {
    function buildHandler({ requirement = null, savedApproval = { id: 'approval-1' } } = {}) {
        const authorizationService = { requiresApproval: jest.fn(async () => requirement) };
        const approvalRepository = { save: jest.fn(async (entry) => ({ ...entry, id: savedApproval.id })) };
        const handler = new ApprovalGateHandler({ authorizationService, approvalRepository });
        return { handler, authorizationService, approvalRepository };
    }

    test("role '*' is treated like any other role — no bypass — and still goes through requiresApproval", async () => {
        const { handler, authorizationService } = buildHandler({ requirement: null });
        const context = new PipelineContext({ agentName: 'debtorAgent', skill: 'waiveBalance', roles: ['*'], message: {} });

        await handler.handleInput(context);

        expect(authorizationService.requiresApproval).toHaveBeenCalledWith('debtorAgent__waiveBalance', ['*']);
        expect(context.blocked).toBe(false);
    });

    test('a caller with no roles is skipped (nothing to gate)', async () => {
        const { handler, authorizationService } = buildHandler();
        const context = new PipelineContext({ agentName: 'debtorAgent', skill: 'waiveBalance', roles: [], message: {} });

        await handler.handleInput(context);

        expect(authorizationService.requiresApproval).not.toHaveBeenCalled();
        expect(context.blocked).toBe(false);
    });

    test('does not block when the skill has no approval requirement', async () => {
        const { handler, authorizationService } = buildHandler({ requirement: null });
        const context = new PipelineContext({ agentName: 'debtorAgent', skill: 'search', roles: ['debtor-agent'], message: {} });

        await handler.handleInput(context);

        expect(authorizationService.requiresApproval).toHaveBeenCalledWith('debtorAgent__search', ['debtor-agent']);
        expect(context.blocked).toBe(false);
    });

    test('blocks and creates a pending approval entry when the skill requires approval', async () => {
        const requirement = { approvedBy: 'supervisor', reason: 'financial write' };
        const { handler, approvalRepository } = buildHandler({ requirement, savedApproval: { id: 'approval-42' } });
        const context = new PipelineContext({
            agentName: 'debtorAgent', skill: 'waiveBalance', roles: ['debtor-agent'],
            username: 'jdoe', taskId: 'task-7', message: {}
        });
        context.instruction = 'waive the balance for account 123';

        await handler.handleInput(context);

        expect(approvalRepository.save).toHaveBeenCalledWith(expect.objectContaining({
            taskId: 'task-7',
            agentName: 'debtorAgent',
            skill: 'waiveBalance',
            roles: ['debtor-agent'],
            username: 'jdoe',
            tool: 'debtorAgent__waiveBalance',
            approvedBy: 'supervisor',
            reason: 'financial write',
            instruction: 'waive the balance for account 123'
        }));
        expect(context.approvalId).toBe('approval-42');
        expect(context.blocked).toBe(true);
        expect(context.blockReason).toBe('Approval required: financial write (approvalId: approval-42, approvedBy: supervisor)');
    });

    test('defaults instruction to an empty string in the saved approval when absent', async () => {
        const { handler, approvalRepository } = buildHandler({ requirement: { approvedBy: 'x', reason: 'y' } });
        const context = new PipelineContext({ agentName: 'a', skill: 's', roles: ['r'], message: {} });

        await handler.handleInput(context);

        expect(approvalRepository.save).toHaveBeenCalledWith(expect.objectContaining({ instruction: '' }));
    });
});
