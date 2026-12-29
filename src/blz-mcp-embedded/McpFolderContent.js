// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// Resources and prompts of a generated system's embedded MCP server, read from two folders of
// the system's Resources folder (blz: Systems/<System>/Resources/McpResources and /McpPrompts).
//
// McpResources: every .md file (subfolders included) is a resource. An optional index.yaml at
//   the folder root adds metadata, keyed by the file's relative path:
//     Policies/Vacations.md:
//       title: Vacation policy
//       description: Days per country and seniority.
//   uri  = resource://<relative path>           (resource://Policies/Vacations.md)
//   name = relative path without .md            (Policies/Vacations), or index.yaml `name`
//
// McpPrompts: every .md file is a prompt, named after the file (EvaluateCandidate.md →
//   EvaluateCandidate). YAML frontmatter holds title, description and arguments
//   ([{ name, description, required }]); the body is a Handlebars template ({{argument}}),
//   returned as one `user` message, or as several when split by `## user` / `## assistant`.

const Fs = require('fs');
const Path = require('path');

const RESOURCE_SCHEME = 'resource://';
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;
const ROLE_HEADING_RE = /^##[ \t]+(user|assistant)[ \t]*$/gim;

/** Relative paths ('/'-separated) of the files under `dir`, recursively, sorted. */
function walk(dir, base = dir) {
  const out = [];
  for (const entry of Fs.readdirSync(dir, { withFileTypes: true })) {
    const full = Path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push(Path.relative(base, full).split(Path.sep).join('/'));
  }
  return out.sort();
}

const isDir = (dir) => { try { return !!dir && Fs.statSync(dir).isDirectory(); } catch { return false; } };

function rpcError(code, message) {
  const err = new Error(message);
  err._rpcCode = code;
  err.code = code; // the MCP SDK (httpsse, stdio) reads this one
  return err;
}

/**
 * Reads the resources of an McpResources folder.
 * @param {string} dir
 * @param {{ warn?: (msg: string) => void }} [opts]
 * @returns {Array<{ uri: string, name: string, title: string, description?: string, mimeType: string, read: () => Promise<string> }>}
 */
function loadResources(dir, { warn = () => {} } = {}) {
  if (!isDir(dir)) return [];
  const yaml = require('js-yaml');
  let index = {};
  const indexPath = Path.join(dir, 'index.yaml');
  if (Fs.existsSync(indexPath)) {
    try {
      const doc = yaml.load(Fs.readFileSync(indexPath, 'utf8'));
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) index = doc;
      else warn('McpResources/index.yaml must be a map of <relative path>: { title, description }; ignored');
    } catch (err) {
      warn(`McpResources/index.yaml is not valid YAML (${err.message}); ignored`);
    }
  }
  const resources = [];
  for (const rel of walk(dir)) {
    if (rel === 'index.yaml') continue;
    if (!rel.toLowerCase().endsWith('.md')) {
      warn(`McpResources/${rel}: only .md files are resources; ignored`);
      continue;
    }
    const meta = (index[rel] && typeof index[rel] === 'object') ? index[rel] : {};
    const full = Path.join(dir, ...rel.split('/'));
    const resource = {
      uri: RESOURCE_SCHEME + rel,
      name: meta.name ? String(meta.name) : rel.slice(0, -3),
      title: meta.title ? String(meta.title) : Path.basename(rel),
      mimeType: 'text/markdown',
      read: () => Fs.promises.readFile(full, 'utf8')
    };
    if (meta.description) resource.description = String(meta.description);
    resources.push(resource);
  }
  for (const key of Object.keys(index))
    if (!resources.some(r => r.uri === RESOURCE_SCHEME + key)) warn(`McpResources/index.yaml: "${key}" is not a .md file of the folder`);
  return resources;
}

/**
 * Top-level names a Handlebars template reads ({{x}}, {{#if x}}, {{helper x}}), from its AST:
 * helper names, `else`, `this`, @data variables and paths inside blocks that change the
 * context ({{#each}}, {{#with}}) are not arguments.
 */
function templateVariables(Handlebars, body) {
  const names = new Set();
  let ast;
  try { ast = Handlebars.parse(body); } catch { return names; }
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(n => visit(n, depth)); return; }
    const addPath = (p) => {
      if (depth > 0 || !p || p.type !== 'PathExpression' || p.data || p.depth > 0 || !p.parts.length) return;
      if (p.parts[0] !== 'this') names.add(p.parts[0]);
    };
    switch (node.type) {
      case 'Program': visit(node.body, depth); break;
      case 'MustacheStatement':
      case 'SubExpression':
        if (node.params.length || node.hash) { node.params.forEach(addPath); visit(node.params.filter(p => p.type === 'SubExpression'), depth); }
        else addPath(node.path);
        break;
      case 'BlockStatement': {
        node.params.forEach(addPath);
        const changesContext = ['each', 'with'].includes(node.path.original);
        visit(node.program, changesContext ? depth + 1 : depth);
        visit(node.inverse, depth);
        break;
      }
      default: break;
    }
  };
  visit(ast, 0);
  return names;
}

/** Splits a prompt body into MCP messages by `## user` / `## assistant` headings. */
function toMessages(text) {
  const headings = [...text.matchAll(ROLE_HEADING_RE)];
  if (!headings.length) return [{ role: 'user', content: { type: 'text', text: text.trim() } }];
  const messages = [];
  const before = text.slice(0, headings[0].index).trim();
  if (before) messages.push({ role: 'user', content: { type: 'text', text: before } });
  headings.forEach((h, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].index : text.length;
    const body = text.slice(h.index + h[0].length, end).trim();
    if (body) messages.push({ role: h[1].toLowerCase(), content: { type: 'text', text: body } });
  });
  return messages;
}

/**
 * Parses one prompt file.
 * @param {string} name
 * @param {string} source - The .md file content.
 * @param {{ warn?: (msg: string) => void }} [opts]
 * @returns {{ name: string, title?: string, description?: string, arguments: object[], build: (args: object) => object }|null}
 *   null when the frontmatter is invalid.
 */
function parsePrompt(name, source, { warn = () => {} } = {}) {
  const yaml = require('js-yaml');
  const Handlebars = require('handlebars');
  let meta = {};
  let body = source;
  const m = FRONTMATTER_RE.exec(source);
  if (m) {
    try { meta = yaml.load(m[1]) || {}; }
    catch (err) { warn(`McpPrompts/${name}.md: invalid frontmatter (${err.message}); prompt ignored`); return null; }
    if (typeof meta !== 'object' || Array.isArray(meta)) { warn(`McpPrompts/${name}.md: frontmatter must be a map; prompt ignored`); return null; }
    body = m[2];
  }
  const args = Array.isArray(meta.arguments) ? meta.arguments : [];
  const promptArguments = [];
  for (const a of args) {
    if (!a || typeof a !== 'object' || !a.name) { warn(`McpPrompts/${name}.md: every argument needs a name; prompt ignored`); return null; }
    const arg = { name: String(a.name) };
    if (a.description) arg.description = String(a.description);
    if (a.required === true) arg.required = true;
    promptArguments.push(arg);
  }
  let template;
  try { template = Handlebars.compile(body, { noEscape: true }); }
  catch (err) { warn(`McpPrompts/${name}.md: invalid template (${err.message}); prompt ignored`); return null; }
  const declared = new Set(promptArguments.map(a => a.name));
  for (const used of templateVariables(Handlebars, body))
    if (!declared.has(used)) warn(`McpPrompts/${name}.md: {{${used}}} is not a declared argument`);

  const prompt = { name, arguments: promptArguments };
  if (meta.title) prompt.title = String(meta.title);
  if (meta.description) prompt.description = String(meta.description);
  // Kept in a closure, not as a field: prompts/list returns the stored objects as they are.
  prompt.build = (input = {}) => {
    const missing = promptArguments.filter(a => a.required && (input[a.name] === undefined || input[a.name] === null || input[a.name] === ''));
    if (missing.length) throw rpcError(-32602, `Prompt "${name}": missing required argument(s): ${missing.map(a => a.name).join(', ')}`);
    const result = { messages: toMessages(template(input)) };
    if (prompt.description) result.description = prompt.description;
    return result;
  };
  return prompt;
}

/**
 * Reads the prompts of an McpPrompts folder (subfolders included; the name is the file name).
 * @param {string} dir
 * @param {{ warn?: (msg: string) => void }} [opts]
 */
function loadPrompts(dir, { warn = () => {} } = {}) {
  if (!isDir(dir)) return [];
  const prompts = [];
  for (const rel of walk(dir)) {
    if (!rel.toLowerCase().endsWith('.md')) {
      warn(`McpPrompts/${rel}: only .md files are prompts; ignored`);
      continue;
    }
    const name = Path.basename(rel).slice(0, -3);
    if (prompts.some(p => p.name === name)) { warn(`McpPrompts/${rel}: duplicate prompt name "${name}"; ignored`); continue; }
    const prompt = parsePrompt(name, Fs.readFileSync(Path.join(dir, ...rel.split('/')), 'utf8'), { warn });
    if (prompt) prompts.push(prompt);
  }
  return prompts;
}

module.exports = { loadResources, loadPrompts, parsePrompt, RESOURCE_SCHEME };
