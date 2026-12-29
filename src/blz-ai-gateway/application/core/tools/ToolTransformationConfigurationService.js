// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
const log = require('../../helper/Log.js').get('ToolTransformationConfigurationService');

const VersionedConfigurationService = require('../versioning/VersionedConfigurationService.js');
const ToolTransformationRuntime = require('./ToolTransformationRuntime.js');
const ToolTransformationDiff = require('./ToolTransformationDiff.js');
const ToolTransformationSelfTest = require('./ToolTransformationSelfTest.js');

function invalid(message, details) {
    return Object.assign(new Error(message), { httpStatus: 400, code: 'INVALID_TOOL_TRANSFORMATION', ...(details ? { details } : {}) });
}

/**
 * ToolTransformationConfigurationService — configurations of MCP tool transformations and their
 * versions, on the shared VersionedConfigurationService: one
 * draft per configuration, immutable semver versions, publish / retire, error codes
 * TOOL_TRANSFORMATION_*.
 *
 * The content of a version is a `document` ({ tools: { <registered tool name>: { rename, … } } },
 * ToolTransformationRuntime). Besides its own shape, a draft is checked against the tools
 * registered right now (`toolsProvider`): what would break a Tenant's view (a rename taking
 * another tool's name, an excluded required argument without a value…) is a 400; what only
 * refers to something no longer registered comes back as `warnings`.
 *
 * Test cases (ToolTransformationSelfTest) run only the mappings, against the registered
 * definition of their tool, or the copy saved with the case when it is not registered right now.
 * A version whose cases fail can't be assigned (409 TOOL_TRANSFORMATION_TESTS_FAILING), and a
 * case that fails on an assigned version is not saved (409 TOOL_TRANSFORMATION_TEST_FAILS_ON_ASSIGNED).
 */
module.exports = class ToolTransformationConfigurationService extends VersionedConfigurationService {

    /**
     * @param {object} opts
     * @param {object} opts.configurations - Configurations and drafts repository (field `document`).
     * @param {object} opts.versions       - Versions repository (field `document`, codes TOOL_TRANSFORMATION_*).
     * @param {object} opts.tests          - Test cases repository.
     * @param {() => Promise<object[]>} [opts.toolsProvider] - The registered tools (original definitions).
     * @param {{ evaluationTimeoutMs?: number, stackLimit?: number }} [opts.runtimeOptions]
     * @param {string[]|null} [opts.adminRoles=null]
     * @param {() => number} [opts.now=Date.now]
     */
    constructor({ toolsProvider = null, runtimeOptions = {}, ...opts }) {
        const self = {};   // the runner needs the registered tools, read through the instance
        super({
            ...opts,
            log,
            runtimeBuilder: (document) => new ToolTransformationRuntime(document, runtimeOptions),
            selfTestRunner: async (runtime, tests) => ToolTransformationSelfTest.run(runtime, tests, { tools: await self.service._tools() }),
            kind: {
                field: 'document',
                codePrefix: 'TOOL_TRANSFORMATION',
                invalidCode: 'INVALID_TOOL_TRANSFORMATION',
                forbiddenCode: 'TOOL_TRANSFORMATION_FORBIDDEN',
                label: 'tool transformation',
                suggestBump: (previous, next) => ToolTransformationDiff.suggestBump(previous, next),
                validateTest: (test) => {
                    const errors = ToolTransformationSelfTest.validate(test);
                    if (errors.length) throw invalid(`Invalid test case: ${errors.join('; ')}`, { errors });
                },
            },
        });
        self.service = this;
        this._toolsProvider = toolsProvider;
    }

    /** Creates a case, with a copy of its tool's registered definition (see the class comment). */
    async createTest(name, input = {}, metadata = {}) {
        return super.createTest(name, await this._withToolSnapshot(input, null), metadata);
    }

    async updateTest(name, id, input = {}, metadata = {}) {
        return super.updateTest(name, id, await this._withToolSnapshot(input, await this._tests.get(name, id)), metadata);
    }

    async _withToolSnapshot({ toolSnapshot: _ignored, ...input }, current) {
        const tool = typeof input.tool === 'string' ? (await this._tools())?.find(t => t.name === input.tool) : null;
        if (tool) return { ...input, toolSnapshot: { name: tool.name, inputSchema: tool.inputSchema ?? { type: 'object' } } };
        return current?.toolSnapshot && current.tool === input.tool ? { ...input, toolSnapshot: current.toolSnapshot } : input;
    }

    /** The draft, with `warnings` about what it refers to that is no longer registered. */
    async getDraft(name) {
        const draft = await super.getDraft(name);
        return draft ? { ...draft, warnings: await this._warnings(draft.document) } : null;
    }

    /**
     * @param {{ document?: object, baseVersion?: string, fromVersion?: string }} input
     * @throws 400 INVALID_TOOL_TRANSFORMATION — invalid, or incompatible with the registered tools.
     */
    async saveDraft(name, input = {}, metadata = {}) {
        if (!input.fromVersion && input.document !== undefined) await this.assertCompatible(input.document);
        return super.saveDraft(name, input, metadata);
    }

    /** Publishes the draft, checked again against the tools registered now. */
    async publish(name, input = {}, metadata = {}) {
        const draft = await this._configurations.getDraft(name);
        if (draft) await this.assertCompatible(draft.document);
        return super.publish(name, input, metadata);
    }

    /** A version, with `warnings` about what it refers to that is no longer registered. */
    async getVersion(name, version) {
        const record = await super.getVersion(name, version);
        return { ...record, warnings: await this._warnings(record.document) };
    }

    /**
     * Checks a document against the registered tools (no-op without a toolsProvider).
     * @returns {Promise<string[]>} Its warnings.
     * @throws 400 INVALID_TOOL_TRANSFORMATION with `details.errors`.
     */
    async assertCompatible(document) {
        const { errors, warnings } = await this.check(document);
        if (errors.length) throw invalid(`Invalid tool transformation: ${errors.join('; ')}`, { errors, warnings });
        return warnings;
    }

    /**
     * Checks a document (shape, and against the registered tools when there is a toolsProvider).
     * @returns {Promise<{ errors: string[], warnings: string[] }>}
     */
    async check(document) {
        const tools = await this._tools();
        return ToolTransformationRuntime.validate(document, tools ? { tools } : {});
    }

    async _warnings(document) {
        const tools = await this._tools();
        if (!tools) return [];
        return ToolTransformationRuntime.validate(document, { tools }).warnings;
    }

    async _tools() {
        if (!this._toolsProvider) return null;
        try {
            return await this._toolsProvider();
        } catch (err) {
            log.warn(`could not read the registered tools, checking the shape only: ${err.message}`);
            return null;
        }
    }
};
