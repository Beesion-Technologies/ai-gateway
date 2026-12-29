#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Registers the tools of a flow in ElevenLabs (as CLIENT tools, which the agent calls through the
 * conversation connection: they reach the caller as conversation.action and are answered with
 * tool.result) and attaches them to the agents of `llmAdapters.elevenLabs.agents`. It only creates,
 * updates and attaches: it never deletes or detaches a tool.
 *
 *   node scripts/sync-elevenlabs-tools.js <gateway.config.yaml> (--tools <tools.json> | --flow <flow.yaml|.json>)
 *        [--agent <CHANNEL>|all] [--apply]
 *
 * --tools is a JSON file with
 * the tools of a flow as the model sees them, resolved from the MCP gateway ([{ name, description, parameters }]).
 * --flow reads `capabilities.tools` (and the legacy `todo.tools`) of a flow that defines its tools inline.
 *
 * Without --apply it only prints what it would do. The API key (it needs write access to ElevenLabs
 * Agents) is $ELEVENLABS_API_KEY, else the config's `aiCredentials` entry with `agent: ElevenLabs`.
 * `$VAR` values of the config are resolved from the environment, as the gateway does.
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const Helpers = require('@beesionllc/commons').Helpers;
const { planSync, createClient, loadAgents, applyPlan } = require('../src/blz-ai-gateway/infraestructure/output/llm/realtime/elevenlabs/toolSync.js');

// Tools the call itself controls: never registered from a flow.
const RESERVED = new Set(['end_conversation']);
const USAGE = 'usage: node scripts/sync-elevenlabs-tools.js <gateway.config.yaml> (--tools <tools.json> | --flow <flow.yaml|.json>) [--agent <CHANNEL>|all] [--apply]';

function parseArgs(argv) {
    const args = { agent: 'all', apply: false };
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--apply') args.apply = true;
        else if (argv[i] === '--flow') args.flow = argv[++i];
        else if (argv[i] === '--tools') args.tools = argv[++i];
        else if (argv[i] === '--agent') args.agent = argv[++i];
        else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
        else if (!argv[i].startsWith('--') && !args.config) args.config = argv[i];
        else throw new Error(`Unknown argument: ${argv[i]}`);
    }
    return args;
}

/** The --tools file: [{ name, description, parameters }]. */
function loadExported(toolsPath) {
    const tools = JSON.parse(fs.readFileSync(path.resolve(toolsPath), 'utf8'));
    if (!Array.isArray(tools) || tools.some((tool) => !tool || !tool.name)) {
        throw new Error(`${toolsPath} is not a list of tools ({ name, description, parameters })`);
    }
    return tools.filter((tool) => !RESERVED.has(tool.name));
}

/** Tools of the flow, from `capabilities.tools` (and the legacy `todo.tools`). */
function loadDefinitions(flowPath) {
    const file = path.resolve(flowPath);
    const text = fs.readFileSync(file, 'utf8');
    const flow = file.endsWith('.json') ? JSON.parse(text) : yaml.load(text);
    const tools = [...(flow?.capabilities?.tools || []), ...(flow?.todo?.tools || [])]
        .map((tool) => (typeof tool === 'string' ? { name: tool } : tool));
    // A tool that is only a name has its definition in the MCP gateway: registering it from here
    // would create an empty tool.
    const onlyNames = tools.filter((tool) => tool?.name && !RESERVED.has(tool.name) && !tool.description && !tool.parameters);
    if (onlyNames.length > 0) {
        throw new Error(`These tools are only a name in the flow: ${onlyNames.map((tool) => tool.name).join(', ')}. Their definition comes from the MCP gateway: export it with 'npm run tools:export -- --flow <flowId> --out tools.json' in voice gateway and use --tools tools.json.`);
    }
    const seen = new Set();
    return tools.filter((tool) => {
        if (!tool?.name || RESERVED.has(tool.name) || seen.has(tool.name) || tool.elevenlabs === false) return false;
        seen.add(tool.name);
        return true;
    });
}

function apiKeyOf(config) {
    if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY;
    let credentials = config.aiCredentials ?? [];
    if (typeof credentials === 'string') credentials = JSON.parse(credentials);
    return (Array.isArray(credentials) ? credentials : []).find((c) => c?.agent === 'ElevenLabs' && c.apiKey)?.apiKey ?? null;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help || !args.config || !(args.flow || args.tools)) {
        console.log(USAGE);
        process.exit(args.help ? 0 : 2);
    }
    const config = Helpers.resolveEnvDeep(yaml.load(fs.readFileSync(args.config, 'utf8')) ?? {});
    const el = config.llmAdapters?.elevenLabs;
    if (!el) throw new Error('llmAdapters.elevenLabs is not configured');
    const apiKey = apiKeyOf(config);
    if (!apiKey) throw new Error('no ElevenLabs API key: set ELEVENLABS_API_KEY or an aiCredentials entry with agent: ElevenLabs');

    const definitions = args.tools ? loadExported(args.tools) : loadDefinitions(args.flow);
    if (definitions.length === 0) {
        console.log('There are no tools to register (a flow that lists tools by name needs --tools).');
        return;
    }

    const refs = Object.entries(el.agents ?? {})
        .map(([key, value]) => ({ key: key.toUpperCase(), agentId: typeof value === 'string' ? value : (value?.agentId ?? value?.id) }))
        .filter((ref) => ref.agentId && (args.agent === 'all' || String(args.agent).toUpperCase() === ref.key));

    const client = createClient({ apiKey, apiUrl: el.apiUrl || 'https://api.elevenlabs.io' });
    const plan = planSync({ definitions, existingTools: await client.listTools(), agents: await loadAgents(client, refs) });

    console.log(args.apply ? 'Plan (applying):' : 'Plan (dry run, nothing is changed; add --apply):');
    for (const tool of plan.tools) console.log(`  tool ${tool.name}: ${tool.action}`);
    for (const agent of plan.agents) {
        console.log(`  agent ${agent.key} (${agent.name || agent.agentId}): ${agent.attach.length ? `attach ${agent.attach.join(', ')}` : 'already has them'}`);
    }
    if (args.apply) {
        for (const line of await applyPlan(client, plan)) console.log(`  ${line}`);
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
