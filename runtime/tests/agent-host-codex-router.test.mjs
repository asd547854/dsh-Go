// Multi-channel Codex loopback router and session-delete tests.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgentCommands, runAgentCommand } from '../agent-host/lib/agents/commands.js';
import { CODEX_ROUTER_ID } from '../agent-host/lib/agents/codex-router.js';
import { AgentHub } from '../agent-host/lib/agents/hub.js';

const vendor = await import('../agent-host/lib/vendor/agent-backends/agent-backends.mjs');

async function startMockUpstream(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function fixture(t, { routerPort = 0, onlyBackends = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-codex-router-'));
  const names = ['HOME', 'USERPROFILE', 'DSH_HOME', 'PI_CODING_AGENT_DIR'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, {
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    DSH_HOME: join(root, 'dsh'),
    PI_CODING_AGENT_DIR: join(root, 'pi'),
  });

  const deleted = [];
  const sessions = [];
  const dataRoot = join(root, 'agents');

  const codexBackend = {
    id: 'codex',
    descriptor: { label: 'Codex' },
    async detect() { return { installed: true, auth: 'missing' }; },
    catalog: {
      async list() {
        return [{ id: 't1', title: { text: 'Chat 1' }, cwd: '/work', createdAt: 1, updatedAt: 2, model: 'm1' }];
      },
      async delete(sessionId, cwd) {
        deleted.push({ sessionId, cwd });
      },
    },
    async open(target) {
      const listeners = new Set();
      const session = {
        ref: { backendId: 'codex', sessionId: target.kind === 'resume' ? target.sessionId : `s-${sessions.length + 1}` },
        cwd: target.cwd ?? '/work',
        status: 'idle',
        capabilities: {},
        history: async () => [],
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async dispose() { session.status = 'disposed'; },
      };
      sessions.push(session);
      return session;
    },
  };

  const stub = id => ({
    id,
    descriptor: { label: id },
    async detect() { return { installed: false, auth: 'missing' }; },
  });

  const hub = new AgentHub({
    dataRoot,
    codexRouter: { port: routerPort },
    onlyBackends,
    load: async () => ({
      ...vendor,
      claudeBackend: stub('claude'),
      codexBackend,
      ACP_PRESETS: [{ key: 'agy' }, { key: 'pi' }],
      createAcpBackend: spec => stub(`acp:${spec.key}`),
    }),
  });
  const commands = createAgentCommands(hub);

  t.after(async () => {
    await hub.dispose();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const json = file => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined);
  return {
    hub,
    deleted,
    sessions,
    codexChannels: () => json(join(dataRoot, 'backends', 'codex', 'channels.json')),
    codexPrefs: () => json(join(dataRoot, 'backends', 'codex', 'prefs.json')),
    run: message => runAgentCommand(commands, { id: 1, ...message }),
  };
}

test('aggregates multiple responses channels, proxies SSE with prefix stripped, and syncs edits/removals', async t => {
  const seenA = [];
  const seenB = [];
  const urlA = await startMockUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seenA.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('event: response.completed\n');
    res.end('data: {"route":"A"}\n\n');
  });
  const urlB = await startMockUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seenB.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.end('data: {"route":"B"}\n\n');
  });

  const f = fixture(t);

  // Saving the first new `responses` channel automatically activates `codex-router`.
  const chA = await f.run({
    op: 'channel-save',
    name: 'RelayA',
    endpoints: { responses: urlA },
    models: ['gpt-6.1', 'gpt-6.3'],
    key: 'sk-alpha-1111',
  });
  assert.equal(chA.ok, true);
  assert.ok(chA.result.channel.uses.includes('codex'));

  // Adding a second channel exposes BOTH channels' prefixed models in `codex/channels.json`.
  const chB = await f.run({
    op: 'channel-save',
    name: 'RelayB',
    endpoints: { responses: urlB },
    models: ['deepseek-v4', 'deepseek-r'],
    key: 'sk-beta-2222',
  });
  assert.equal(chB.ok, true);
  assert.ok(chB.result.channel.uses.includes('codex'));

  const channelsFile = f.codexChannels();
  assert.equal(channelsFile.active, CODEX_ROUTER_ID);
  const routerRow = channelsFile.channels.find(row => row.id === CODEX_ROUTER_ID);
  assert.ok(routerRow);
  assert.equal(routerRow.tokenRef, undefined);
  assert.deepEqual(routerRow.models, {
    'RelayA/gpt-6.1': 'RelayA/gpt-6.1',
    'RelayA/gpt-6.3': 'RelayA/gpt-6.3',
    'RelayB/deepseek-v4': 'RelayB/deepseek-v4',
    'RelayB/deepseek-r': 'RelayB/deepseek-r',
  });
  assert.match(routerRow.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

  // Listing channels must never adopt `codex-router` as a user channel.
  const listed = await f.run({ op: 'channels' });
  assert.deepEqual(listed.result.channels.map(c => c.id).sort(), ['relaya', 'relayb']);

  // `GET /models` on the loopback router returns all prefixed model IDs.
  const modelsRes = await fetch(`${routerRow.baseUrl}/models`);
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  assert.deepEqual(modelsJson.data.map(m => m.id), [
    'RelayA/gpt-6.1', 'RelayA/gpt-6.3', 'RelayB/deepseek-v4', 'RelayB/deepseek-r',
  ]);

  // `POST /responses` routes to the selected channel with stripped model ID and that channel's key.
  const resA = await fetch(`${routerRow.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'RelayA/gpt-6.3', input: 'hi' }),
  });
  assert.equal(resA.status, 200);
  const textA = await resA.text();
  assert.match(textA, /"route":"A"/);
  assert.equal(seenA.length, 1);
  assert.equal(seenA[0].url, '/v1/responses');
  assert.equal(seenA[0].auth, 'Bearer sk-alpha-1111');
  assert.equal(seenA[0].body.model, 'gpt-6.3');

  const resB = await fetch(`${routerRow.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'RelayB/deepseek-r', input: 'hello' }),
  });
  assert.equal(resB.status, 200);
  assert.match(await resB.text(), /"route":"B"/);
  assert.equal(seenB.length, 1);
  assert.equal(seenB[0].auth, 'Bearer sk-beta-2222');
  assert.equal(seenB[0].body.model, 'deepseek-r');

  // Switching to RelayB sets its first model as preferred default in prefs.json while keeping all models.
  const switched = await f.run({ op: 'channel-use', channelId: 'relayb', backend: 'codex', on: true });
  assert.equal(switched.ok, true);
  assert.equal(f.codexPrefs().model, 'RelayB/deepseek-v4');
  assert.ok(f.codexChannels().channels.find(r => r.id === CODEX_ROUTER_ID).models['RelayA/gpt-6.1']);

  // Disabling Codex turns off `codex-router` cleanly.
  const disabled = await f.run({ op: 'channel-use', channelId: 'relayb', backend: 'codex', on: false });
  assert.equal(disabled.ok, true);
  assert.equal(f.codexChannels().active, undefined);
  assert.equal(f.codexPrefs().model, undefined);

  // Re-enabling and editing models refreshes the router map; removing all channels cleans up `codex-router`.
  await f.run({ op: 'channel-use', channelId: 'relaya', backend: 'codex', on: true });
  await f.run({
    op: 'channel-save',
    channelId: 'relayb',
    name: 'RelayB',
    endpoints: { responses: urlB },
    models: ['deepseek-v5'],
  });
  assert.deepEqual(f.codexChannels().channels.find(r => r.id === CODEX_ROUTER_ID).models, {
    'RelayA/gpt-6.1': 'RelayA/gpt-6.1',
    'RelayA/gpt-6.3': 'RelayA/gpt-6.3',
    'RelayB/deepseek-v5': 'RelayB/deepseek-v5',
  });

  await f.run({ op: 'channel-remove', channelId: 'relaya' });
  await f.run({ op: 'channel-remove', channelId: 'relayb' });
  assert.equal(f.codexChannels().active, undefined);
  assert.equal(f.codexChannels().channels.some(r => r.id === CODEX_ROUTER_ID), false);
});

test('translated channels join Codex on demand; Chat JSON and Anthropic SSE return Responses', async t => {
  const seen = [];
  const url = await startMockUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push({ url: req.url, headers: req.headers, body });
    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":3}}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n');
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }] }));
    }
  });
  const f = fixture(t, { onlyBackends: ['codex', 'claude'] });
  const chat = await f.run({
    op: 'channel-save', name: 'Chat', endpoints: { openai: url }, models: ['same'], key: 'chat-key',
  });
  assert.ok(chat.result.channel.fits.includes('codex'));
  assert.ok(!chat.result.channel.uses.includes('codex'));
  assert.equal(f.codexChannels().active, undefined);
  const enabled = await f.run({ op: 'channel-use', channelId: 'chat', backend: 'codex', on: true });
  assert.equal(enabled.ok, true);
  assert.equal(f.codexPrefs().model, 'Chat/same');
  const messages = await f.run({
    op: 'channel-save', name: 'Messages', endpoints: { anthropic: url }, modelSlots: { default: 'same' }, key: 'messages-key',
  });
  assert.ok(messages.result.channel.uses.includes('codex'));
  const state = f.codexChannels();
  assert.deepEqual(state.channels.map(row => row.id), [CODEX_ROUTER_ID]);
  const router = state.channels[0];
  assert.deepEqual(Object.keys(router.models), ['Chat/same', 'Messages/same']);
  const post = body => fetch(`${router.baseUrl}/v1/responses`, { method: 'POST', body: JSON.stringify(body) });
  vendor.fileCodexPrefs(join(process.env.DSH_HOME, '..', 'agents', 'backends', 'codex')).write({ serviceTier: 'ultrafast' });

  const reply = await post({ model: 'Chat/same', input: 'question', reasoning: { effort: 'high' } });
  assert.equal(reply.status, 200);
  const decoded = await reply.json();
  assert.equal(decoded.model, 'Chat/same');
  assert.equal(decoded.output[0].content[0].text, 'answer');
  assert.equal(seen[0].url, '/v1/chat/completions');
  assert.equal(seen[0].headers.authorization, 'Bearer chat-key');
  assert.equal(seen[0].body.model, 'same');
  assert.equal(seen[0].body.reasoning_effort, 'high');
  assert.equal(seen[0].body.service_tier, 'ultrafast');

  const next = { input: 'follow up', previous_response_id: decoded.id };
  assert.equal((await post({ model: 'Messages/same', ...next })).status, 400);
  assert.equal((await post({ model: 'Chat/same', ...next })).status, 200);
  assert.deepEqual(seen[1].body.messages.map(m => m.content), ['question', 'answer', 'follow up']);

  const stream = await post({ model: 'Messages/same', input: 'hi', reasoning: { effort: 'low' }, stream: true });
  assert.equal(stream.status, 200);
  const text = await stream.text();
  assert.match(text, /event: response.output_text.delta/);
  assert.match(text, /"delta":"hello"/);
  assert.match(text, /event: response.completed/);
  assert.match(text, /"model":"Messages\/same"/);
  assert.equal(seen[2].headers['x-api-key'], 'messages-key');
  assert.equal(seen[2].headers['anthropic-version'], '2023-06-01');
  assert.equal(seen[2].body.model, 'same');
  assert.equal(seen[2].body.thinking.budget_tokens, 2048);
  assert.equal(seen[2].body.service_tier, undefined);

  await f.run({ op: 'channel-remove', channelId: 'messages' });
  assert.equal((await post({ model: 'Messages/same', input: 'stale' })).status, 400);
  assert.equal(seen.length, 3);
  await f.run({ op: 'channel-use', backend: 'codex', channelId: null });
  await f.run({ op: 'channel-save', name: 'Other', endpoints: { anthropic: url }, models: ['new'], key: 'other-key' });
  assert.equal(f.codexChannels().active, undefined);
  await f.run({
    op: 'channel-save', name: 'Native', endpoints: { openai: url, responses: url }, models: ['same'], key: 'native-key',
  });
  assert.equal(f.codexPrefs().model, 'Native/same');
  await post({ model: 'Native/same', input: 'native' });
  assert.equal(seen.at(-1).url, '/v1/responses');
  assert.equal(seen.at(-1).body.input, 'native');
});

test('session-delete closes a live session first and archives it via backend catalog', async t => {
  const f = fixture(t);
  const opened = await f.run({ op: 'open', backend: 'codex', target: { kind: 'resume', sessionId: 't1', cwd: '/work' } });
  assert.equal(opened.ok, true);
  assert.equal(f.sessions[0].status, 'idle');

  const del = await f.run({ op: 'session-delete', backend: 'codex', sessionId: 't1', cwd: '/work' });
  assert.deepEqual(del, { ok: true, result: {} });
  assert.equal(f.sessions[0].status, 'disposed');
  assert.deepEqual(f.deleted, [{ sessionId: 't1', cwd: '/work' }]);
});

test('onlyBackends filters both backends list and channel targets cleanly', async t => {
  const fCodex = fixture(t, { onlyBackends: ['codex'] });
  const listCodex = await fCodex.run({ op: 'list' });
  assert.equal(listCodex.ok, true);
  assert.deepEqual(listCodex.result.backends.map(b => b.id), ['codex']);

  const chCodex = await fCodex.run({ op: 'channels' });
  assert.equal(chCodex.ok, true);
  assert.deepEqual(chCodex.result.targets.map(target => target.backend), ['codex']);

  const fBoth = fixture(t, { onlyBackends: ['codex', 'claude'] });
  const listBoth = await fBoth.run({ op: 'list' });
  assert.equal(listBoth.ok, true);
  assert.deepEqual(listBoth.result.backends.map(b => b.id).sort(), ['claude', 'codex']);

  const chBoth = await fBoth.run({ op: 'channels' });
  assert.equal(chBoth.ok, true);
  assert.deepEqual(chBoth.result.targets.map(target => target.backend).sort(), ['claude', 'codex']);
});

test('codex-router injects service_tier from prefs.json and strips stale service_tier when unset', async t => {
  const seen = [];
  const url = await startMockUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.end('data: {"ok":true}\n\n');
  });

  const f = fixture(t);
  const ch = await f.run({
    op: 'channel-save',
    name: 'RelayA',
    endpoints: { responses: url },
    models: ['gpt-6.3'],
    key: 'sk-tier-test',
  });
  assert.equal(ch.ok, true);

  const routerRow = f.codexChannels().channels.find(r => r.id === CODEX_ROUTER_ID);
  assert.ok(routerRow);
  const codexDir = join(process.env.DSH_HOME, '..', 'agents', 'backends', 'codex');
  const prefs = vendor.fileCodexPrefs(codexDir);

  // Fast mode writes serviceTier: 'fast' -> router injects service_tier: 'fast'.
  prefs.write({ serviceTier: 'fast' });
  await fetch(`${routerRow.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'RelayA/gpt-6.3', input: 'fast' }),
  });
  assert.equal(seen.at(-1).model, 'gpt-6.3');
  assert.equal(seen.at(-1).service_tier, 'fast');

  // Ultra Fast writes serviceTier: 'ultrafast' -> router injects service_tier: 'ultrafast'.
  prefs.write({ serviceTier: 'ultrafast' });
  await fetch(`${routerRow.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'RelayA/gpt-6.3', input: 'ultra' }),
  });
  assert.equal(seen.at(-1).service_tier, 'ultrafast');

  // Resetting to default removes service_tier even if payload already had one.
  prefs.write({ serviceTier: null });
  await fetch(`${routerRow.baseUrl}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'RelayA/gpt-6.3', service_tier: 'fast', input: 'default' }),
  });
  assert.equal(Object.hasOwn(seen.at(-1), 'service_tier'), false);

  // Unknown tiers are ignored when parsing prefs.json.
  prefs.write({ serviceTier: 'invalid-tier' });
  assert.equal(prefs.read().serviceTier, undefined);
});

test('commands service-tier op delegates to session capability and appears in capabilities snapshot', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-service-tier-'));
  const tierChanges = [];
  let currentTier = 'fast';
  const session = {
    ref: { backendId: 'codex', sessionId: 's1' },
    cwd: root,
    status: 'idle',
    capabilities: {
      serviceTier: {
        levels: () => [{ id: 'fast', label: 'Fast' }, { id: 'ultrafast', label: 'Ultra Fast' }],
        current: () => currentTier,
        async set(next) {
          currentTier = next;
          tierChanges.push(next);
        },
      },
    },
    history: async () => [],
    subscribe: () => () => {},
    async dispose() { session.status = 'disposed'; },
  };
  const hub = new AgentHub({
    dataRoot: root,
    load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: { id: 'codex', open: async () => session }, ACP_PRESETS: [] }),
  });
  const commands = createAgentCommands(hub);
  const run = msg => runAgentCommand(commands, { id: 1, ...msg });
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });

  const opened = await run({ op: 'open', backend: 'codex', target: { kind: 'create', cwd: root } });
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.result.capabilities.serviceTier, {
    current: 'fast',
    levels: [{ id: 'fast', label: 'Fast' }, { id: 'ultrafast', label: 'Ultra Fast' }],
  });

  const setUltra = await run({ op: 'service-tier', key: 'codex/s1', serviceTier: 'ultrafast' });
  assert.equal(setUltra.ok, true);
  const clear = await run({ op: 'service-tier', key: 'codex/s1', serviceTier: null });
  assert.equal(clear.ok, true);
  const invalid = await run({ op: 'service-tier', key: 'codex/s1', serviceTier: '' });
  assert.equal(invalid.ok, false);
  assert.deepEqual(tierChanges, ['ultrafast', null]);
});

test('codexBackend exposes fallback effort levels for channel models and handles ultrafast serviceTier', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-fake-bin-'));
  const savedExec = process.env.CODEX_EXECUTABLE;
  const dataDir = join(root, 'codex-data');
  const homeDir = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const mockScript = join(root, 'mock-codex.mjs');
  writeFileSync(mockScript, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.177.4\\n');
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let effort = 'medium';
let model = 'RelayA/gpt-6.3';
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  switch (msg.method) {
    case 'initialize':
      return send({ id: msg.id, result: { userAgent: 'codex-cli/0.177.4', codexHome: ${JSON.stringify(homeDir)} } });
    case 'config/read':
      return send({ id: msg.id, result: { config: {} } });
    case 'model/list':
      return send({
        id: msg.id,
        result: {
          data: [{
            id: 'gpt-5.4',
            model: 'gpt-5.4',
            displayName: 'GPT 5.4',
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'xhigh' }],
          }],
        },
      });
    case 'collaborationMode/list':
      return send({ id: msg.id, result: { data: [] } });
    case 'thread/start':
      if (msg.params?.serviceTier === 'ultrafast') {
        return send({ id: msg.id, error: { code: -32602, message: 'unknown serviceTier' } });
      }
      model = msg.params?.model ?? model;
      return send({
        id: msg.id,
        result: {
          thread: { id: 'thr-1', cwd: msg.params?.cwd ?? '/', model, modelProvider: 'dshtui-codex-router' },
          model,
          modelProvider: 'dshtui-codex-router',
          reasoningEffort: effort,
          approvalPolicy: 'never',
          sandbox: { type: 'dangerFullAccess' },
        },
      });
    case 'thread/settings/update':
      if (msg.params?.serviceTier === 'ultrafast') {
        return send({ id: msg.id, error: { code: -32602, message: 'unknown serviceTier' } });
      }
      if (msg.params?.serviceTier === 'fast') {
        writeFileSync(${JSON.stringify(join(root, 'mock-accepted-fast'))}, 'fast');
      }
      if (msg.params?.effort !== undefined) effort = msg.params.effort;
      if (msg.params?.model !== undefined) model = msg.params.model;
      return send({ id: msg.id, result: {} });
    default:
      return send({ id: msg.id, result: { data: [] } });
  }
});
`, 'utf8');

  let wrapper;
  if (process.platform === 'win32') {
    wrapper = join(root, 'codex.cmd');
    writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    wrapper = join(root, 'codex');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, 'utf8');
    chmodSync(wrapper, 0o755);
  }
  process.env.CODEX_EXECUTABLE = wrapper;

  // Pre-seed codex/channels.json withRelayA/gpt-6.3 and RelayA/gpt-5.4.
  writeFileSync(join(dataDir, 'channels.json'), JSON.stringify({
    active: 'codex-router',
    channels: [{
      id: 'codex-router',
      name: 'All Channels',
      baseUrl: 'http://127.0.0.1:18789',
      wireApi: 'responses',
      models: { 'RelayA/gpt-6.3': 'RelayA/gpt-6.3', 'RelayA/gpt-5.4': 'RelayA/gpt-5.4' },
    }],
  }), 'utf8');
  vendor.fileCodexPrefs(dataDir).write({ model: 'RelayA/gpt-6.3', serviceTier: 'ultrafast' });

  t.after(async () => {
    await vendor.closeAllCodexHubs?.().catch(() => {});
    if (savedExec === undefined) delete process.env.CODEX_EXECUTABLE;
    else process.env.CODEX_EXECUTABLE = savedExec;
    rmSync(root, { recursive: true, force: true });
  });

  const events = [];
  const session = await vendor.codexBackend.open(
    { kind: 'create', cwd: root },
    { cwd: root, dataDir, appVersion: 'test', sandboxAvailable: false, locale: () => 'zh', debug: () => {}, warn: () => {} },
  );
  t.after(() => session.dispose().catch(() => {}));
  session.subscribe(batch => events.push(...batch));

  // Unlisted custom channel model gets standard fallback effort levels and allows changing effort.
  assert.deepEqual(
    session.capabilities.effort.levels().map(l => l.id),
    ['low', 'medium', 'high', 'xhigh'],
  );
  await session.capabilities.effort.set('xhigh');
  assert.equal(session.capabilities.effort.current(), 'xhigh');

  // Listed model strips `RelayA/` prefix and inherits its upstream row's supported efforts.
  await session.capabilities.models.set({ model: 'RelayA/gpt-5.4' });
  assert.deepEqual(
    session.capabilities.effort.levels().map(l => l.id),
    ['medium', 'xhigh'],
  );

  // serviceTier stays preserved on ultrafast even when codex binary rejects it via invalidParams,
  // and `/fast` switches it to fast cleanly.
  assert.equal(session.capabilities.serviceTier.current(), 'ultrafast');
  const cmds = await session.capabilities.commands.list();
  assert.ok(cmds.some(c => c.name === 'fast'));
  const res = await session.submit({ text: '/fast fast', clientMessageId: 'cmd-1' }, 'turn');
  assert.equal(res.accepted, true);
  assert.equal(session.capabilities.serviceTier.current(), 'fast');
  assert.equal(vendor.fileCodexPrefs(dataDir).read().serviceTier, 'fast');
  assert.ok(events.some(e => e.type === 'serviceTier.changed' && e.serviceTier === 'fast'));
  assert.equal(existsSync(join(root, 'mock-accepted-fast')), true);
});
