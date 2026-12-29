// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * Docs page of McpServerWebSocketAdapter (GET /asyncapi): how to connect to the MCP WebSocket
 * channel, the MCP methods it serves with an example of each, and a live console that connects to
 * the channel from the browser and sends JSON-RPC requests.
 *
 * Self-contained (no CDN): it renders the same offline, inside the Suite or a closed network.
 * The machine-readable contract stays at /asyncapi.json.
 */

const METHOD_GROUPS = [
  {
    title: 'Lifecycle',
    methods: [
      { method: 'initialize', description: 'Opening handshake: returns the protocol version, the server capabilities and serverInfo.',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'my-client', version: '1.0.0' } } },
      { method: 'ping', description: 'Keep-alive: answers with an empty result.', params: {} }
    ]
  },
  {
    title: 'Tools',
    methods: [
      { method: 'tools/list', description: 'Lists the tools this server exposes, with their input schema.', params: {} },
      { method: 'tools/call', description: 'Calls a tool with its arguments.', params: { name: '<tool name>', arguments: {} } }
    ]
  },
  {
    title: 'Resources',
    methods: [
      { method: 'resources/list', description: 'Lists the resources this server exposes.', params: {} },
      { method: 'resources/templates/list', description: 'Lists the resource templates.', params: {} },
      { method: 'resources/read', description: 'Reads the content of a resource by URI.', params: { uri: '<resource uri>' } },
      { method: 'resources/subscribe', description: 'Subscribes to the changes of a resource.', params: { uri: '<resource uri>' } },
      { method: 'resources/unsubscribe', description: 'Cancels a subscription.', params: { uri: '<resource uri>' } }
    ]
  },
  {
    title: 'Prompts',
    methods: [
      { method: 'prompts/list', description: 'Lists the prompts this server exposes, with their arguments.', params: {} },
      { method: 'prompts/get', description: 'Renders a prompt with its arguments.', params: { name: '<prompt name>', arguments: {} } }
    ]
  },
  {
    title: 'Utilities',
    methods: [
      { method: 'logging/setLevel', description: 'Sets the log level of this connection.', params: { level: 'info' } },
      { method: 'completion/complete', description: 'Asks for argument completions.', params: { ref: { type: 'ref/prompt', name: '<prompt name>' }, argument: { name: '<argument>', value: '' } } }
    ]
  }
];

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const requestExample = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }, null, 2);

const STYLE = `
:root {
  --bg: #f6f7f9; --surface: #fff; --border: #e2e5ea; --text: #1f2937; --muted: #6b7280;
  --accent: #49cc90; --accent-dark: #2f9e6d; --header: #1b1b1b; --code-bg: #0f172a; --code-text: #e2e8f0;
  --error: #d93f3f; --warn: #b7791f;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font-size: 14px; line-height: 1.5; }
code, pre, .mono { font-family: Menlo, Consolas, "Liberation Mono", monospace; }
a { color: #2563eb; }
header { background: var(--header); color: #fff; padding: 20px 32px; }
.header-inner { max-width: 1200px; margin: 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; }
.title { display: flex; align-items: center; gap: 12px; }
.title h1 { margin: 0; font-size: 22px; font-weight: 600; }
.badge { font-size: 11px; font-weight: 700; letter-spacing: .5px; padding: 3px 8px; border-radius: 4px; background: var(--accent); color: #fff; }
.badge.ws { background: #7c3aed; }
.version { color: #9ca3af; font-size: 13px; }
.header-links a { color: #8fd3ff; margin-left: 16px; font-size: 13px; }
main { max-width: 1200px; margin: 0 auto; padding: 24px 32px 48px; display: grid; gap: 20px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 6px; min-width: 0; }
.console > div { min-width: 0; }
.card > h2 { margin: 0; padding: 14px 18px; font-size: 15px; border-bottom: 1px solid var(--border); }
.card-body { padding: 16px 18px; }
.endpoint { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.endpoint code { font-size: 15px; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; padding: 8px 12px; flex: 1; min-width: 280px; }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin-top: 16px; }
.fact { border: 1px solid var(--border); border-radius: 4px; padding: 10px 12px; }
.fact .label { font-size: 11px; text-transform: uppercase; letter-spacing: .5px; color: var(--muted); }
.fact .value { margin-top: 2px; font-weight: 600; }
.note { margin-top: 14px; padding: 10px 12px; border-left: 3px solid var(--warn); background: #fffbeb; color: #78350f; font-size: 13px; }
button { font: inherit; cursor: pointer; border-radius: 4px; border: 1px solid var(--border); background: var(--surface); padding: 7px 14px; }
button:hover { border-color: #9ca3af; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
button.primary:hover { background: var(--accent-dark); }
button.danger { color: var(--error); }
button:disabled { opacity: .5; cursor: default; }
.methods-group h3 { margin: 18px 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .5px; color: var(--muted); }
.methods-group:first-child h3 { margin-top: 0; }
.method { border: 1px solid var(--border); border-left: 4px solid #7c3aed; border-radius: 4px; margin-bottom: 8px; }
.method > summary { list-style: none; cursor: pointer; padding: 9px 12px; display: flex; gap: 14px; align-items: baseline; }
.method > summary::-webkit-details-marker { display: none; }
.method-name { font-weight: 700; min-width: 210px; }
.method-desc { color: var(--muted); }
.method-body { border-top: 1px solid var(--border); padding: 12px; display: grid; gap: 8px; }
pre.code { margin: 0; background: var(--code-bg); color: var(--code-text); border-radius: 4px; padding: 12px; overflow: auto; font-size: 12.5px; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.status { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13px; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: #9ca3af; }
.status.open .dot { background: var(--accent); }
.status.connecting .dot { background: #f59e0b; }
.status.error .dot { background: var(--error); }
.console { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
@media (max-width: 900px) { .console { grid-template-columns: 1fr; } .method-name { min-width: 0; } }
.console textarea { width: 100%; min-height: 260px; resize: vertical; border: 1px solid var(--border); border-radius: 4px; padding: 10px; font-size: 12.5px; }
.console select { padding: 6px 8px; border: 1px solid var(--border); border-radius: 4px; font: inherit; }
.log { height: 340px; overflow: auto; background: var(--code-bg); border-radius: 4px; padding: 8px; }
.log-entry { color: var(--code-text); border-bottom: 1px solid #1e293b; padding: 6px 4px; font-size: 12px; }
.log-entry .meta { color: #94a3b8; font-size: 11px; margin-bottom: 2px; }
.log-entry.out .meta span { color: #93c5fd; }
.log-entry.in .meta span { color: #86efac; }
.log-entry.err .meta span { color: #fca5a5; }
.log-entry pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
.muted { color: var(--muted); }
`;

const SCRIPT = `
(function () {
  var cfg = JSON.parse(document.getElementById('cfg').textContent);
  var wsUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + cfg.wsPath;
  var socket = null, nextId = 1;
  var $ = function (id) { return document.getElementById(id); };

  $('endpoint').textContent = wsUrl;
  $('snippet-url').textContent = wsUrl;
  $('copy').addEventListener('click', function () {
    navigator.clipboard.writeText(wsUrl).then(function () { $('copy').textContent = 'Copied'; setTimeout(function () { $('copy').textContent = 'Copy'; }, 1500); });
  });

  var setStatus = function (state, text) {
    $('status').className = 'status ' + state;
    $('status-text').textContent = text;
    $('connect').disabled = state === 'open' || state === 'connecting';
    $('disconnect').disabled = state !== 'open';
    $('send').disabled = state !== 'open';
  };

  var log = function (kind, label, data) {
    var entry = document.createElement('div');
    entry.className = 'log-entry ' + kind;
    var meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = new Date().toLocaleTimeString() + ' · <span></span>';
    meta.querySelector('span').textContent = label;
    var pre = document.createElement('pre');
    pre.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    entry.appendChild(meta); entry.appendChild(pre);
    $('log').appendChild(entry);
    $('log').scrollTop = $('log').scrollHeight;
  };

  var loadMethod = function (method) {
    var params = cfg.examples[method] || {};
    $('request').value = JSON.stringify({ jsonrpc: '2.0', id: nextId, method: method, params: params }, null, 2);
    $('method').value = method;
  };

  $('connect').addEventListener('click', function () {
    setStatus('connecting', 'Connecting...');
    try { socket = new WebSocket(wsUrl); }
    catch (err) { setStatus('error', 'Error'); log('err', 'error', err.message); return; }
    socket.onopen = function () { setStatus('open', 'Connected'); log('in', 'connected', wsUrl); };
    socket.onmessage = function (event) {
      var data;
      try { data = JSON.parse(event.data); } catch (e) { data = event.data; }
      log(data && data.error ? 'err' : 'in', 'received' + (data && data.id !== undefined ? ' · id ' + data.id : ''), data);
    };
    socket.onerror = function () { log('err', 'error', 'The connection failed. If this server requires authentication, connect with a client that sends the credentials in the handshake headers.'); };
    socket.onclose = function (event) { setStatus(event.wasClean ? 'closed' : 'error', event.wasClean ? 'Disconnected' : 'Connection closed'); socket = null; };
  });
  $('disconnect').addEventListener('click', function () { if (socket) socket.close(); });
  $('clear').addEventListener('click', function () { $('log').innerHTML = ''; });
  $('method').addEventListener('change', function () { loadMethod($('method').value); });
  $('send').addEventListener('click', function () {
    var message;
    try { message = JSON.parse($('request').value); }
    catch (err) { log('err', 'invalid JSON', err.message); return; }
    if (message.id === undefined) message.id = nextId;
    if (typeof message.id === 'number' && message.id >= nextId) nextId = message.id + 1;
    socket.send(JSON.stringify(message));
    log('out', 'sent · ' + (message.method || '') + (message.id !== null ? ' · id ' + message.id : ''), message);
    loadMethod(message.method || 'ping');
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-try]'), function (button) {
    button.addEventListener('click', function () {
      loadMethod(button.getAttribute('data-try'));
      $('console').scrollIntoView({ behavior: 'smooth' });
    });
  });

  setStatus('closed', 'Disconnected');
  loadMethod('initialize');
})();
`;

/**
 * @param {object} opts
 * @param {string} opts.name     - Server name (MCP serverInfo.name).
 * @param {string} opts.version  - Server version.
 * @param {string} opts.basePath - Adapter base path ('' or '/something').
 * @returns {string} The HTML page.
 */
function render({ name, version, basePath = '' }) {
  const wsPath = `${basePath}/mcp`;
  const examples = {};
  const groupsHtml = METHOD_GROUPS.map(group => `
    <div class="methods-group">
      <h3>${escapeHtml(group.title)}</h3>
      ${group.methods.map(m => {
        examples[m.method] = m.params;
        return `
      <details class="method">
        <summary><span class="method-name mono">${escapeHtml(m.method)}</span><span class="method-desc">${escapeHtml(m.description)}</span></summary>
        <div class="method-body">
          <pre class="code">${escapeHtml(requestExample(m.method, m.params))}</pre>
          <div><button data-try="${escapeHtml(m.method)}">Try it in the console</button></div>
        </div>
      </details>`;
      }).join('')}
    </div>`).join('');
  const options = METHOD_GROUPS.flatMap(g => g.methods).map(m => `<option value="${escapeHtml(m.method)}">${escapeHtml(m.method)}</option>`).join('');
  // JSON inside <script type="application/json">: only "</" could end the element early.
  const cfg = JSON.stringify({ wsPath, examples }).replace(/<\//g, '<\\/');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(name)} — MCP WebSocket</title>
  <style>${STYLE}</style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="title">
        <span class="badge">MCP</span><span class="badge ws">WebSocket</span>
        <h1>${escapeHtml(name)}</h1>
        <span class="version">v${escapeHtml(version)}</span>
      </div>
      <div class="header-links">
        <a href="${escapeHtml(basePath)}/status" target="_blank" rel="noopener">Status</a>
        <a href="/asyncapi.json" target="_blank" rel="noopener">AsyncAPI spec (JSON)</a>
      </div>
    </div>
  </header>
  <main>
    <section class="card">
      <h2>Connection</h2>
      <div class="card-body">
        <div class="endpoint"><code id="endpoint" class="mono"></code><button id="copy">Copy</button></div>
        <div class="facts">
          <div class="fact"><div class="label">Protocol</div><div class="value">MCP · JSON-RPC 2.0</div></div>
          <div class="fact"><div class="label">Transport</div><div class="value">WebSocket, one channel</div></div>
          <div class="fact"><div class="label">Messages</div><div class="value">JSON text frames</div></div>
          <div class="fact"><div class="label">Responses</div><div class="value">Matched by <span class="mono">id</span></div></div>
        </div>
        <div class="note">
          Requests without <span class="mono">id</span> are notifications and get no response.
          Authentication, when the server has it, is checked in the handshake headers
          (<span class="mono">Authorization</span> or the configured API key header); a browser cannot send them,
          so the console below only connects to a server without authentication.
        </div>
      </div>
    </section>

    <section class="card">
      <h2>Quick start</h2>
      <div class="card-body">
        <pre class="code">// Node.js (npm i ws)
const WebSocket = require('ws');
const ws = new WebSocket('<span id="snippet-url"></span>', { headers: { Authorization: 'Bearer &lt;token&gt;' } });

ws.on('open', () =&gt; {
  ws.send(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'my-client', version: '1.0.0' } }
  }));
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
});
ws.on('message', (data) =&gt; console.log(JSON.parse(data)));</pre>
      </div>
    </section>

    <section class="card">
      <h2>Methods</h2>
      <div class="card-body">${groupsHtml}</div>
    </section>

    <section class="card" id="console">
      <h2>Live console</h2>
      <div class="card-body">
        <div class="row" style="margin-bottom:12px">
          <span id="status" class="status"><span class="dot"></span><span id="status-text"></span></span>
          <button id="connect" class="primary">Connect</button>
          <button id="disconnect">Disconnect</button>
        </div>
        <div class="console">
          <div>
            <div class="row" style="margin-bottom:8px">
              <label class="muted" for="method">Method</label>
              <select id="method">${options}</select>
            </div>
            <textarea id="request" class="mono" spellcheck="false"></textarea>
            <div class="row" style="margin-top:8px"><button id="send" class="primary">Send</button></div>
          </div>
          <div>
            <div class="row" style="margin-bottom:8px;justify-content:space-between">
              <span class="muted">Messages</span>
              <button id="clear" class="danger">Clear</button>
            </div>
            <div id="log" class="log"></div>
          </div>
        </div>
      </div>
    </section>
  </main>
  <script type="application/json" id="cfg">${cfg}</script>
  <script>${SCRIPT}</script>
</body>
</html>`;
}

module.exports = { render, METHOD_GROUPS };
