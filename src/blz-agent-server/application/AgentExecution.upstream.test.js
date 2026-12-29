// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

const AgentExecution = require('./AgentExecution');
const TaskRepository = require('../infraestructure/output/repository/TaskRepository');

// An upstream 401 on a tool call (e.g. the propagated bearer expired) stops the
// task with a structured status.error instead of handing it to the LLM, so the
// task's consumer sees the 401 and can refresh its token and call again.
describe('AgentExecution — upstream errors', () => {
    function build(toolResult) {
        const taskRepository = {
            markWorking: jest.fn(async () => ({ id: 't1', status: { turns: 0 }, messages: [], maxTurns: 5, metadata: { roles: ['r'] } })),
            updateRequestTools: jest.fn(async () => {}),
            updateCallTool: jest.fn(async () => {}),
            updateToolsResult: jest.fn(async () => {}),
            markCompleted: jest.fn(async () => {}),
            markFailed: jest.fn(async () => {})
        };
        const executionService = {
            a2aSend: jest.fn()
                .mockResolvedValueOnce({ stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'mcp__api__getUser', input: {} }], usage: {} })
                .mockResolvedValueOnce({ stopReason: 'end_turn', message: 'done', usage: {} }),
            a2aCallTool: jest.fn(async () => toolResult),
            normalizeMcpContent: c => JSON.stringify(c)
        };
        return { exec: new AgentExecution({ executionService, taskRepository }), taskRepository, executionService };
    }

    test('401 → task failed with status.error, LLM not called again', async () => {
        const upstream = { status: 401, source: 'backend', tool: 'api__getUser' };
        const { exec, taskRepository, executionService } = build({ isError: true, content: [{ type: 'text', text: 'Error: expired' }], upstream });

        await exec.run('t1');

        expect(executionService.a2aSend).toHaveBeenCalledTimes(1);
        expect(taskRepository.markCompleted).not.toHaveBeenCalled();
        const [, , , , error] = taskRepository.markFailed.mock.calls[0];
        expect(error).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', httpStatus: 401, upstream });
    });

    test('a coded gateway rejection (task budget) fails the task keeping code and status', async () => {
        const { exec, taskRepository, executionService } = build({ isError: false, content: [] });
        executionService.a2aSend.mockReset().mockRejectedValueOnce(Object.assign(new Error('task budget "cap" exceeded'), { code: 'TASK_BUDGET_EXCEEDED', httpStatus: 402 }));

        await exec.run('t1');

        const [, message, , , error] = taskRepository.markFailed.mock.calls[0];
        expect(message).toBe('task budget "cap" exceeded');
        expect(error).toEqual({ code: 'TASK_BUDGET_EXCEEDED', httpStatus: 402, message: 'task budget "cap" exceeded' });
    });

    test('an uncoded error fails the task without status.error (unchanged)', async () => {
        const { exec, taskRepository, executionService } = build({ isError: false, content: [] });
        executionService.a2aSend.mockReset().mockRejectedValueOnce(new Error('boom'));
        await exec.run('t1');
        expect(taskRepository.markFailed.mock.calls[0][4]).toBeUndefined();
    });

    test('a 401 mapped by a tool transformation (not an error for the LLM, upstream kept) still stops the task', async () => {
        const upstream = { status: 401, source: 'backend' };
        const { exec, taskRepository, executionService } = build({ isError: false, content: [{ type: 'text', text: '{"mensaje":"sesión vencida"}' }], upstream });
        await exec.run('t1');
        expect(executionService.a2aSend).toHaveBeenCalledTimes(1);
        expect(taskRepository.markFailed.mock.calls[0][4]).toMatchObject({ httpStatus: 401, upstream });
    });

    test('a mapped 404 (tool transformation) goes to the LLM as a normal result', async () => {
        const { exec, taskRepository, executionService } = build({ isError: false, content: [{ type: 'text', text: '{}' }], upstream: { status: 404 } });
        await exec.run('t1');
        expect(executionService.a2aSend).toHaveBeenCalledTimes(2);
        expect(taskRepository.markFailed).not.toHaveBeenCalled();
    });

    test('other upstream errors (e.g. 404) still go to the LLM', async () => {
        const { exec, taskRepository, executionService } = build({ isError: true, content: [], upstream: { status: 404, source: 'backend' } });

        await exec.run('t1');

        expect(executionService.a2aSend).toHaveBeenCalledTimes(2);
        expect(taskRepository.markCompleted).toHaveBeenCalled();
        expect(taskRepository.markFailed).not.toHaveBeenCalled();
    });

    test('TaskRepository.markFailed stores status.error', async () => {
        const repo = new TaskRepository({ prefix: 'test' });
        repo.get = jest.fn(async () => ({ id: 't1', status: {} }));
        repo._set = jest.fn(async () => {});
        const task = await repo.markFailed('t1', 'boom', undefined, undefined, { code: 'UPSTREAM_UNAUTHORIZED', httpStatus: 401 });
        expect(task.status).toEqual({ state: 'failed', message: 'boom', error: { code: 'UPSTREAM_UNAUTHORIZED', httpStatus: 401 } });
    });
});

describe('AgentExecution — upstream errors on delegation', () => {
    test('a sub-task stopped by a 401 stops the parent task too', async () => {
        const taskRepository = {
            markWorking: jest.fn(async () => ({ id: 'p1', status: { turns: 0 }, messages: [], maxTurns: 5, metadata: { roles: ['r'] } })),
            updateRequestTools: jest.fn(async () => {}),
            updateCallTool: jest.fn(async () => {}),
            updateToolsResult: jest.fn(async () => {}),
            markCompleted: jest.fn(async () => {}),
            markFailed: jest.fn(async () => {})
        };
        const upstream = { status: 401, source: 'backend', tool: 'api__getUser' };
        const executionService = {
            a2aSend: jest.fn().mockResolvedValueOnce({ stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'a2a__other__skill', input: { task: 'x' } }], usage: {} }),
            a2aDelegateTask: jest.fn(async () => ({ artifact: 'expired', isError: true, usage: {}, upstream })),
            normalizeMcpContent: c => c
        };
        await new AgentExecution({ executionService, taskRepository }).run('p1');
        expect(taskRepository.markFailed.mock.calls[0][4]).toMatchObject({ httpStatus: 401, upstream });
    });
});

describe('AgentExecution — truncated and filtered replies', () => {
    function build(response) {
        const taskRepository = {
            markWorking: jest.fn(async () => ({ id: 't1', status: { turns: 0 }, messages: [], maxTurns: 5, metadata: {} })),
            markCompleted: jest.fn(async () => {}),
            markFailed: jest.fn(async () => {})
        };
        const executionService = { a2aSend: jest.fn(async () => response), a2aCallTool: jest.fn() };
        return { exec: new AgentExecution({ executionService, taskRepository }), taskRepository, executionService };
    }

    test('max_tokens → completed with the partial text and status.warning RESPONSE_TRUNCATED', async () => {
        const { exec, taskRepository, executionService } = build({ stopReason: 'max_tokens', message: 'partial ans', usage: { inputTokens: 3, outputTokens: 8 } });
        await exec.run('t1');
        expect(taskRepository.markFailed).not.toHaveBeenCalled();
        const [id, text, , , warning] = taskRepository.markCompleted.mock.calls[0];
        expect(id).toBe('t1');
        expect(text).toBe('partial ans');
        expect(warning).toMatchObject({ code: 'RESPONSE_TRUNCATED' });
        expect(executionService.a2aCallTool).not.toHaveBeenCalled();
    });

    test('max_tokens with a cut tool call → completed, the tool is never run', async () => {
        const { exec, taskRepository, executionService } = build({ stopReason: 'max_tokens', message: null, toolCalls: [{ id: 'c1', name: 'x', input: {} }], usage: {} });
        await exec.run('t1');
        expect(taskRepository.markCompleted.mock.calls[0][1]).toBe('');
        expect(executionService.a2aCallTool).not.toHaveBeenCalled();
    });

    test('content_filter → failed with status.error CONTENT_FILTERED', async () => {
        const { exec, taskRepository } = build({ stopReason: 'content_filter', message: '', usage: {} });
        await exec.run('t1');
        expect(taskRepository.markCompleted).not.toHaveBeenCalled();
        const [, , , , error] = taskRepository.markFailed.mock.calls[0];
        expect(error).toMatchObject({ code: 'CONTENT_FILTERED', httpStatus: 422 });
    });

    test('TaskRepository.markCompleted stores status.warning', async () => {
        const repo = new TaskRepository({ prefix: 'test' });
        repo.get = jest.fn(async () => ({ id: 't1', status: {} }));
        repo._set = jest.fn(async () => {});
        const task = await repo.markCompleted('t1', 'partial', undefined, undefined, { code: 'RESPONSE_TRUNCATED' });
        expect(task.status).toEqual({ state: 'completed', warning: { code: 'RESPONSE_TRUNCATED' } });
        const plain = await repo.markCompleted('t1', 'ok');
        expect(plain.status).toEqual({ state: 'completed' });
    });
});
