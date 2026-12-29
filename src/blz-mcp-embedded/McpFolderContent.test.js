// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const Fs = require('fs');
const Os = require('os');
const Path = require('path');
const { loadResources, loadPrompts, parsePrompt } = require('./McpFolderContent');

const tmp = () => Fs.mkdtempSync(Path.join(Os.tmpdir(), 'mcp-folder-'));
const write = (dir, rel, text) => {
    const full = Path.join(dir, ...rel.split('/'));
    Fs.mkdirSync(Path.dirname(full), { recursive: true });
    Fs.writeFileSync(full, text);
};

describe('loadResources', () => {
    test('every .md (subfolders too) with defaults; index.yaml adds metadata; other files are ignored', async () => {
        const dir = tmp();
        write(dir, 'Policies/Vacations.md', '# Vacations');
        write(dir, 'Readme.md', 'hello');
        write(dir, 'Policies/Old.pdf', 'x');
        write(dir, 'index.yaml', 'Policies/Vacations.md:\n  title: Vacation policy\n  description: Days per country\nMissing.md:\n  title: x\n');
        const warn = jest.fn();

        const resources = loadResources(dir, { warn });

        expect(resources.map(({ read, ...r }) => r)).toEqual([
            { uri: 'resource://Policies/Vacations.md', name: 'Policies/Vacations', title: 'Vacation policy', description: 'Days per country', mimeType: 'text/markdown' },
            { uri: 'resource://Readme.md', name: 'Readme', title: 'Readme.md', mimeType: 'text/markdown' },
        ]);
        expect(await resources[0].read()).toBe('# Vacations');
        expect(warn.mock.calls.map(c => c[0]).join('\n')).toMatch(/Old\.pdf: only \.md[\s\S]*"Missing\.md" is not a \.md file/);
    });

    test('no folder → no resources; invalid index.yaml is ignored with a warning', () => {
        expect(loadResources(undefined)).toEqual([]);
        expect(loadResources('/does/not/exist')).toEqual([]);
        const dir = tmp();
        write(dir, 'A.md', 'a');
        write(dir, 'index.yaml', '- not a map');
        const warn = jest.fn();
        expect(loadResources(dir, { warn }).map(r => r.name)).toEqual(['A']);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('index.yaml must be a map'));
    });
});

describe('parsePrompt', () => {
    const source = [
        '---',
        'title: Evaluate candidate',
        'description: Evaluates a candidate.',
        'arguments:',
        '  - name: candidateId',
        '    description: Candidate id',
        '    required: true',
        '  - name: position',
        '---',
        'Evaluate {{candidateId}} for {{position}} & report <html>.',
    ].join('\n');

    test('frontmatter → list fields; body → one user message, Handlebars without escaping', () => {
        const p = parsePrompt('EvaluateCandidate', source);
        expect({ ...p, build: undefined }).toEqual({
            name: 'EvaluateCandidate', title: 'Evaluate candidate', description: 'Evaluates a candidate.', build: undefined,
            arguments: [{ name: 'candidateId', description: 'Candidate id', required: true }, { name: 'position' }],
        });
        expect(p.build({ candidateId: '7', position: 'Dev' })).toEqual({
            description: 'Evaluates a candidate.',
            messages: [{ role: 'user', content: { type: 'text', text: 'Evaluate 7 for Dev & report <html>.' } }],
        });
        expect(JSON.stringify(p)).not.toContain('Evaluate {{'); // the template is not a listed field
    });

    test('missing required argument → JSON-RPC -32602', () => {
        const p = parsePrompt('EvaluateCandidate', source);
        expect(() => p.build({ position: 'Dev' })).toThrow(expect.objectContaining({ _rpcCode: -32602 }));
    });

    test('## user / ## assistant split the body; no frontmatter is fine; undeclared {{x}} warns', () => {
        const warn = jest.fn();
        const p = parsePrompt('Chat', 'Context {{x}}\n## user\nHi\n## assistant\nHello\n## user\nBye', { warn });
        expect(p.arguments).toEqual([]);
        expect(p.build({ x: 'C' }).messages).toEqual([
            { role: 'user', content: { type: 'text', text: 'Context C' } },
            { role: 'user', content: { type: 'text', text: 'Hi' } },
            { role: 'assistant', content: { type: 'text', text: 'Hello' } },
            { role: 'user', content: { type: 'text', text: 'Bye' } },
        ]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('{{x}} is not a declared argument'));
    });

    test('invalid frontmatter or argument without name → prompt ignored', () => {
        const warn = jest.fn();
        expect(parsePrompt('Bad', '---\n: [\n---\nx', { warn })).toBeNull();
        expect(parsePrompt('Bad2', '---\narguments:\n  - description: x\n---\nx', { warn })).toBeNull();
        expect(warn).toHaveBeenCalledTimes(2);
    });
});

describe('loadPrompts', () => {
    test('one prompt per .md (named after the file); duplicates and other files are ignored', () => {
        const dir = tmp();
        write(dir, 'EvaluateCandidate.md', 'Evaluate');
        write(dir, 'Hr/Summarize.md', 'Summarize');
        write(dir, 'Other/Summarize.md', 'dup');
        write(dir, 'notes.txt', 'x');
        const warn = jest.fn();
        expect(loadPrompts(dir, { warn }).map(p => p.name)).toEqual(['EvaluateCandidate', 'Summarize']);
        expect(warn).toHaveBeenCalledTimes(2);
    });
});

describe('undeclared argument warning', () => {
    test('Handlebars keywords, helpers, @data and #each/#with contexts are not arguments', () => {
        const warn = jest.fn();
        const body = '{{#if language}}{{language}}{{else}}es{{/if}} {{#each items}}{{name}} {{@index}}{{/each}} {{lookup map key}} {{unknown}}';
        parsePrompt('P', `---\narguments:\n  - name: language\n  - name: items\n  - name: map\n  - name: key\n---\n${body}`, { warn });
        expect(warn.mock.calls.map(c => c[0])).toEqual(['McpPrompts/P.md: {{unknown}} is not a declared argument']);
    });
});

