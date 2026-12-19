// Local Anthropic Messages loopback router & protocol bridge for Claude Agent:
// exposes models from every configured channel (`anthropic`, `openai`, or
// `responses`) under `<channelName>/<modelId>`, translating OpenAI Chat /
// Responses protocols to Anthropic Messages on the fly when needed.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { credentialScopeOf, writeJson } from './api-keys.js';

export const CLAUDE_ROUTER_ID = 'claude-router';
export const CLAUDE_ROUTER_NAME = 'All Channels';
export const DEFAULT_CLAUDE_ROUTER_PORT = 18790;

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const HOP_BY_HOP_REQ = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding',
  'authorization', 'x-api-key', 'accept-encoding', 'keep-alive', 'proxy-connection', 'upgrade',
]);
const HOP_BY_HOP_RES = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
]);
const CLAUDE_PROTOCOL_ORDER = ['anthropic', 'openai', 'responses'];

export const claudeModelKey = (channelName, modelId) => `${channelName}/${modelId}`;

function channelTokenRef(module, dataRoot, channelId) {
  const tokens = module.fileChannelTokens(undefined);
  const scoped = module.channelTokenRef(`dsh-go-ch-${credentialScopeOf(dataRoot)}-${channelId}`);
  return tokens.read(scoped) === undefined
    ? module.channelTokenRef(`dsh-go-channel-${channelId}`)
    : scoped;
}

export const stripContextTag = modelId => (typeof modelId === 'string'
  ? modelId.trim().replace(/\[[^\]]*\]$/, '')
  : '');

function stripChannelPrefix(channelName, value) {
  if (typeof value !== 'string') return '';
  const prefix = `${channelName}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Picks the best Claude-usable endpoint on a channel (`anthropic` > `openai` > `responses`). */
export function claudeRoutableEndpoint(channel) {
  const endpoints = channel?.endpoints;
  if (!endpoints || typeof endpoints !== 'object') return null;
  for (const protocol of CLAUDE_PROTOCOL_ORDER) {
    const raw = endpoints[protocol];
    if (typeof raw === 'string' && raw.trim() !== '') {
      return { protocol, baseUrl: raw.trim().replace(/\/+$/, '') };
    }
  }
  return null;
}

/** Collects every Claude-routable model across `model-channels.json` and legacy Claude rows. */
export function collectClaudeRoutes({ module, dataRoot }) {
  const routes = new Map();
  const models = {};
  const channelsFile = join(dataRoot, 'model-channels.json');
  const claudeChannelsFile = join(dataRoot, 'backends', 'claude', 'channels.json');

  const modelChannels = readJsonSafe(channelsFile)?.channels;
  const knownIds = new Set();

  if (Array.isArray(modelChannels)) {
    for (const channel of modelChannels) {
      if (!channel || typeof channel.id !== 'string' || typeof channel.name !== 'string') continue;
      knownIds.add(channel.id);
      if (typeof channel.native?.claude === 'string') knownIds.add(channel.native.claude);
      const picked = claudeRoutableEndpoint(channel);
      if (!picked || !Array.isArray(channel.models) || channel.models.length === 0) continue;
      const tokenRef = channelTokenRef(module, dataRoot, channel.id);
      const channelName = channel.name.trim();
      for (const rawModel of channel.models) {
        if (typeof rawModel !== 'string') continue;
        const model = rawModel.trim();
        if (!model) continue;
        const key = claudeModelKey(channelName, model);
        if (routes.has(key)) continue;
        routes.set(key, {
          key,
          channelId: channel.id,
          channelName,
          protocol: picked.protocol,
          baseUrl: picked.baseUrl,
          model,
          tokenRef,
        });
        models[key] = key;
      }
    }
  }

  const legacyRows = readJsonSafe(claudeChannelsFile)?.channels;
  if (Array.isArray(legacyRows)) {
    for (const row of legacyRows) {
      if (!row || typeof row.id !== 'string' || row.id === CLAUDE_ROUTER_ID || knownIds.has(row.id)) continue;
      const baseUrl = typeof row.baseUrl === 'string' ? row.baseUrl.trim().replace(/\/+$/, '') : '';
      if (!baseUrl || typeof row.tokenRef !== 'string' || !row.tokenRef) continue;
      const channelName = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.id;
      const rawModels = [];
      for (const [mKey, mActual] of Object.entries(row.models ?? {})) {
        const raw = stripChannelPrefix(channelName, typeof mActual === 'string' && mActual.trim() ? mActual.trim() : mKey);
        if (raw) rawModels.push(raw);
      }
      if (rawModels.length === 0 && typeof row.env?.ANTHROPIC_MODEL === 'string' && row.env.ANTHROPIC_MODEL.trim()) {
        rawModels.push(row.env.ANTHROPIC_MODEL.trim());
      }
      for (const raw of rawModels) {
        const key = claudeModelKey(channelName, raw);
        if (routes.has(key)) continue;
        routes.set(key, {
          key,
          channelId: row.id,
          channelName,
          protocol: 'anthropic',
          baseUrl,
          model: raw,
          tokenRef: row.tokenRef,
        });
        models[key] = key;
      }
    }
  }

  return { routes, models };
}

/**
 * Updates the `claude-router` entry in `backends/claude/channels.json` and reconciles
 * `prefs.json`. Leaves `tokenRef` absent so `channels.js` `#adopt()` ignores the row.
 */
export function syncClaudeRouter({ module, dataRoot, port, mode = 'sync', preferredModel, debug } = {}) {
  const claudeDir = join(dataRoot, 'backends', 'claude');
  const claudeChannelsFile = join(claudeDir, 'channels.json');
  const existing = readJsonSafe(claudeChannelsFile);
  const data = existing && typeof existing === 'object' && Array.isArray(existing.channels)
    ? { ...existing, channels: [...existing.channels] }
    : { channels: [] };

  const { models } = collectClaudeRoutes({ module, dataRoot });
  const keys = Object.keys(models);
  const hasModels = keys.length > 0;
  const prefs = module.fileClaudePrefs(claudeDir, debug);

  if (!hasModels) {
    data.channels = data.channels.filter(row => row?.id !== CLAUDE_ROUTER_ID);
    if (data.active === CLAUDE_ROUTER_ID) {
      delete data.active;
      prefs.write({ model: null });
    }
    if (existing !== undefined) writeJson(claudeChannelsFile, data);
    return { active: data.active ?? null, models };
  }

  if (mode === 'deactivate') {
    data.channels = data.channels.filter(row => row?.id !== CLAUDE_ROUTER_ID);
    delete data.active;
    writeJson(claudeChannelsFile, data);
    prefs.write({ model: null });
    return { active: null, models };
  }

  const routerRow = {
    id: CLAUDE_ROUTER_ID,
    name: CLAUDE_ROUTER_NAME,
    baseUrl: `http://127.0.0.1:${port}`,
    models,
    env: {
      ANTHROPIC_AUTH_TOKEN: 'dsh-claude-router',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  };
  const idx = data.channels.findIndex(row => row?.id === CLAUDE_ROUTER_ID);
  if (idx >= 0) data.channels[idx] = routerRow;
  else data.channels.push(routerRow);

  if (mode === 'activate' || (typeof data.active === 'string' && data.active !== '')) {
    data.active = CLAUDE_ROUTER_ID;
  }

  writeJson(claudeChannelsFile, data);

  if (data.active === CLAUDE_ROUTER_ID) {
    const current = prefs.read()?.model;
    if (preferredModel && Object.hasOwn(models, preferredModel)) {
      prefs.write({ model: preferredModel });
    } else if (!current || !Object.hasOwn(models, current)) {
      prefs.write({ model: keys[0] });
    }
  }

  return { active: data.active ?? null, models };
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendAnthropicError(res, status, type, message) {
  sendJson(res, status, {
    type: 'error',
    error: { type, message: String(message || 'Upstream request failed') },
  });
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw Object.assign(new Error('request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const CLAUDE_SLOT_NAMES = new Set(['default', 'sonnet', 'opus', 'haiku', 'fable']);

function resolveRoute(routes, requestedModel, prefsModel) {
  const hasValidPref = typeof prefsModel === 'string' && routes.has(prefsModel);
  if (typeof requestedModel === 'string' && requestedModel.trim() !== '') {
    const reqTrimmed = requestedModel.trim();
    if (routes.has(reqTrimmed)) return routes.get(reqTrimmed);
    const reqStripped = stripContextTag(reqTrimmed);
    for (const route of routes.values()) {
      if (stripContextTag(route.key) === reqStripped) return route;
    }
    const lower = reqStripped.toLowerCase();
    if (hasValidPref && (CLAUDE_SLOT_NAMES.has(lower) || lower.startsWith('claude-'))) {
      return routes.get(prefsModel);
    }
    if (hasValidPref) {
      const prefRoute = routes.get(prefsModel);
      if (stripContextTag(prefRoute.model) === reqStripped) return prefRoute;
    }
    for (const route of routes.values()) {
      if (stripContextTag(route.model) === reqStripped) return route;
    }
  }
  if (hasValidPref) return routes.get(prefsModel);
  return routes.values().next().value;
}

function targetUrlOf(baseUrl, reqUrl, defaultPath) {
  let path = typeof reqUrl === 'string' && reqUrl.length > 0 ? reqUrl : defaultPath;
  if (!path.startsWith('/')) path = `/${path}`;
  if (baseUrl.endsWith('/v1') && (path === '/v1' || path.startsWith('/v1/') || path.startsWith('/v1?'))) {
    path = path.slice(3) || '/';
  }
  return `${baseUrl}${path}`;
}

function isOfficialAnthropic(baseUrl) {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return false;
  }
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object') {
      if (typeof block.text === 'string') parts.push(block.text);
      else if (block.type === 'thinking' && typeof block.thinking === 'string') parts.push(block.thinking);
    }
  }
  return parts.join('\n');
}

function imagePartToUrl(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.type === 'url' && typeof source.url === 'string' && source.url) return source.url;
  if (source.type === 'base64' && typeof source.data === 'string') {
    const mediaType = typeof source.media_type === 'string' && source.media_type ? source.media_type : 'image/png';
    return `data:${mediaType};base64,${source.data}`;
  }
  return null;
}

function serializeToolResultContent(block) {
  const raw = block?.content;
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return raw === undefined ? '' : JSON.stringify(raw);
  const texts = [];
  for (const item of raw) {
    if (typeof item === 'string') texts.push(item);
    else if (item && typeof item === 'object') {
      if (typeof item.text === 'string') texts.push(item.text);
      else if (item.type === 'image') texts.push('[image]');
      else texts.push(JSON.stringify(item));
    }
  }
  return texts.join('\n');
}

function translateToolChoice(choice) {
  if (!choice) return undefined;
  if (typeof choice === 'string') {
    if (choice === 'any') return 'required';
    return choice;
  }
  if (typeof choice === 'object') {
    if (choice.type === 'auto') return 'auto';
    if (choice.type === 'any') return 'required';
    if (choice.type === 'none') return 'none';
    if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name) {
      return { type: 'function', function: { name: choice.name } };
    }
  }
  return undefined;
}

/** Rough token estimator for `/v1/messages/count_tokens` fallbacks. */
export function estimateTokens(body) {
  if (!body || typeof body !== 'object') return 1;
  let chars = 0;
  if (typeof body.system === 'string') chars += body.system.length;
  else if (Array.isArray(body.system)) chars += JSON.stringify(body.system).length;
  if (Array.isArray(body.messages)) chars += JSON.stringify(body.messages).length;
  if (Array.isArray(body.tools)) chars += JSON.stringify(body.tools).length;
  return Math.max(1, Math.ceil(chars / 3.5));
}

/** Translates an Anthropic `/v1/messages` payload into OpenAI `/v1/chat/completions`. */
export function anthropicToOpenAIChat(body, upstreamModel) {
  const messages = [];
  const sys = extractText(body?.system);
  if (sys.trim() !== '') messages.push({ role: 'system', content: sys });

  for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      messages.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    if (role === 'user') {
      const contentParts = [];
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_result') {
          messages.push({
            role: 'tool',
            tool_call_id: String(block.tool_use_id ?? ''),
            content: serializeToolResultContent(block),
          });
        } else if (block.type === 'text' && typeof block.text === 'string') {
          contentParts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image') {
          const url = imagePartToUrl(block.source);
          if (url) contentParts.push({ type: 'image_url', image_url: { url } });
        }
      }
      if (contentParts.length > 0) {
        const merged = contentParts.every(part => part.type === 'text')
          ? contentParts.map(part => part.text).join('\n')
          : contentParts;
        messages.push({ role: 'user', content: merged });
      }
    } else {
      const textParts = [];
      const toolCalls = [];
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: String(block.id ?? `call_${randomUUID().slice(0, 12)}`),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const out = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('\n') : (toolCalls.length > 0 ? null : ''),
      };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      messages.push(out);
    }
  }

  const out = {
    model: upstreamModel,
    messages,
    stream: Boolean(body?.stream),
  };
  if (Number.isFinite(body?.max_tokens) && body.max_tokens > 0) out.max_tokens = Math.floor(body.max_tokens);
  if (Number.isFinite(body?.temperature)) out.temperature = body.temperature;
  if (Number.isFinite(body?.top_p)) out.top_p = body.top_p;
  if (Array.isArray(body?.stop_sequences) && body.stop_sequences.length > 0) {
    out.stop = body.stop_sequences.filter(s => typeof s === 'string').slice(0, 4);
  }
  if (Array.isArray(body?.tools) && body.tools.length > 0) {
    const tools = body.tools
      .filter(tool => tool && typeof tool.name === 'string' && tool.name.trim() !== '')
      .map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          ...(typeof tool.description === 'string' && tool.description ? { description: tool.description } : {}),
          parameters: tool.input_schema && typeof tool.input_schema === 'object'
            ? tool.input_schema
            : { type: 'object', properties: {} },
        },
      }));
    if (tools.length > 0) out.tools = tools;
  }
  const toolChoice = translateToolChoice(body?.tool_choice);
  if (toolChoice !== undefined && out.tools) out.tool_choice = toolChoice;
  return out;
}

function mapOpenAIFinishReason(reason, hasToolCalls) {
  if (reason === 'tool_calls' || (hasToolCalls && (!reason || reason === 'stop'))) return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  return 'end_turn';
}

function safeJsonParseObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

/** Converts a non-streaming OpenAI Chat Completions JSON response into Anthropic Messages JSON. */
export function openAIChatToAnthropicResponse(data, reportedModel, estInputTokens = 1) {
  const choice = data?.choices?.[0];
  const msg = choice?.message ?? {};
  const content = [];
  const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content
    : typeof msg.reasoning === 'string' ? msg.reasoning : '';
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning });
  if (typeof msg.content === 'string' && msg.content !== '') content.push({ type: 'text', text: msg.content });
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const tc of toolCalls) {
    content.push({
      type: 'tool_use',
      id: String(tc.id ?? `toolu_${randomUUID().slice(0, 12)}`),
      name: String(tc.function?.name ?? ''),
      input: safeJsonParseObject(tc.function?.arguments),
    });
  }
  const usage = data?.usage ?? {};
  return {
    id: data?.id ? String(data.id) : `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: reportedModel,
    content,
    stop_reason: mapOpenAIFinishReason(choice?.finish_reason, toolCalls.length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : estInputTokens,
      output_tokens: Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : 1,
    },
  };
}

/** Translates an Anthropic `/v1/messages` payload into OpenAI `/v1/responses`. */
export function anthropicToOpenAIResponses(body, upstreamModel) {
  const input = [];
  const instructions = extractText(body?.system).trim();

  for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      input.push({
        role,
        content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: msg.content }],
      });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    if (role === 'user') {
      const parts = [];
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_result') {
          input.push({
            type: 'function_call_output',
            call_id: String(block.tool_use_id ?? ''),
            output: serializeToolResultContent(block),
          });
        } else if (block.type === 'text' && typeof block.text === 'string') {
          parts.push({ type: 'input_text', text: block.text });
        } else if (block.type === 'image') {
          const url = imagePartToUrl(block.source);
          if (url) parts.push({ type: 'input_image', image_url: url });
        }
      }
      if (parts.length > 0) input.push({ role: 'user', content: parts });
    } else {
      const textParts = [];
      const flushAssistantText = () => {
        if (textParts.length === 0) return;
        input.push({ role: 'assistant', content: [...textParts] });
        textParts.length = 0;
      };
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push({ type: 'output_text', text: block.text });
        } else if (block.type === 'tool_use') {
          flushAssistantText();
          input.push({
            type: 'function_call',
            call_id: String(block.id ?? `call_${randomUUID().slice(0, 12)}`),
            name: String(block.name ?? ''),
            arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
          });
        }
      }
      flushAssistantText();
    }
  }

  const out = {
    model: upstreamModel,
    store: false,
    stream: Boolean(body?.stream),
    input,
  };
  if (instructions !== '') out.instructions = instructions;
  if (Number.isFinite(body?.max_tokens) && body.max_tokens > 0) {
    out.max_output_tokens = Math.max(16, Math.floor(body.max_tokens));
  }
  if (Number.isFinite(body?.temperature)) out.temperature = body.temperature;
  if (Number.isFinite(body?.top_p)) out.top_p = body.top_p;
  if (typeof body?.output_config?.effort === 'string' && body.output_config.effort) {
    out.reasoning = { effort: body.output_config.effort === 'max' ? 'high' : body.output_config.effort };
  }
  if (Array.isArray(body?.tools) && body.tools.length > 0) {
    const tools = body.tools
      .filter(tool => tool && typeof tool.name === 'string' && tool.name.trim() !== '')
      .map(tool => ({
        type: 'function',
        name: tool.name,
        ...(typeof tool.description === 'string' && tool.description ? { description: tool.description } : {}),
        parameters: tool.input_schema && typeof tool.input_schema === 'object'
          ? tool.input_schema
          : { type: 'object', properties: {} },
      }));
    if (tools.length > 0) out.tools = tools;
  }
  const choice = body?.tool_choice;
  if (out.tools && choice) {
    if (typeof choice === 'string') out.tool_choice = choice === 'any' ? 'required' : choice;
    else if (choice.type === 'auto' || choice.type === 'none') out.tool_choice = choice.type;
    else if (choice.type === 'any') out.tool_choice = 'required';
    else if (choice.type === 'tool' && typeof choice.name === 'string' && choice.name) {
      out.tool_choice = { type: 'function', name: choice.name };
    }
  }
  return out;
}

/** Converts a non-streaming OpenAI Responses JSON payload into Anthropic Messages JSON. */
export function openAIResponsesToAnthropicResponse(data, reportedModel, estInputTokens = 1) {
  const resp = data?.response ?? data ?? {};
  const content = [];
  let hasToolCalls = false;
  for (const item of Array.isArray(resp.output) ? resp.output : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary.map(s => s?.text ?? '').filter(Boolean).join('\n') : '';
      const rawText = Array.isArray(item.content) ? item.content.map(c => c?.text ?? '').filter(Boolean).join('\n') : '';
      const thinking = summary || rawText;
      if (thinking) content.push({ type: 'thinking', thinking });
    } else if (item.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if ((part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string' && part.text !== '') {
          content.push({ type: 'text', text: part.text });
        }
      }
    } else if (item.type === 'function_call') {
      hasToolCalls = true;
      content.push({
        type: 'tool_use',
        id: String(item.call_id ?? item.id ?? `toolu_${randomUUID().slice(0, 12)}`),
        name: String(item.name ?? ''),
        input: safeJsonParseObject(item.arguments),
      });
    }
  }
  if (content.length === 0 && typeof resp.output_text === 'string' && resp.output_text !== '') {
    content.push({ type: 'text', text: resp.output_text });
  }
  const usage = resp.usage ?? {};
  const incompleteReason = resp.incomplete_details?.reason;
  const stopReason = hasToolCalls ? 'tool_use'
    : (incompleteReason === 'max_output_tokens' || incompleteReason === 'max_tokens') ? 'max_tokens' : 'end_turn';
  return {
    id: resp.id ? String(resp.id) : `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: reportedModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: Number.isFinite(usage.input_tokens) ? usage.input_tokens : estInputTokens,
      output_tokens: Number.isFinite(usage.output_tokens) ? usage.output_tokens : 1,
    },
  };
}

function writeSseEvent(res, eventName, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

/** Iterates parsed SSE events (`{ event, data }`) from a Fetch Web `ReadableStream`. */
async function* iterateSse(bodyStream) {
  const reader = bodyStream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = 'message';
      hasExplicitEvent = false;
      return null;
    }
    const packet = { event: eventName, hasExplicitEvent, data: dataLines.join('\n') };
    eventName = 'message';
    hasExplicitEvent = false;
    dataLines = [];
    return packet;
  };
  let hasExplicitEvent = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const rawLine = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') {
          const packet = flush();
          if (packet) yield packet;
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
          hasExplicitEvent = true;
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith('event:')) {
          eventName = rawLine.slice(6).trim();
          hasExplicitEvent = true;
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
      }
    }
    const last = flush();
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

/** Emits a single Anthropic Messages JSON payload as an Anthropic SSE stream. */
function emitSingleResponseAsSse(res, msg) {
  const emitter = createAnthropicStreamEmitter(res, {
    model: msg.model,
    estInputTokens: msg.usage?.input_tokens ?? 1,
  });
  emitter.ensureStart(msg.id);
  emitter.setUsage(msg.usage?.input_tokens, msg.usage?.output_tokens);
  let tcIdx = 0;
  for (const block of Array.isArray(msg.content) ? msg.content : []) {
    if (block?.type === 'thinking' && block.thinking) {
      emitter.pushThinking(block.thinking);
    } else if (block?.type === 'text' && block.text) {
      emitter.pushText(block.text);
    } else if (block?.type === 'tool_use') {
      const key = tcIdx++;
      emitter.startTool(key, block.id, block.name);
      emitter.pushToolArgs(key, JSON.stringify(block.input ?? {}));
      emitter.finishTool(key);
    }
  }
  emitter.finish(msg.stop_reason);
}

/** Creates a stateful Anthropic SSE stream writer driven by either OpenAI adapter. */
function createAnthropicStreamEmitter(res, { model, estInputTokens }) {
  let started = false;
  let finished = false;
  let nextBlockIndex = 0;
  let openKind = null;
  let openBlockIndex = -1;
  let activeToolKey;
  const toolBlocks = new Map();
  let inputTokens = estInputTokens;
  let outputTokens = 0;
  let hasToolCalls = false;

  const ensureStart = (id) => {
    if (started) return;
    started = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    writeSseEvent(res, 'message_start', {
      type: 'message_start',
      message: {
        id: id || `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    });
  };

  const closeActive = () => {
    if (openKind === null) return;
    writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: openBlockIndex });
    openKind = null;
    openBlockIndex = -1;
    activeToolKey = undefined;
  };

  return {
    ensureStart,
    setUsage(inTok, outTok) {
      if (Number.isFinite(inTok) && inTok >= 0) inputTokens = inTok;
      if (Number.isFinite(outTok) && outTok >= 0) outputTokens = outTok;
    },
    pushThinking(thinking) {
      if (!thinking) return;
      ensureStart();
      if (openKind !== 'thinking') {
        closeActive();
        openBlockIndex = nextBlockIndex++;
        openKind = 'thinking';
        writeSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: openBlockIndex,
          content_block: { type: 'thinking', thinking: '' },
        });
      }
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: openBlockIndex,
        delta: { type: 'thinking_delta', thinking },
      });
    },
    pushText(text) {
      if (!text) return;
      ensureStart();
      if (openKind !== 'text') {
        closeActive();
        openBlockIndex = nextBlockIndex++;
        openKind = 'text';
        writeSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: openBlockIndex,
          content_block: { type: 'text', text: '' },
        });
      }
      writeSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: openBlockIndex,
        delta: { type: 'text_delta', text },
      });
    },
    startTool(toolKey, id, name) {
      hasToolCalls = true;
      ensureStart();
      if (toolBlocks.has(toolKey)) return toolBlocks.get(toolKey);
      closeActive();
      const index = nextBlockIndex++;
      openBlockIndex = index;
      openKind = 'tool_use';
      activeToolKey = toolKey;
      const entry = {
        index,
        id: id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        name: name || 'tool',
      };
      toolBlocks.set(toolKey, entry);
      writeSseEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} },
      });
      return entry;
    },
    pushToolArgs(toolKey, partialJson) {
      if (!partialJson) return;
      const entry = toolBlocks.get(toolKey);
      if (!entry) return;
      if (openKind === 'tool_use' && activeToolKey === toolKey) {
        writeSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: entry.index,
          delta: { type: 'input_json_delta', partial_json: partialJson },
        });
      }
    },
    finishTool(toolKey) {
      if (openKind === 'tool_use' && activeToolKey === toolKey) closeActive();
    },
    finish(rawReason) {
      if (finished) return;
      finished = true;
      ensureStart();
      closeActive();
      const stopReason = rawReason === 'tool_calls' || rawReason === 'tool_use' || (hasToolCalls && (!rawReason || rawReason === 'stop'))
        ? 'tool_use'
        : (rawReason === 'length' || rawReason === 'max_tokens' || rawReason === 'max_output_tokens')
          ? 'max_tokens'
          : 'end_turn';
      writeSseEvent(res, 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { input_tokens: inputTokens, output_tokens: Math.max(1, outputTokens) },
      });
      writeSseEvent(res, 'message_stop', { type: 'message_stop' });
      if (!res.writableEnded) res.end();
    },
    get hasToolCalls() {
      return hasToolCalls;
    },
  };
}

async function handleOpenAIChat(res, { route, body, apiKey, signal }) {
  const estInputTokens = estimateTokens(body);
  const translated = anthropicToOpenAIChat(body, stripContextTag(route.model));
  const targetUrl = targetUrlOf(route.baseUrl, '/chat/completions', '/chat/completions');
  const upstream = await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(translated.stream ? { accept: 'text/event-stream' } : {}),
    },
    body: JSON.stringify(translated),
    signal,
  });

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => '');
    let message = errText || `HTTP ${upstream.status}`;
    try {
      const parsed = JSON.parse(errText);
      message = parsed?.error?.message ?? parsed?.message ?? message;
    } catch {}
    return sendAnthropicError(res, upstream.status, upstream.status === 401 ? 'authentication_error' : 'api_error', message);
  }

  const upstreamCt = (upstream.headers.get('content-type') ?? '').toLowerCase();
  if (!translated.stream || (upstreamCt.includes('application/json') && !upstreamCt.includes('event-stream'))) {
    const data = await upstream.json();
    const converted = openAIChatToAnthropicResponse(data, route.key, estInputTokens);
    return translated.stream ? emitSingleResponseAsSse(res, converted) : sendJson(res, 200, converted);
  }

  const emitter = createAnthropicStreamEmitter(res, { model: route.key, estInputTokens });
  let finishReason;
  let lastToolKey;

  if (upstream.body) {
    for await (const packet of iterateSse(upstream.body)) {
      if (packet.data === '[DONE]') break;
      let chunk;
      try {
        chunk = JSON.parse(packet.data);
      } catch {
        continue;
      }
      if (chunk?.error) {
        if (!res.headersSent) {
          return sendAnthropicError(res, 502, 'api_error', chunk.error.message ?? JSON.stringify(chunk.error));
        }
        break;
      }
      if (chunk?.id) emitter.ensureStart(chunk.id);
      if (chunk?.usage) {
        emitter.setUsage(chunk.usage.prompt_tokens, chunk.usage.completion_tokens);
      }
      const choice = chunk?.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta ?? choice.message ?? {};
      const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (reasoning) emitter.pushThinking(reasoning);
      if (typeof delta.content === 'string' && delta.content !== '') emitter.pushText(delta.content);
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const tcKey = Number.isInteger(tc?.index) ? tc.index : (tc?.id ? tc.id : (lastToolKey ?? 0));
          lastToolKey = tcKey;
          emitter.startTool(tcKey, tc?.id, tc?.function?.name);
          if (typeof tc?.function?.arguments === 'string' && tc.function.arguments !== '') {
            emitter.pushToolArgs(tcKey, tc.function.arguments);
          }
        }
      }
    }
  }
  emitter.finish(finishReason);
}

async function handleOpenAIResponses(res, { route, body, apiKey, signal }) {
  const estInputTokens = estimateTokens(body);
  const translated = anthropicToOpenAIResponses(body, stripContextTag(route.model));
  const targetUrl = targetUrlOf(route.baseUrl, '/responses', '/responses');
  const upstream = await fetch(targetUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(translated.stream ? { accept: 'text/event-stream' } : {}),
    },
    body: JSON.stringify(translated),
    signal,
  });

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => '');
    let message = errText || `HTTP ${upstream.status}`;
    try {
      const parsed = JSON.parse(errText);
      message = parsed?.error?.message ?? parsed?.message ?? message;
    } catch {}
    return sendAnthropicError(res, upstream.status, upstream.status === 401 ? 'authentication_error' : 'api_error', message);
  }

  const upstreamCt = (upstream.headers.get('content-type') ?? '').toLowerCase();
  if (!translated.stream || (upstreamCt.includes('application/json') && !upstreamCt.includes('event-stream'))) {
    const data = await upstream.json();
    const converted = openAIResponsesToAnthropicResponse(data, route.key, estInputTokens);
    return translated.stream ? emitSingleResponseAsSse(res, converted) : sendJson(res, 200, converted);
  }

  const emitter = createAnthropicStreamEmitter(res, { model: route.key, estInputTokens });
  let stopReason;

  if (upstream.body) {
    for await (const packet of iterateSse(upstream.body)) {
      if (packet.data === '[DONE]') break;
      let ev;
      try {
        ev = JSON.parse(packet.data);
      } catch {
        continue;
      }
      const kind = ev?.type ?? packet.event;
      if (kind === 'response.created' && ev.response?.id) {
        emitter.ensureStart(ev.response.id);
      } else if (kind === 'response.reasoning_summary_text.delta' || kind === 'response.reasoning_text.delta') {
        if (typeof ev.delta === 'string') emitter.pushThinking(ev.delta);
      } else if (kind === 'response.output_text.delta') {
        if (typeof ev.delta === 'string') emitter.pushText(ev.delta);
      } else if (kind === 'response.output_item.added' && ev.item?.type === 'function_call') {
        const key = ev.item.id ?? ev.output_index ?? ev.item.call_id;
        emitter.startTool(key, ev.item.call_id ?? ev.item.id, ev.item.name);
        if (typeof ev.item.arguments === 'string' && ev.item.arguments !== '') {
          emitter.pushToolArgs(key, ev.item.arguments);
        }
      } else if (kind === 'response.function_call_arguments.delta') {
        const key = ev.item_id ?? ev.output_index ?? 0;
        if (typeof ev.delta === 'string') emitter.pushToolArgs(key, ev.delta);
      } else if (kind === 'response.output_item.done' && ev.item?.type === 'function_call') {
        const key = ev.item.id ?? ev.output_index ?? ev.item.call_id;
        emitter.finishTool(key);
      } else if (kind === 'response.completed' || kind === 'response.incomplete') {
        const resp = ev.response ?? {};
        if (resp.usage) emitter.setUsage(resp.usage.input_tokens, resp.usage.output_tokens);
        const incompleteReason = resp.incomplete_details?.reason;
        stopReason = incompleteReason === 'max_output_tokens' || incompleteReason === 'max_tokens'
          ? 'max_output_tokens'
          : (emitter.hasToolCalls ? 'tool_use' : 'end_turn');
      } else if (kind === 'response.failed' || kind === 'error') {
        const message = ev.response?.error?.message ?? ev.error?.message ?? ev.message ?? 'Upstream response failed';
        if (!res.headersSent) return sendAnthropicError(res, 502, 'api_error', message);
        break;
      }
    }
  }
  emitter.finish(stopReason);
}

async function handleAnthropicPassthrough(req, res, { route, body, apiKey, pathname, isCountTokens, signal }) {
  const upstreamModel = stripContextTag(route.model);
  const forwarded = { ...body, model: upstreamModel };
  const targetUrl = targetUrlOf(route.baseUrl, req.url, isCountTokens ? '/v1/messages/count_tokens' : '/v1/messages');
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_REQ.has(lower) || v === undefined) continue;
    headers[lower] = Array.isArray(v) ? v.join(', ') : v;
  }
  headers['x-api-key'] = apiKey;
  if (!isOfficialAnthropic(route.baseUrl)) headers.authorization = `Bearer ${apiKey}`;
  headers['anthropic-version'] ??= '2023-06-01';
  headers['content-type'] = 'application/json';

  let upstream;
  try {
    upstream = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(forwarded),
      signal,
    });
  } catch (error) {
    if (isCountTokens && error?.name !== 'AbortError') {
      return sendJson(res, 200, { input_tokens: estimateTokens(body) });
    }
    throw error;
  }

  if (isCountTokens && (upstream.status === 404 || upstream.status === 405 || upstream.status === 501)) {
    return sendJson(res, 200, { input_tokens: estimateTokens(body) });
  }

  const outHeaders = {};
  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_RES.has(key.toLowerCase())) outHeaders[key] = value;
  });
  const upstreamCt = (upstream.headers.get('content-type') ?? '').toLowerCase();

  if (upstream.ok && !isCountTokens && upstream.body && upstreamCt.includes('text/event-stream')) {
    res.writeHead(upstream.status, outHeaders);
    for await (const packet of iterateSse(upstream.body)) {
      if (res.writableEnded || res.destroyed) break;
      let outData = packet.data;
      if (packet.event === 'message_start' || outData.includes('"message_start"')) {
        try {
          const parsed = JSON.parse(outData);
          if (parsed?.type === 'message_start' && parsed.message && typeof parsed.message === 'object') {
            parsed.message.model = route.key;
            outData = JSON.stringify(parsed);
          }
        } catch {}
      }
      const prefix = packet.hasExplicitEvent ? `event: ${packet.event}\n` : '';
      const payloadLines = outData.split('\n').map(line => `data: ${line}`).join('\n');
      res.write(`${prefix}${payloadLines}\n\n`);
    }
    if (!res.writableEnded) res.end();
    return;
  }

  if (upstream.ok && !isCountTokens && upstreamCt.includes('application/json')) {
    const raw = await upstream.text();
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.type === 'message') {
        parsed.model = route.key;
        return sendJson(res, upstream.status, parsed);
      }
    } catch {}
    const buf = Buffer.from(raw, 'utf8');
    res.writeHead(upstream.status, { ...outHeaders, 'content-length': buf.length });
    res.end(buf);
    return;
  }

  res.writeHead(upstream.status, outHeaders);

  if (!upstream.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.on('close', () => {
    stream.destroy();
  });
  stream.pipe(res);
}

/** Starts the loopback HTTP/SSE router + protocol bridge on `127.0.0.1`. */
export function startClaudeRouter({
  getModule,
  dataRoot,
  port = Number(process.env.DSH_CLAUDE_ROUTER_PORT) || DEFAULT_CLAUDE_ROUTER_PORT,
  logger,
  debug,
} = {}) {
  let actualPort = 0;
  let closed = false;

  const server = createServer(async (req, res) => {
    try {
      const module = await getModule();
      const { routes } = collectClaudeRoutes({ module, dataRoot });
      const pathname = (req.url ?? '/').split('?')[0];

      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, models: routes.size });
      }
      if (req.method === 'GET' && pathname.endsWith('/models')) {
        return sendJson(res, 200, {
          object: 'list',
          data: [...routes.keys()].map(id => ({ id, object: 'model' })),
        });
      }
      if (req.method !== 'POST') {
        return sendAnthropicError(res, 405, 'invalid_request_error', 'Method not allowed');
      }

      const rawText = await readBody(req);
      let body;
      try {
        body = rawText ? JSON.parse(rawText) : {};
      } catch {
        return sendAnthropicError(res, 400, 'invalid_request_error', 'Invalid JSON request body');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendAnthropicError(res, 400, 'invalid_request_error', 'JSON object request body required');
      }

      const prefsModel = readJsonSafe(join(dataRoot, 'backends', 'claude', 'prefs.json'))?.model;
      const route = resolveRoute(routes, body.model, prefsModel);
      if (!route) {
        return sendAnthropicError(res, 400, 'invalid_request_error', 'No matching Claude model channel configured');
      }

      const isCountTokens = pathname.endsWith('/count_tokens');
      if (isCountTokens && route.protocol !== 'anthropic') {
        return sendJson(res, 200, { input_tokens: estimateTokens(body) });
      }

      const tokens = module.fileChannelTokens(undefined, debug);
      const apiKey = tokens.read(route.tokenRef);
      if (!apiKey) {
        return sendAnthropicError(res, 401, 'authentication_error', `Missing API key for channel ${route.channelName}`);
      }

      const ac = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });

      if (route.protocol === 'anthropic') {
        await handleAnthropicPassthrough(req, res, { route, body, apiKey, pathname, isCountTokens, signal: ac.signal });
      } else if (route.protocol === 'openai') {
        await handleOpenAIChat(res, { route, body, apiKey, signal: ac.signal });
      } else {
        await handleOpenAIResponses(res, { route, body, apiKey, signal: ac.signal });
      }
    } catch (error) {
      if (error?.name === 'AbortError') return;
      logger?.warn?.(`claude-router: proxy error (${error?.message ?? error})`);
      const status = error?.status ?? 502;
      if (!res.headersSent) {
        sendAnthropicError(res, status, 'api_error', String(error?.message ?? error));
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  const listenOn = targetPort => new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(targetPort, '127.0.0.1');
  });

  const ready = (async () => {
    try {
      actualPort = await listenOn(port);
    } catch (error) {
      if (error?.code === 'EADDRINUSE' && port !== 0) {
        actualPort = await listenOn(0);
      } else {
        throw error;
      }
    }
    return actualPort;
  })();

  return {
    ready,
    port: () => actualPort,
    sync(opts = {}) {
      if (closed || !actualPort) return { active: null, models: {} };
      return syncClaudeRouter({ dataRoot, port: actualPort, debug, ...opts });
    },
    async close() {
      if (closed) return;
      closed = true;
      await ready.catch(() => {});
      await new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
