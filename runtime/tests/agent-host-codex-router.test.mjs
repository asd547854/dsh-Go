// Multi-channel Codex loopback router and session-delete tests.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

test('onlyBackends filters both backends list and channel targets to Codex only', async t => {
  const f = fixture(t, { onlyBackends: ['codex'] });
  const listReply = await f.run({ op: 'list' });
  assert.equal(listReply.ok, true);
  assert.deepEqual(listReply.result.backends.map(b => b.id), ['codex']);

  const chReply = await f.run({ op: 'channels' });
  assert.equal(chReply.ok, true);
  assert.deepEqual(chReply.result.targets.map(target => target.backend), ['codex']);
});
