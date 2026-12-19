// Local Responses router for Codex. Prefer native Responses and translate
// OpenAI Chat or Anthropic Messages when that is what the channel serves.
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { credentialScopeOf, writeJson } from './api-keys.js';
import { routerEndpoint, routerModels } from './channels.js';
import { createLruCache, createStreamTranslator, translateRequest, translateResponse } from './gateway-translate.js';

export const CODEX_ROUTER_ID = 'codex-router';
export const CODEX_ROUTER_NAME = 'All Channels';
export const DEFAULT_CODEX_ROUTER_PORT = 18789;

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const HOP_BY_HOP_REQ = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding',
  'authorization', 'x-api-key', 'x-goog-api-key', 'accept-encoding', 'keep-alive', 'proxy-connection', 'upgrade',
]);
const HOP_BY_HOP_RES = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
]);

export const codexModelKey = (channelName, modelId) => `${channelName}/${modelId}`;

function channelTokenRef(module, dataRoot, channelId) {
  const tokens = module.fileChannelTokens(undefined);
  const scoped = module.channelTokenRef(`dsh-go-ch-${credentialScopeOf(dataRoot)}-${channelId}`);
  return tokens.read(scoped) === undefined
    ? module.channelTokenRef(`dsh-go-channel-${channelId}`)
    : scoped;
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function stripChannelPrefix(channelName, value) {
  if (typeof value !== 'string') return '';
  const prefix = `${channelName}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

/** Collects every Codex-routable model across `model-channels.json` and legacy Codex rows. */
export function collectCodexRoutes({ module, dataRoot }) {
  const routes = new Map();
  const models = {};
  const channelsFile = join(dataRoot, 'model-channels.json');
  const codexChannelsFile = join(dataRoot, 'backends', 'codex', 'channels.json');

  const modelChannels = readJsonSafe(channelsFile)?.channels;
  const knownIds = new Set();

  if (Array.isArray(modelChannels)) {
    // Keep the original Responses default when translated channels were registered earlier.
    const native = channel => Number(routerEndpoint(channel, 'codex')?.protocol === 'responses');
    modelChannels.sort((a, b) => native(b) - native(a));
    for (const channel of modelChannels) {
      if (!channel || typeof channel.id !== 'string' || typeof channel.name !== 'string') continue;
      knownIds.add(channel.id);
      if (typeof channel.native?.codex === 'string') knownIds.add(channel.native.codex);
      const endpoint = routerEndpoint(channel, 'codex');
      const ids = routerModels(channel);
      if (!endpoint || !ids.length) continue;
      const tokenRef = channelTokenRef(module, dataRoot, channel.id);
      for (const rawModel of ids) {
        if (typeof rawModel !== 'string') continue;
        const model = rawModel.trim();
        if (!model) continue;
        const key = codexModelKey(channel.name.trim(), model);
        if (routes.has(key)) continue;
        routes.set(key, {
          channelId: channel.id, channelName: channel.name.trim(), ...endpoint, model, tokenRef,
          authHeader: channel.authHeader, headers: channel.headers,
        });
        models[key] = key;
      }
    }
  }

  const legacyRows = readJsonSafe(codexChannelsFile)?.channels;
  if (Array.isArray(legacyRows)) {
    for (const row of legacyRows) {
      if (!row || typeof row.id !== 'string' || row.id === CODEX_ROUTER_ID || knownIds.has(row.id)) continue;
      const baseUrl = typeof row.baseUrl === 'string' ? row.baseUrl.trim().replace(/\/+$/, '') : '';
      if (!baseUrl || typeof row.tokenRef !== 'string' || !row.tokenRef) continue;
      const channelName = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.id;
      for (const [mKey, mActual] of Object.entries(row.models ?? {})) {
        const raw = stripChannelPrefix(channelName, typeof mActual === 'string' && mActual.trim() ? mActual.trim() : mKey);
        if (!raw) continue;
        const key = codexModelKey(channelName, raw);
        if (routes.has(key)) continue;
        routes.set(key, { channelId: row.id, channelName, protocol: 'responses', baseUrl, model: raw, tokenRef: row.tokenRef });
        models[key] = key;
      }
    }
  }

  return { routes, models };
}

/**
 * Updates the `codex-router` entry in `backends/codex/channels.json` and reconciles
 * `prefs.json`. Leaves `tokenRef` absent so `channels.js` `#adopt()` ignores the row.
 */
export function syncCodexRouter({ module, dataRoot, port, mode = 'sync', preferredModel, debug } = {}) {
  const codexDir = join(dataRoot, 'backends', 'codex');
  const codexChannelsFile = join(codexDir, 'channels.json');
  const existing = readJsonSafe(codexChannelsFile);
  const data = existing && typeof existing === 'object' && Array.isArray(existing.channels)
    ? { ...existing, channels: [...existing.channels] }
    : { channels: [] };

  const { models } = collectCodexRoutes({ module, dataRoot });
  const keys = Object.keys(models);
  const hasModels = keys.length > 0;
  const prefs = module.fileCodexPrefs(codexDir, debug);

  if (!hasModels) {
    data.channels = data.channels.filter(row => row?.id !== CODEX_ROUTER_ID);
    if (data.active === CODEX_ROUTER_ID) {
      delete data.active;
      prefs.write({ model: null });
    }
    if (existing !== undefined) writeJson(codexChannelsFile, data);
    return { active: data.active ?? null, models };
  }

  if (mode === 'deactivate') {
    data.channels = data.channels.filter(row => row?.id !== CODEX_ROUTER_ID);
    delete data.active;
    writeJson(codexChannelsFile, data);
    prefs.write({ model: null });
    return { active: null, models };
  }

  const routerRow = {
    id: CODEX_ROUTER_ID,
    name: CODEX_ROUTER_NAME,
    baseUrl: `http://127.0.0.1:${port}`,
    wireApi: 'responses',
    models,
  };
  const idx = data.channels.findIndex(row => row?.id === CODEX_ROUTER_ID);
  if (idx >= 0) data.channels[idx] = routerRow;
  else data.channels.push(routerRow);

  if (mode === 'activate' || (typeof data.active === 'string' && data.active !== '')) {
    data.active = CODEX_ROUTER_ID;
  }

  writeJson(codexChannelsFile, data);

  if (data.active === CODEX_ROUTER_ID) {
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

function resolveRoute(routes, requestedModel) {
  if (typeof requestedModel === 'string' && requestedModel) {
    if (routes.has(requestedModel)) return routes.get(requestedModel);
    for (const route of routes.values()) {
      if (route.model === requestedModel) return route;
    }
    if (requestedModel.includes('/')) return undefined;
  }
  return routes.values().next().value;
}

function targetUrlOf({ protocol, baseUrl }, reqUrl) {
  if (protocol === 'openai') return baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  if (protocol === 'anthropic') {
    if (baseUrl.endsWith('/messages')) return baseUrl;
    return baseUrl.endsWith('/v1') ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
  }
  let path = typeof reqUrl === 'string' && reqUrl.length > 0 ? reqUrl : '/responses';
  if (!path.startsWith('/')) path = `/${path}`;
  if (baseUrl.endsWith('/v1') && (path === '/v1' || path.startsWith('/v1/') || path.startsWith('/v1?'))) {
    path = path.slice(3) || '/';
  }
  return `${baseUrl}${path}`;
}

async function sendTranslated(res, upstream, route, options) {
  if (!options.stream) {
    const reply = translateResponse(route.protocol, 'responses', await upstream.json(), options);
    return sendJson(res, upstream.status, reply);
  }
  const translator = createStreamTranslator(route.protocol, 'responses', options);
  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
  res.setHeader('cache-control', 'no-cache');
  for await (const chunk of Readable.fromWeb(upstream.body).setEncoding('utf8')) {
    const { frames } = translator.push(chunk);
    if (frames.length) res.write(frames.join(''));
  }
  const tail = translator.finish();
  if (!tail.receivedUpstreamEvent) throw new Error('No events in upstream response stream');
  res.end(tail.frames.join(''));
}

/** Starts the loopback HTTP/SSE router on `127.0.0.1` and returns lifecycle + sync controls. */
export function startCodexRouter({
  getModule,
  dataRoot,
  port = Number(process.env.DSH_CODEX_ROUTER_PORT) || DEFAULT_CODEX_ROUTER_PORT,
  logger,
  debug,
} = {}) {
  let actualPort = 0;
  let closed = false;
  const history = createLruCache();

  const server = createServer(async (req, res) => {
    try {
      const module = await getModule();
      const { routes } = collectCodexRoutes({ module, dataRoot });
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
        return sendJson(res, 405, { error: { message: 'Method not allowed', type: 'invalid_request_error' } });
      }

      const rawText = await readBody(req);
      let body;
      try {
        body = rawText ? JSON.parse(rawText) : {};
      } catch {
        return sendJson(res, 400, { error: { message: 'Invalid JSON request body', type: 'invalid_request_error' } });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { error: { message: 'JSON object request body required', type: 'invalid_request_error' } });
      }

      const route = resolveRoute(routes, body.model);
      if (!route) {
        return sendJson(res, 400, { error: { message: 'No matching Codex model channel configured', type: 'invalid_request_error' } });
      }

      const tokens = module.fileChannelTokens(undefined, debug);
      const apiKey = tokens.read(route.tokenRef);
      if (!apiKey) {
        return sendJson(res, 401, { error: { message: `Missing API key for channel ${route.channelName}`, type: 'authentication_error' } });
      }

      const translated = route.protocol !== 'responses';
      let forwarded = { ...body, model: route.model };
      let options;
      if (translated) {
        if (pathname !== '/responses' && pathname !== '/v1/responses') {
          return sendJson(res, 400, { error: { message: 'This operation requires a native Responses endpoint', type: 'invalid_request_error' } });
        }
        // A previous_response_id must never replay a conversation through a different channel.
        const scope = `${route.channelId}:${route.protocol}:${route.baseUrl}:`;
        const { ir, body: request } = translateRequest('responses', route.protocol, body, {
          model: route.model, passReasoningEffort: true, responseStore: { get: id => history.get(scope + id) },
        });
        forwarded = request;
        options = {
          model: codexModelKey(route.channelName, route.model), stream: ir.stream,
          onResponsesCompleted({ responseId, outputItems }) {
            const { instructions, items } = ir._responsesHistory;
            history.set(scope + responseId, { instructions, items: [...items, ...outputItems] });
          },
        };
      }
      const prefsServiceTier = readJsonSafe(join(dataRoot, 'backends', 'codex', 'prefs.json'))?.serviceTier;
      if (route.protocol !== 'anthropic' && (prefsServiceTier === 'fast' || prefsServiceTier === 'ultrafast')) {
        forwarded.service_tier = prefsServiceTier;
      } else {
        delete forwarded.service_tier;
      }
      const upstreamBody = JSON.stringify(forwarded);
      const headers = {};
      const incoming = translated ? route.headers ?? {} : { ...req.headers, ...route.headers };
      for (const [k, v] of Object.entries(incoming)) {
        const lower = k.toLowerCase();
        if (HOP_BY_HOP_REQ.has(lower) || v === undefined) continue;
        headers[lower] = Array.isArray(v) ? v.join(', ') : v;
      }
      if (route.protocol === 'anthropic') headers['anthropic-version'] ??= '2023-06-01';
      const auth = route.authHeader ?? (route.protocol === 'anthropic' ? 'x-api-key' : 'bearer');
      if (auth === 'x-api-key' || auth === 'x-goog-api-key') headers[auth] = apiKey;
      else headers.authorization = `Bearer ${apiKey}`;
      headers['content-type'] = 'application/json';

      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });

      const targetUrl = targetUrlOf(route, req.url);
      const upstream = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: upstreamBody,
        signal: ac.signal,
        redirect: 'manual',
      });
      if (translated && upstream.ok) {
        await sendTranslated(res, upstream, route, options);
        return;
      }

      const outHeaders = {};
      upstream.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_RES.has(key.toLowerCase())) outHeaders[key] = value;
      });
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
    } catch (error) {
      if (error?.name === 'AbortError') return;
      logger?.warn?.(`codex-router: proxy error (${error?.message ?? error})`);
      const status = error?.status ?? 502;
      if (!res.headersSent) {
        sendJson(res, status, { error: { message: String(error?.message ?? error), type: 'api_error' } });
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
      return syncCodexRouter({ dataRoot, port: actualPort, debug, ...opts });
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
