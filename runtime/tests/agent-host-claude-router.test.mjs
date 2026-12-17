// Multi-channel Claude loopback router, protocol translation (OpenAI Chat & Responses -> Anthropic),
// and createClaudeControls channel-model gating/effort tests.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAgentCommands, runAgentCommand } from '../agent-host/lib/agents/commands.js';
import {
  CLAUDE_ROUTER_ID,
  anthropicToOpenAIChat,
  anthropicToOpenAIResponses,
  openAIChatToAnthropicResponse,
  openAIResponsesToAnthropicResponse,
} from '../agent-host/lib/agents/claude-router.js';
import { AgentHub } from '../agent-host/lib/agents/hub.js';

const vendor = await import('../agent-host/lib/vendor/agent-backends/agent-backends.mjs');

async function startMockUpstream(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function fixture(t, { routerPort = 0, useRealClaudeControls = false, rejectCustomSetModel = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-claude-router-'));
  const names = ['HOME', 'USERPROFILE', 'DSH_HOME', 'PI_CODING_AGENT_DIR'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, {
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    DSH_HOME: join(root, 'dsh'),
    PI_CODING_AGENT_DIR: join(root, 'pi'),
  });

  const sessions = [];
  const dataRoot = join(root, 'agents');
  const setModelCalls = [];

  if (useRealClaudeControls) {
    const sdkFile = join(root, 'mock-claude-sdk.mjs');
    const stateFile = join(root, 'mock-sdk-state.json');
    writeFileSync(stateFile, JSON.stringify({ rejectCustomSetModel }), 'utf8');
    globalThis.__MOCK_CLAUDE_SDK_HOOK__ = {
      setModelCalls,
      rejectCustomSetModel,
    };
    writeFileSync(sdkFile, `
      export async function resolveSettings() { return { effective: {} }; }
      export function query({ options }) {
        const hook = globalThis.__MOCK_CLAUDE_SDK_HOOK__;
        const builtinModels = [
          { value: 'default', displayName: 'Default', description: 'Built-in Sonnet', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'medium', 'high'] },
          { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: 'Built-in Opus', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
        ];
        let done;
        const closedPromise = new Promise(resolve => { done = resolve; });
        return {
          options,
          async initializationResult() {
            return {
              model: options.model ?? 'claude-sonnet-4-6',
              models: builtinModels,
              commands: [{ name: 'help', description: 'Help', argumentHint: '' }],
              capabilities: ['lifecycle'],
            };
          },
          async supportedModels() { return builtinModels; },
          async supportedCommands() { return [{ name: 'help', description: 'Help', argumentHint: '' }]; },
          async mcpServerStatus() { return []; },
          async getContextUsage() { return { categories: [], totalTokens: 0, maxTokens: 200000 }; },
          async setModel(m) {
            hook.setModelCalls.push(m);
            if (hook.rejectCustomSetModel && m !== 'default' && !builtinModels.some(row => row.value === m)) {
              throw new Error('Invalid model: ' + m);
            }
          },
          async applyFlagSettings() {},
          async setPermissionMode(mode) { return { mode }; },
          close() { done(); },
          async *[Symbol.asyncIterator]() { await closedPromise; },
        };
      }
    `, 'utf8');
    vendor.useClaudeSdkModule(pathToFileURL(sdkFile).href, '0.2.87');
  }

  const fakeClaudeBackend = {
    id: 'claude',
    descriptor: { label: 'Claude Code' },
    async detect() { return { installed: true, auth: 'missing' }; },
    catalog: {
      async list() { return []; },
    },
    async open(target) {
      const listeners = new Set();
      const session = {
        ref: { backendId: 'claude', sessionId: target.kind === 'resume' ? target.sessionId : `c-${sessions.length + 1}` },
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
    claudeRouter: { port: routerPort },
    load: async () => ({
      ...vendor,
      claudeBackend: useRealClaudeControls ? vendor.claudeBackend : fakeClaudeBackend,
      codexBackend: stub('codex'),
      ACP_PRESETS: [{ key: 'agy' }, { key: 'pi' }],
      createAcpBackend: spec => stub(`acp:${spec.key}`),
    }),
  });
  const commands = createAgentCommands(hub);

  t.after(async () => {
    delete globalThis.__MOCK_CLAUDE_SDK_HOOK__;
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
    dataRoot,
    sessions,
    setModelCalls,
    claudeChannels: () => json(join(dataRoot, 'backends', 'claude', 'channels.json')),
    claudePrefs: () => json(join(dataRoot, 'backends', 'claude', 'prefs.json')),
    run: message => runAgentCommand(commands, { id: 1, ...message }),
  };
}

function parseSseEvents(raw) {
  const events = [];
  for (const block of raw.trim().split(/\r?\n\r?\n/)) {
    let event = 'message';
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (data.length > 0) events.push({ event, data: JSON.parse(data.join('\n')) });
  }
  return events;
}

test('channels with openai or responses endpoints fit claude, aggregate into claude-router, and deactivate cleanly', async t => {
  const anthropicUrl = await startMockUpstream(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'deepseek-chat', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const openaiUrl = await startMockUpstream(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  const f = fixture(t);

  // An OpenAI-only channel now fits Claude!
  const chOpenai = await f.run({
    op: 'channel-save',
    name: 'OpenRouter',
    endpoints: { openai: openaiUrl },
    models: ['gpt-5', 'qwen3-coder'],
    key: 'sk-openrouter-1111',
  });
  assert.equal(chOpenai.ok, true);
  assert.ok(chOpenai.result.channel.fits.includes('claude'));
  assert.ok(chOpenai.result.channel.uses.includes('claude'));

  // Saving an Anthropic channel also joins the unified claude-router map.
  const chAnthropic = await f.run({
    op: 'channel-save',
    name: 'DeepSeek',
    endpoints: { anthropic: anthropicUrl.replace(/\/v1$/, '') },
    models: ['deepseek-flash[1m]'],
    key: 'sk-deepseek-2222',
  });
  assert.equal(chAnthropic.ok, true);
  assert.ok(chAnthropic.result.channel.uses.includes('claude'));

  const channelsFile = f.claudeChannels();
  assert.equal(channelsFile.active, CLAUDE_ROUTER_ID);
  const routerRow = channelsFile.channels.find(row => row.id === CLAUDE_ROUTER_ID);
  assert.ok(routerRow);
  assert.equal(routerRow.tokenRef, undefined);
  assert.equal(routerRow.env?.ANTHROPIC_AUTH_TOKEN, 'dsh-claude-router');
  assert.deepEqual(routerRow.models, {
    'OpenRouter/gpt-5': 'OpenRouter/gpt-5',
    'OpenRouter/qwen3-coder': 'OpenRouter/qwen3-coder',
    'DeepSeek/deepseek-flash[1m]': 'DeepSeek/deepseek-flash[1m]',
  });

  // Listing channels must never adopt `claude-router` as a fake user channel.
  const listed = await f.run({ op: 'channels' });
  assert.equal(listed.result.channels.some(ch => ch.id === CLAUDE_ROUTER_ID), false);

  // Turning Claude off for a channel deactivates `claude-router` and closes live Claude sessions.
  const created = await f.run({ op: 'open', backend: 'claude', target: { kind: 'create', cwd: '/work' } });
  assert.equal(created.ok, true);
  assert.equal(f.sessions[0].status, 'idle');

  const off = await f.run({ op: 'channel-use', channelId: chOpenai.result.channel.id, backend: 'claude', on: false });
  assert.equal(off.ok, true);
  assert.deepEqual(off.result.channel.uses, []);
  assert.equal(f.claudeChannels().active, undefined);
  assert.equal(f.claudePrefs().model, undefined);
  assert.equal(f.sessions[0].status, 'disposed');
});

test('claude-router proxies native anthropic (preserving key + SSE model), openai chat, responses, and count_tokens', async t => {
  const seen = { anthropic: [], openai: [], responses: [] };

  const anthropicBase = (await startMockUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.anthropic.push({ url: req.url, apiKey: req.headers['x-api-key'], auth: req.headers.authorization, body });
    if (req.url.includes('count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not supported"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_a1","type":"message","role":"assistant","model":"deepseek-flash","content":[],"usage":{"input_tokens":5,"output_tokens":0}}}\n\n');
    res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi from anthropic"}}\n\n');
    res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
    res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":3}}\n\n');
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  })).replace(/\/v1$/, '');

  const openaiBase = await startMockUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.openai.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"id":"chat_1","choices":[{"index":0,"delta":{"reasoning_content":"let me check"}}]}\n\n');
    res.write('data: {"id":"chat_1","choices":[{"index":0,"delta":{"content":"Working on it"}}]}\n\n');
    res.write('data: {"id":"chat_1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Bash","arguments":"{\\"cmd\\":"}}]}}]}\n\n');
    res.write('data: {"id":"chat_1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ls\\"}"}}]}}]}\n\n');
    res.write('data: {"id":"chat_1","choices":[{"index":0,"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\n');
    res.end('data: [DONE]\n\n');
  });

  const responsesBase = await startMockUpstream(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.responses.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n');
    res.write('event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"pondering"}\n\n');
    res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Done"}\n\n');
    res.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":7,"output_tokens":4}}}\n\n');
  });

  const f = fixture(t);
  await f.run({ op: 'channel-save', name: 'DeepSeek', endpoints: { anthropic: anthropicBase }, models: ['deepseek-flash[1m]'], key: 'sk-ds-key' });
  await f.run({ op: 'channel-save', name: 'OpenAI', endpoints: { openai: openaiBase }, models: ['gpt-4o'], key: 'sk-oai-key' });
  await f.run({ op: 'channel-save', name: 'RespRelay', endpoints: { responses: responsesBase }, models: ['gpt-5.4'], key: 'sk-resp-key' });

  const routerUrl = f.claudeChannels().channels.find(c => c.id === CLAUDE_ROUTER_ID).baseUrl;

  // 1) Native Anthropic passthrough: strips channel prefix + [1m], keeps router key in message_start, count_tokens falls back on 404
  const resAnth = await fetch(`${routerUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'DeepSeek/deepseek-flash[1m]',
      max_tokens: 100,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(resAnth.status, 200);
  const anthEvents = parseSseEvents(await resAnth.text());
  assert.equal(seen.anthropic[0].body.model, 'deepseek-flash');
  assert.equal(seen.anthropic[0].apiKey, 'sk-ds-key');
  assert.equal(seen.anthropic[0].auth, 'Bearer sk-ds-key');
  assert.equal(anthEvents[0].data.message.model, 'DeepSeek/deepseek-flash[1m]');

  const countAnth = await fetch(`${routerUrl}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'DeepSeek/deepseek-flash[1m]', messages: [{ role: 'user', content: 'hello world' }] }),
  });
  assert.equal(countAnth.status, 200);
  assert.ok((await countAnth.json()).input_tokens >= 1);

  // 2) OpenAI Chat Completions bridge: translates SSE thinking + text + tool_use
  const resOai = await fetch(`${routerUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'OpenAI/gpt-4o',
      max_tokens: 512,
      stream: true,
      system: 'Be helpful',
      tools: [{ name: 'Bash', description: 'Run cmd', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'list files' }] }],
    }),
  });
  assert.equal(resOai.status, 200);
  const oaiEvents = parseSseEvents(await resOai.text());
  assert.equal(seen.openai[0].body.model, 'gpt-4o');
  assert.equal(seen.openai[0].auth, 'Bearer sk-oai-key');
  assert.equal(oaiEvents[0].event, 'message_start');
  assert.equal(oaiEvents[0].data.message.model, 'OpenAI/gpt-4o');
  assert.ok(oaiEvents.some(e => e.data.type === 'content_block_delta' && e.data.delta?.type === 'thinking_delta' && e.data.delta.thinking === 'let me check'));
  assert.ok(oaiEvents.some(e => e.data.type === 'content_block_delta' && e.data.delta?.type === 'text_delta' && e.data.delta.text === 'Working on it'));
  assert.ok(oaiEvents.some(e => e.data.type === 'content_block_start' && e.data.content_block?.type === 'tool_use' && e.data.content_block.name === 'Bash'));
  const jsonDeltas = oaiEvents
    .filter(e => e.data.type === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
    .map(e => e.data.delta.partial_json)
    .join('');
  assert.equal(jsonDeltas, '{"cmd":"ls"}');
  const msgDelta = oaiEvents.find(e => e.data.type === 'message_delta');
  assert.equal(msgDelta.data.delta.stop_reason, 'tool_use');
  assert.equal(msgDelta.data.usage.input_tokens, 12);
  assert.equal(msgDelta.data.usage.output_tokens, 8);

  // 3) Internal Claude slot fallback (e.g. haiku title call) routes to prefs.json active model (`DeepSeek/deepseek-flash[1m]`)
  const internalCountBefore = seen.anthropic.length;
  await fetch(`${routerUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'title' }] }),
  });
  assert.equal(seen.anthropic.length, internalCountBefore + 1);
  assert.equal(seen.anthropic.at(-1).body.model, 'deepseek-flash');

  // 4) OpenAI Responses bridge + local count_tokens
  const resResp = await fetch(`${routerUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'RespRelay/gpt-5.4',
      max_tokens: 100,
      stream: true,
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(resResp.status, 200);
  const respEvents = parseSseEvents(await resResp.text());
  assert.equal(seen.responses[0].body.model, 'gpt-5.4');
  assert.deepEqual(seen.responses[0].body.reasoning, { effort: 'high' });
  assert.ok(respEvents.some(e => e.data.delta?.type === 'thinking_delta' && e.data.delta.thinking === 'pondering'));
  assert.ok(respEvents.some(e => e.data.delta?.type === 'text_delta' && e.data.delta.text === 'Done'));
  assert.equal(respEvents.find(e => e.data.type === 'message_delta').data.usage.output_tokens, 4);

  const countResp = await fetch(`${routerUrl}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'RespRelay/gpt-5.4', messages: [{ role: 'user', content: 'count me please' }] }),
  });
  assert.equal(countResp.status, 200);
  assert.ok((await countResp.json()).input_tokens >= 1);
});

test('pure OpenAI Chat & Responses converters handle multi-turn tool_use/tool_result and non-streaming responses', () => {
  const chatReq = anthropicToOpenAIChat({
    system: [{ type: 'text', text: 'System A' }],
    max_tokens: 256,
    tools: [{ name: 'Read', description: 'Read file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
    tool_choice: { type: 'any' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Read foo.txt' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'foo.txt' } }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'file body' }] },
          { type: 'text', text: 'Summarize it' },
        ],
      },
    ],
  }, 'gpt-4o');
  assert.equal(chatReq.tool_choice, 'required');
  assert.deepEqual(chatReq.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'user']);
  assert.equal(chatReq.messages[2].tool_calls[0].function.arguments, '{"path":"foo.txt"}');
  assert.equal(chatReq.messages[3].tool_call_id, 'tu_1');
  assert.equal(chatReq.messages[3].content, 'file body');

  const chatRes = openAIChatToAnthropicResponse({
    id: 'c1',
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        reasoning_content: 'check first',
        content: 'Calling Read',
        tool_calls: [{ id: 'tc_9', function: { name: 'Read', arguments: '{"path":"a.js"}' } }],
      },
    }],
    usage: { prompt_tokens: 20, completion_tokens: 9 },
  }, 'Relay/gpt-4o');
  assert.equal(chatRes.stop_reason, 'tool_use');
  assert.deepEqual(chatRes.content, [
    { type: 'thinking', thinking: 'check first' },
    { type: 'text', text: 'Calling Read' },
    { type: 'tool_use', id: 'tc_9', name: 'Read', input: { path: 'a.js' } },
  ]);

  const respReq = anthropicToOpenAIResponses({
    system: 'Be concise',
    max_tokens: 8,
    tool_choice: { type: 'tool', name: 'Write' },
    tools: [{ name: 'Write', input_schema: { type: 'object' } }],
    messages: [
      { role: 'assistant', content: [{ type: 'text', text: 'Sure' }, { type: 'tool_use', id: 'tu_2', name: 'Write', input: { a: 1 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'written' }] },
    ],
  }, 'gpt-5.4');
  assert.equal(respReq.max_output_tokens, 16);
  assert.deepEqual(respReq.tool_choice, { type: 'function', name: 'Write' });
  assert.deepEqual(respReq.input.map(i => i.type ?? i.role), ['assistant', 'function_call', 'function_call_output']);

  const respRes = openAIResponsesToAnthropicResponse({
    id: 'r1',
    output: [
      { type: 'reasoning', summary: [{ text: 'thought' }] },
      { type: 'function_call', call_id: 'fc_1', name: 'Write', arguments: '{"a":1}' },
    ],
    usage: { input_tokens: 10, output_tokens: 5 },
  }, 'Relay/gpt-5.4');
  assert.equal(respRes.stop_reason, 'tool_use');
  assert.deepEqual(respRes.content, [
    { type: 'thinking', thinking: 'thought' },
    { type: 'tool_use', id: 'fc_1', name: 'Write', input: { a: 1 } },
  ]);
});

test('createClaudeControls hides built-in models when channel models exist, switches custom models, and exposes efforts', async t => {
  const f = fixture(t, { useRealClaudeControls: true, rejectCustomSetModel: true });
  await f.run({
    op: 'channel-save',
    name: 'OpenRouter',
    endpoints: { openai: 'https://openrouter.example.com/api/v1' },
    models: ['deepseek-chat', 'qwen3-coder'],
    key: 'sk-test-or',
  });

  const created = await f.run({ op: 'open', backend: 'claude', target: { kind: 'create', cwd: process.cwd() } });
  assert.equal(created.ok, true);
  assert.deepEqual(
    created.result.capabilities.models.options.map(o => o.id),
    ['OpenRouter/deepseek-chat', 'OpenRouter/qwen3-coder'],
  );
  assert.equal(created.result.capabilities.models.current, 'OpenRouter/deepseek-chat');
  assert.ok(created.result.capabilities.effort.levels.length >= 4);

  // Switching to another channel model falls back gracefully to `default` in SDK while recording `prefs.model`.
  const switched = await f.run({ op: 'model', key: created.result.key, model: 'OpenRouter/qwen3-coder' });
  assert.equal(switched.ok, true);
  assert.equal(f.claudePrefs().model, 'OpenRouter/qwen3-coder');
  assert.deepEqual(f.setModelCalls, ['OpenRouter/qwen3-coder', 'default']);
});
