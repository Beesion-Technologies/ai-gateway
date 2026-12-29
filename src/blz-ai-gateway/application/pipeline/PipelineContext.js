// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * PipelineContext
 *
 * The object that flows through the handler chain.
 * Handlers read from it and write results back to it.
 * If any handler sets blocked=true, the chain stops.
 */
module.exports = class PipelineContext {

    /**
     * @param {object} opts
     * @param {string} opts.agentName  - Agent being called
     * @param {string} opts.skill      - Skill being invoked
     * @param {string[]} opts.roles    - Caller roles
     * @param {string} opts.username   - Caller username
     * @param {string} [opts.taskId]   - Task identifier, for approval records/correlation
     * @param {object} opts.message    - A2A message (parts-based)
     */
    constructor({ agentName, skill, roles, username, taskId, message }) {
        // ── Request context ───────────────────────────────────────────────
        this.agentName = agentName;
        this.skill     = skill;
        this.roles     = roles;
        this.username  = username;
        this.taskId    = taskId;
        this.message   = message;

        // ── Extracted content (set by pipeline before running handlers) ───
        this.instruction = null;   // plain text instruction from parts
        this.data        = {};     // structured data from parts

        // ── Response (set after agent executes) ───────────────────────────
        this.response = null;      // agent response text

        // ── Pipeline control ──────────────────────────────────────────────
        this.blocked     = false;
        this.blockReason = null;
        this.issues      = [];
    }

    /**
     * Blocks the pipeline with a reason.
     * Once blocked, no further handlers will execute.
     *
     * @param {string} reason
     */
    block(reason) {
        this.blocked     = true;
        this.blockReason = reason;
        this.issues.push(reason);
    }

    /**
     * Adds an issue without blocking the pipeline.
     * @param {string} issue
     */
    addIssue(issue) {
        this.issues.push(issue);
    }
};