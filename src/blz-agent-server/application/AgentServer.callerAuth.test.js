// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AgentServer       = require('./AgentServer');
const AgentExecution    = require('./AgentExecution');
const CallerCredentials = require('../../blz-ai-gateway/application/helper/CallerCredentials.js');

function jwtWithExp(expSeconds) {
    const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b64({ alg: 'none' })}.${b64({ sub: 'alice', exp: expSeconds })}.sig`;
}

describe('AgentServer — caller auth envelope', () => {
    test('strips __callerAuth before persisting and hands the bearer to AgentExecution', async () => {
        const agentExecution = {
            saveTask: jest.fn(async doc => ({ ...doc, id: 'task-1' })),
            setCallerBearer: jest.fn(),
            run: jest.fn()
        };
        const executionService = {
            buildMcpTools: jest.fn(async () => []),
            buildA2aTools: jest.fn(async () => []),
            formatSkills: jest.fn(() => ''),
            normalizeMessage: jest.fn(m => ({ role: 'user', content: 'hi' }))
        };
        const agentRepository = { get: jest.fn(async () => ({ identity: 'x', outputFormat: '', skills: [] })) };
        const server = new AgentServer({ agentRepository, executionService, agentExecution });

        await server.sendTask({
            message: { parts: [{ type: 'text', text: 'hi' }], metadata: { agent: 'a', roles: ['r'] } },
            __callerAuth: { bearer: 'user-tok' }
        });

        expect(JSON.stringify(agentExecution.saveTask.mock.calls[0][0])).not.toContain('user-tok');
        expect(agentExecution.setCallerBearer).toHaveBeenCalledWith('task-1', 'user-tok');
    });
});

describe('AgentExecution — caller bearer', () => {
    function build() {
        const executionService = {
            a2aCallTool: jest.fn(async () => ({ content: 'ok', isError: false })),
            a2aDelegateTask: jest.fn(async () => ({ artifact: 'ok', isError: false, usage: {} }))
        };
        const taskRepository = { updateCallTool: jest.fn(async () => {}) };
        return { exec: new AgentExecution({ executionService, taskRepository }), executionService, taskRepository };
    }
    const task = { id: 't1', metadata: { roles: ['r'], username: 'alice' } };

    test('re-attaches the bearer to MCP tool calls and delegations, never to persisted metadata', async () => {
        const { exec, executionService, taskRepository } = build();
        exec.setCallerBearer('t1', 'user-tok');

        await exec._dispatchToolCall(task, { id: 'c1', name: 'mcp__api__getUser', input: { id: '1' } });
        await exec._dispatchToolCall(task, { id: 'c2', name: 'a2a__other__skill', input: { task: 'do' } });

        expect(CallerCredentials.getBearer(executionService.a2aCallTool.mock.calls[0][3])).toBe('user-tok');
        expect(CallerCredentials.getBearer(executionService.a2aDelegateTask.mock.calls[0][0].metadata)).toBe('user-tok');
        expect(JSON.stringify(taskRepository.updateCallTool.mock.calls)).not.toContain('user-tok');
    });

    test('expired JWT is dropped; terminal outcome forgets it, input_required keeps it', () => {
        const { exec } = build();
        exec.setCallerBearer('old', jwtWithExp(Math.floor(Date.now() / 1000) - 10));
        expect(exec.getCallerBearer('old')).toBeNull();

        exec.setCallerBearer('t1', 'opaque-token');
        exec._endTaskSpan('t1', { status: 'OK', outcome: 'input_required' });
        expect(exec.getCallerBearer('t1')).toBe('opaque-token');
        exec._endTaskSpan('t1', { status: 'OK', outcome: 'completed' });
        expect(exec.getCallerBearer('t1')).toBeNull();
    });
});
