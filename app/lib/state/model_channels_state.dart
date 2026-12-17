// Model channels: an API key entered once on the Host and handed to whichever
// agents can use it. The Host keeps them and writes each agent's own store;
// the DSH engine's routes are the App's to write, so giving a channel to DSH
// happens here, while the key is still in hand.

import 'dart:async';

import 'package:dsh_client/dsh_client.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'agent_settings_state.dart';
import 'connection_state.dart';
import 'providers_state.dart';

/// The active Host's channels and the agents they can go to; null without a
/// connection, or from a Host that predates channels.
final modelChannelsProvider = FutureProvider.autoDispose<ModelChannels?>((ref) async {
  final connection = ref.watch(activeConnectionProvider.select((connection) => connection.value));
  if (connection == null) return null;
  final channel = connection.client.openAgentChannel();
  try {
    return await channel.modelChannels();
  } on DshRemoteException catch (error) {
    if (error.code == 'agent-backends/unknown-op') return null;
    rethrow;
  } finally {
    unawaited(channel.dispose());
  }
}, retry: (_, _) => null);

/// Where a well-known service answers, per protocol, and what its key is to
/// pi. [models]: what Claude Code is told to ask it for (its own guide's
/// name, context tag included); the service's other agents know its models.
typedef ChannelPreset = ({
  String id,
  String name,
  Map<String, String> endpoints,
  List<String> models,
  String? piProvider,
});

const channelPresets = <ChannelPreset>[
  (
    id: 'deepseek',
    name: 'DeepSeek',
    endpoints: {'anthropic': 'https://api.deepseek.com/anthropic', 'openai': 'https://api.deepseek.com'},
    models: ['deepseek-flash[1m]'],
    piProvider: 'deepseek',
  ),
  (
    id: 'anthropic',
    name: 'Anthropic',
    endpoints: {'anthropic': 'https://api.anthropic.com'},
    models: [],
    piProvider: 'anthropic',
  ),
  (
    id: 'openai',
    name: 'OpenAI',
    endpoints: {'responses': 'https://api.openai.com/v1', 'openai': 'https://api.openai.com/v1'},
    models: [],
    piProvider: 'openai',
  ),
  (id: 'gemini', name: 'Gemini', endpoints: {'gemini': ''}, models: [], piProvider: 'google'),
  (
    id: 'kimi',
    name: 'Kimi',
    endpoints: {'anthropic': 'https://api.moonshot.cn/anthropic', 'openai': 'https://api.moonshot.cn/v1'},
    models: ['kimi-k3[1m]'],
    piProvider: 'moonshotai-cn',
  ),
  (
    id: 'zhipu',
    name: '智谱 GLM',
    endpoints: {'anthropic': 'https://open.bigmodel.cn/api/anthropic'},
    models: ['glm-5.4[1m]'],
    piProvider: 'zai-coding-cn',
  ),
  (
    id: 'openrouter',
    name: 'OpenRouter',
    endpoints: {'openai': 'https://openrouter.ai/api/v1'},
    models: [],
    piProvider: 'openrouter',
  ),
];

/// The protocols a channel can answer on, in the order the form lists them.
const channelProtocols = ['openai', 'anthropic', 'responses', 'gemini'];

String channelProtocolLabel(String protocol) => switch (protocol) {
  'anthropic' => 'Anthropic',
  'responses' => 'OpenAI Responses',
  'gemini' => 'Gemini',
  _ => 'OpenAI',
};

/// The preset [channel] was made from, by its addresses; null for a custom one.
ChannelPreset? presetOf(ModelChannel channel) => channelPresets
    .where((preset) => preset.endpoints.entries.every((entry) => channel.endpoints[entry.key] == entry.value))
    .where((preset) => preset.endpoints.length == channel.endpoints.length)
    .firstOrNull;

/// The DSH engine speaks these; the first one a channel has is the route's.
ProviderApi? dshApiOf(Map<String, String> endpoints) => switch (endpoints) {
  {'openai': final url} when url.isNotEmpty => ProviderApi.openaiCompletions,
  {'anthropic': final url} when url.isNotEmpty => ProviderApi.anthropicMessages,
  {'responses': final url} when url.isNotEmpty => ProviderApi.openaiResponses,
  _ => null,
};

String _dshProtocol(ProviderApi api) => switch (api) {
  ProviderApi.openaiCompletions => 'openai',
  ProviderApi.anthropicMessages => 'anthropic',
  ProviderApi.openaiResponses => 'responses',
};

/// Whether DSH can be given the channel as a route of its own: an address of
/// the person's own, whose models they named. A known service goes into DSH
/// on its own channels page, which asks the service for its models.
bool channelFitsDsh(Map<String, String> endpoints, List<String> models, {ChannelPreset? preset}) =>
    preset == null && dshApiOf(endpoints) != null && models.isNotEmpty;

/// Picks the best Claude-usable endpoint URL on [channel] (`anthropic` > `openai` > `responses`).
String? claudeChannelEndpoint(ModelChannel channel) {
  for (final protocol in const ['anthropic', 'openai', 'responses']) {
    final url = channel.endpoints[protocol];
    if (url != null && url.trim().isNotEmpty) return url.trim();
  }
  return null;
}

List<AgentOption> _channelModelOptions(ModelChannels? all, bool Function(ModelChannel channel) match) {
  if (all == null) return const [];
  final seen = <String>{};
  final options = <AgentOption>[];
  for (final channel in all.channels) {
    if (!match(channel) || channel.models.isEmpty) continue;
    for (final raw in channel.models) {
      final model = raw.trim();
      if (model.isEmpty) continue;
      final id = '${channel.name}/$model';
      if (seen.add(id)) {
        options.add(AgentOption(id: id, label: id));
      }
    }
  }
  return options;
}

/// All Codex-compatible models from the Host's channels, prefixed with their channel name.
List<AgentOption> codexChannelModelOptions(ModelChannels? all) => _channelModelOptions(all, (channel) {
  final url = channel.endpoints['responses'];
  return url != null && url.trim().isNotEmpty;
});

/// All Claude-compatible models from the Host's channels, prefixed with their channel name.
List<AgentOption> claudeChannelModelOptions(ModelChannels? all) =>
    _channelModelOptions(all, (channel) => claudeChannelEndpoint(channel) != null);

/// Whether Codex is currently configured to use any model channel.
bool codexUsesChannels(ModelChannels? all) =>
    all != null && all.channels.any((channel) => channel.uses.contains('codex'));

/// Whether Claude is currently configured to use any model channel.
bool claudeUsesChannels(ModelChannels? all) =>
    all != null && all.channels.any((channel) => channel.uses.contains('claude'));

/// What the App does to channels on the active Host. Each call opens its own
/// agent channel; the listing is read again afterwards.
class ModelChannelActions {
  ModelChannelActions(this._ref);

  final Ref _ref;

  Future<T> _host<T>(Future<T> Function(AgentChannel channel) run) async {
    final connection = _ref.read(activeConnectionProvider).value;
    if (connection == null) throw const DshTransportException('not connected');
    final channel = connection.client.openAgentChannel();
    try {
      return await run(channel);
    } finally {
      unawaited(channel.dispose());
      _ref.invalidate(modelChannelsProvider);
    }
  }

  Future<void> _syncDefaults(AgentChannel channel, {String? codexPreferredModel, String? claudePreferredModel}) async {
    final ModelChannels fresh;
    try {
      fresh = await channel.modelChannels();
    } catch (_) {
      return;
    }
    await Future.wait([
      _ref.read(agentChatDefaultsProvider('codex').notifier).syncCodexChannelModels(
        fresh,
        preferredModel: codexPreferredModel,
      ),
      _ref.read(agentChatDefaultsProvider('claude').notifier).syncClaudeChannelModels(
        fresh,
        preferredModel: claudePreferredModel,
      ),
    ]);
  }

  Future<ModelChannel> save({
    String? id,
    required String name,
    required Map<String, String> endpoints,
    required List<String> models,
    String? key,
    String? piProvider,
  }) => _host((channel) async {
    final saved = await channel.saveModelChannel(
      id: id,
      name: name,
      endpoints: endpoints,
      models: models,
      key: key,
      piProvider: piProvider,
    );
    await _syncDefaults(channel);
    return saved;
  });

  /// The models the service lists; the Host asks, with [key] or the saved channel's.
  Future<List<String>> models(Map<String, String> endpoints, {String? key, String? id}) async {
    final connection = _ref.read(activeConnectionProvider).value;
    if (connection == null) throw const DshTransportException('not connected');
    final channel = connection.client.openAgentChannel();
    try {
      return await channel.listChannelModels(endpoints, key: key, id: id);
    } finally {
      unawaited(channel.dispose());
    }
  }

  Future<ModelChannel> use(String id, String backend, {required bool on}) => _host((channel) async {
    final result = await channel.useModelChannel(id, backend, on: on);
    if (backend == 'codex' || backend == 'claude') {
      final preferred = on && result.models.isNotEmpty ? '${result.name}/${result.models.first}' : null;
      await _syncDefaults(
        channel,
        codexPreferredModel: backend == 'codex' ? preferred : null,
        claudePreferredModel: backend == 'claude' ? preferred : null,
      );
    }
    return result;
  });

  Future<void> remove(ModelChannel channel) async {
    if (channel.dsh != null) await _dropDshRoute(channel.dsh!);
    await _host((host) async {
      await host.removeModelChannel(channel.id);
      await _syncDefaults(host);
    });
  }

  /// Gives [channel] to DSH as a route of its own, with [key] (the engine
  /// keeps its keys itself, so it has to be typed for this), or updates the
  /// route it already has.
  Future<ModelChannel> giveToDsh(ModelChannel channel, String key) async {
    final api = dshApiOf(channel.endpoints)!;
    final actions = _ref.read(providerActionsProvider);
    final existing = _dshRoute(channel.dsh);
    final route = await actions.save(
      ProviderDraft(
        name: channel.name,
        api: api,
        baseUrl: normalizeBaseUrl(channel.endpoints[_dshProtocol(api)]!, api),
        apiKey: key,
        // Claude Code's context tag (「[1m]」) is not part of the model's name.
        models: [
          for (final model in channel.models) ProviderModelSpec(id: model.replaceFirst(RegExp(r'\[[^\]]*\]$'), '')),
        ],
      ),
      existing: existing,
    );
    return _host((host) => host.noteModelChannelDsh(channel.id, route));
  }

  Future<ModelChannel> takeFromDsh(ModelChannel channel) async {
    if (channel.dsh != null) await _dropDshRoute(channel.dsh!);
    return _host((host) => host.noteModelChannelDsh(channel.id, null));
  }

  CustomProvider? _dshRoute(String? id) =>
      id == null ? null : _ref.read(customProvidersProvider).value?.providers.where((p) => p.id == id).firstOrNull;

  Future<void> _dropDshRoute(String id) async {
    final route = _dshRoute(id);
    if (route != null) await _ref.read(providerActionsProvider).delete(route);
  }
}

final modelChannelActionsProvider = Provider<ModelChannelActions>(ModelChannelActions.new);
